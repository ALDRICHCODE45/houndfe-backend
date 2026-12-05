/**
 * AdminRoleService - Role management use cases.
 *
 * RESPONSIBILITIES:
 * - CRUD operations for roles (admin perspective)
 * - Permission assignment
 * - System role protection
 *
 * DOES NOT contain business logic (that's in Role entity).
 */
import { Inject, Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import type { IRoleRepository } from '../auth/authorization/domain/role.repository';
import type { IPermissionRepository } from '../auth/authorization/domain/permission.repository';
import { ROLE_REPOSITORY } from '../auth/authorization/domain/role.repository';
import { PERMISSION_REPOSITORY } from '../auth/authorization/domain/permission.repository';
import { Role } from '../auth/authorization/domain/role.entity';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import {
  EntityNotFoundError,
  EntityAlreadyExistsError,
  SystemRoleProtectedError,
} from '../shared/domain/domain-error';
import { CreateRoleDto } from './dto/create-role.dto';
import { UpdateRoleDto } from './dto/update-role.dto';
import { AssignPermissionsDto } from './dto/assign-permissions.dto';
import type {
  AppAbility,
  AppActions,
  AppSubjects,
} from '../auth/authorization/domain/permission';
import {
  assertAccountManageable,
  assertGrantsHeld,
  type RankActor,
  type RankClient,
} from '../auth/authorization/account-rank';

type ScopedRoleRow = {
  id: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  tenantId: string | null;
  createdAt: Date;
  updatedAt: Date;
  permissions: Array<{
    permission: {
      id: string;
      subject: string;
      action: string;
      description: string | null;
    };
  }>;
};

@Injectable()
export class AdminRoleService {
  constructor(
    @Inject(ROLE_REPOSITORY)
    private readonly roleRepo: IRoleRepository,
    @Inject(PERMISSION_REPOSITORY)
    private readonly permissionRepo: IPermissionRepository,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly cls: ClsService<TenantClsStore>,
  ) {}

  async findAll(): Promise<
    Array<{
      role: ReturnType<Role['toResponse']>;
      userCount: number;
    }>
  > {
    const { tenantId, isSuperAdmin } = this.cls.get();
    const prisma = this.tenantPrisma.getClient();
    const where = isSuperAdmin && tenantId === null ? {} : { tenantId };
    const result = await prisma.role.findMany({
      where,
      include: {
        permissions: { include: { permission: true } },
        _count: { select: { tenantMemberships: true } },
      },
    });

    return result.map((r) => ({
      role: Role.fromPersistence({
        id: r.id,
        name: r.name,
        description: r.description,
        isSystem: r.isSystem,
        permissions: r.permissions.map((rp) => ({
          subject: rp.permission.subject as AppSubjects,
          action: rp.permission.action as AppActions,
          description: rp.permission.description ?? '',
        })),
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      }).toResponse(),
      userCount: r._count.tenantMemberships,
    }));
  }

  async findOne(id: string): Promise<ReturnType<Role['toResponse']>> {
    const role = await this.loadScoped(id);
    return this.toDomain(role).toResponse();
  }

  async create(dto: CreateRoleDto): Promise<ReturnType<Role['toResponse']>> {
    const { tenantId, isSuperAdmin } = this.cls.get();
    const prisma = this.tenantPrisma.getClient();
    const targetTenantId = isSuperAdmin && tenantId === null ? null : tenantId;

    // Validate name unique
    const existing = await prisma.role.findUnique({
      where: {
        tenantId_name: {
          tenantId: targetTenantId as string,
          name: dto.name,
        },
      },
    });
    if (existing) throw new EntityAlreadyExistsError('Role', dto.name);

    const role = Role.create({
      id: crypto.randomUUID(),
      name: dto.name,
      description: dto.description,
    });

    const saved = await prisma.role.create({
      data: {
        id: role.id,
        name: role.name,
        description: role.description,
        isSystem: role.isSystem,
        tenantId: targetTenantId,
      },
      include: {
        permissions: { include: { permission: true } },
      },
    });

    const domain = Role.fromPersistence({
      id: saved.id,
      name: saved.name,
      description: saved.description,
      isSystem: saved.isSystem,
      permissions: saved.permissions.map((rp) => ({
        subject: rp.permission.subject as AppSubjects,
        action: rp.permission.action as AppActions,
        description: rp.permission.description ?? '',
      })),
      createdAt: saved.createdAt,
      updatedAt: saved.updatedAt,
    });
    return domain.toResponse();
  }

  async update(
    id: string,
    dto: UpdateRoleDto,
    ability: AppAbility,
  ): Promise<ReturnType<Role['toResponse']>> {
    const row = await this.loadScoped(id);
    this.assertOutranksRole(row, ability);
    if (dto.name !== undefined && dto.name !== row.name) {
      await this.assertOutranksHolders(row, ability);
    }

    // Name uniqueness is per tenant (the DB unique is [tenantId, name]).
    if (dto.name && dto.name !== row.name) {
      const existing = await this.tenantPrisma.getClient().role.findFirst({
        where: { tenantId: row.tenantId, name: dto.name, NOT: { id } },
        select: { id: true },
      });
      if (existing) throw new EntityAlreadyExistsError('Role', dto.name);
    }

    const role = this.toDomain(row);
    const updatedRole = Role.fromPersistence({
      id: role.id,
      name: dto.name ?? role.name,
      description:
        dto.description !== undefined ? dto.description : role.description,
      isSystem: role.isSystem,
      permissions: Array.from(role.permissions),
      createdAt: role.createdAt,
      updatedAt: new Date(),
    });

    const saved = await this.roleRepo.save(updatedRole);
    return saved.toResponse();
  }

  async assignPermissions(
    roleId: string,
    dto: AssignPermissionsDto,
    ability: AppAbility,
  ): Promise<void> {
    const row = await this.loadScoped(roleId);
    this.assertOutranksRole(row, ability);

    const permissions = await this.permissionRepo.findByIds(dto.permissionIds);
    if (permissions.length !== dto.permissionIds.length) {
      throw new EntityNotFoundError('Permission', 'one or more invalid IDs');
    }
    // Escalation guard: only permissions the actor itself holds.
    assertGrantsHeld(this.actor(), ability, permissions);
    // Demote-then-takeover guard: removing anything from a role reaches
    // every holder, so the actor must strictly outrank each of them.
    const kept = new Set(dto.permissionIds);
    if (row.permissions.some((rp) => !kept.has(rp.permission.id))) {
      await this.assertOutranksHolders(row, ability);
    }

    // REPLACE strategy (atomic)
    await this.roleRepo.assignPermissions(roleId, dto.permissionIds);
  }

  async delete(id: string, ability: AppAbility): Promise<void> {
    const row = await this.loadScoped(id);

    // Protect system roles from deletion
    if (row.isSystem) {
      throw new SystemRoleProtectedError(row.name);
    }
    this.assertOutranksRole(row, ability);
    await this.assertOutranksHolders(row, ability);

    await this.roleRepo.delete(id);
  }

  private actor(): RankActor {
    const { userId, tenantId, isSuperAdmin } = this.cls.get();
    return { userId, tenantId, isSuperAdmin };
  }

  /**
   * Re-verification #3 — a tenant actor only sees and edits roles of its own
   * tenant: global (tenantId null) and other tenants' roles answer 404.
   */
  private async loadScoped(id: string): Promise<ScopedRoleRow> {
    const { tenantId, isSuperAdmin } = this.cls.get();
    const role = await this.tenantPrisma.getClient().role.findUnique({
      where: { id },
      include: { permissions: { include: { permission: true } } },
    });
    if (!role) throw new EntityNotFoundError('Role', id);
    if (
      !isSuperAdmin &&
      (role.tenantId === null || role.tenantId !== tenantId)
    ) {
      throw new EntityNotFoundError('Role', id);
    }
    return role;
  }

  /**
   * L9 #1 — removing permissions from, renaming or deleting a role changes
   * what every holder can do: the actor must strictly outrank each other
   * holder (account-rank strict rule on the holder's CURRENT tenant set).
   */
  private async assertOutranksHolders(
    row: ScopedRoleRow,
    ability: AppAbility,
  ): Promise<void> {
    const actor = this.actor();
    if (actor.isSuperAdmin || !row.tenantId) return;
    const client = this.tenantPrisma.getClient();
    const holders = await client.tenantMembership.findMany({
      where: { roleId: row.id, tenantId: row.tenantId },
      select: { userId: true },
    });
    const ids = [...new Set(holders.map((h) => h.userId))];
    for (const userId of ids) {
      await assertAccountManageable(
        client as unknown as RankClient,
        actor,
        ability,
        userId,
        { rank: true },
      );
    }
  }

  /** Editing a role that holds permissions the actor lacks would demote others. */
  private assertOutranksRole(row: ScopedRoleRow, ability: AppAbility): void {
    assertGrantsHeld(
      this.actor(),
      ability,
      row.permissions.map((rp) => rp.permission),
    );
  }

  private toDomain(role: ScopedRoleRow): Role {
    return Role.fromPersistence({
      id: role.id,
      name: role.name,
      description: role.description,
      isSystem: role.isSystem,
      permissions: role.permissions.map((rp) => ({
        subject: rp.permission.subject as AppSubjects,
        action: rp.permission.action as AppActions,
        description: rp.permission.description ?? '',
      })),
      createdAt: role.createdAt,
      updatedAt: role.updatedAt,
    });
  }
}
