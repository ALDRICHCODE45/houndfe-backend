import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClsService } from 'nestjs-cls';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { PrismaService } from '../shared/prisma/prisma.service';
import type {
  AppAbility,
  AppActions,
  AppSubjects,
} from '../auth/authorization/domain/permission';
import {
  assertAccountManageable,
  assertManagedEverywhere,
  assertRolesGrantable,
  grantsHeld,
  type ElsewhereClient,
  type RankActor,
  type RankClient,
} from '../auth/authorization/account-rank';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import {
  TENANT_MEMBERSHIP_REPOSITORY,
  type ITenantMembershipRepository,
} from './domain/tenant-membership.repository';
import { CreateMembershipDto } from './dto/create-membership.dto';
import { EligibleUsersListDto } from './dto/eligible-users-list.dto';
import { ListEligibleUsersQueryDto } from './dto/list-eligible-users-query.dto';
import type {
  MemberRoleDto,
  TenantMemberDto,
  TenantMembershipDetailedDto,
} from './dto/tenant-membership-detailed.dto';
import { UpdateMembershipDto } from './dto/update-membership.dto';
import type { MemberCreateOptionsDto } from './dto/member-create-options.dto';

/**
 * The actor in a TARGET sucursal and its ability there (null for a super
 * admin, who bypasses every check). Returned by `assertCanManageTenant`.
 */
export type MembershipGate = { actor: RankActor; ability: AppAbility | null };

@Injectable()
export class TenantsMembershipService {
  constructor(
    @Inject(TENANT_MEMBERSHIP_REPOSITORY)
    private readonly membershipRepo: ITenantMembershipRepository,
    private readonly cls: ClsService<TenantClsStore>,
    private readonly caslAbilityFactory: CaslAbilityFactory,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Returns the actor in the TARGET tenant and its ability there (null for a
   * super admin, who bypasses every check). 403 TENANT_ACCESS_DENIED without
   * a membership there; 403 INSUFFICIENT_PERMISSIONS_IN_TARGET_TENANT without
   * `action:subject` there. Public for AdminUserService.create (doc 80 §5.2),
   * which gates every requested sucursal with these same checks.
   */
  async assertCanManageTenant(
    tenantId: string,
    action: AppActions,
    subject: AppSubjects = 'TenantMembership',
  ): Promise<MembershipGate> {
    const { isSuperAdmin, userId } = this.cls.get();
    const actor: RankActor = { userId, tenantId, isSuperAdmin };

    if (isSuperAdmin) return { actor, ability: null };

    const memberships = await this.membershipRepo.findByUserAndTenant(
      userId,
      tenantId,
    );

    if (memberships.length === 0) {
      throw new ForbiddenException('TENANT_ACCESS_DENIED');
    }

    const ability = await this.caslAbilityFactory.createForUser(userId, {
      tenantId,
      isSuperAdmin: false,
    });

    if (!ability.can(action, subject)) {
      throw new ForbiddenException('INSUFFICIENT_PERMISSIONS_IN_TARGET_TENANT');
    }
    return { actor, ability };
  }

  /** Escalation guard: each role must only carry permissions the actor holds. */
  private async assertRoleSetGrantable(
    gate: { actor: RankActor; ability: AppAbility | null },
    roleIds: string[],
    client: RankClient,
  ): Promise<void> {
    if (!gate.ability) return;
    await assertRolesGrantable(client, gate.actor, gate.ability, roleIds);
  }

  /**
   * Takeover guard: every other sucursal of the person is one where the
   * editor may also edit members (doc 80 §7.2, owner 2026-12-15: «puede
   * quien tenga permiso en todas» — an active membership there with
   * `update:TenantMembership`, for PATCH and DELETE alike; else 403
   * ACCOUNT_MANAGED_ELSEWHERE), and the person is strictly outranked by the
   * actor here (INSUFFICIENT_RANK, unchanged).
   */
  private async assertMemberManageable(
    gate: { actor: RankActor; ability: AppAbility | null },
    targetUserId: string,
    client: RankClient & ElsewhereClient = this.prisma,
  ): Promise<void> {
    if (!gate.ability) return;
    await assertManagedEverywhere(client, gate.actor, targetUserId, (other) =>
      this.mayEditMembersIn(gate.actor.userId, other),
    );
    await assertAccountManageable(
      client,
      gate.actor,
      gate.ability,
      targetUserId,
      { rank: true },
    );
  }

  /** doc 80 §7.2 — active member of that sucursal with update:TenantMembership. */
  private async mayEditMembersIn(
    userId: string,
    tenantId: string,
  ): Promise<boolean> {
    const member = await this.prisma.tenantMembership.findFirst({
      where: { userId, tenantId, tenant: { isActive: true } },
      select: { id: true },
    });
    if (!member) return false;
    const ability = await this.caslAbilityFactory.createForUser(userId, {
      tenantId,
      isSuperAdmin: false,
    });
    return ability.can('update', 'TenantMembership');
  }

  /**
   * D6 — `roleIds` (1..n, unique) or the legacy single `roleId`; exactly one.
   * The DTO validates shapes; this keeps the service safe for direct callers.
   */
  private resolveRoleIds(dto: { roleId?: string; roleIds?: string[] }) {
    const { roleId, roleIds } = dto;
    if (roleIds !== undefined && roleId !== undefined) {
      throw new BadRequestException('INVALID_TENANT_ROLE_SET');
    }
    const resolved = roleIds ?? (roleId === undefined ? [] : [roleId]);
    if (
      !Array.isArray(resolved) ||
      resolved.length === 0 ||
      new Set(resolved).size !== resolved.length
    ) {
      throw new BadRequestException('INVALID_TENANT_ROLE_SET');
    }
    return resolved;
  }

  /** Every role must exist and belong to this sucursal (no global roles). */
  private async assertTenantRoles(
    tx: Prisma.TransactionClient,
    tenantId: string,
    roleIds: string[],
  ): Promise<void> {
    const roles = await tx.role.findMany({
      where: { id: { in: roleIds } },
      select: { id: true, tenantId: true },
    });
    if (
      roles.length !== roleIds.length ||
      roles.some((role) => role.tenantId !== tenantId)
    ) {
      throw new BadRequestException('ROLE_TENANT_MISMATCH');
    }
  }

  /**
   * The role checks of `create` for one sucursal, inside the caller's
   * transaction: every role exists and belongs to it (400
   * ROLE_TENANT_MISMATCH) and only carries permissions the actor holds there
   * (403 INSUFFICIENT_RANK). Used by AdminUserService.create (doc 80 §5.2).
   */
  async assertRolesAssignable(
    tx: Prisma.TransactionClient,
    tenantId: string,
    gate: MembershipGate,
    roleIds: string[],
  ): Promise<void> {
    await this.assertTenantRoles(tx, tenantId, roleIds);
    await this.assertRoleSetGrantable(gate, roleIds, tx);
  }

  /**
   * move-user-customer / T5 (S8; doc 80 §5.1) — the sucursales where the
   * caller may create members, for «Crear usuario»: active ones where they
   * hold `create:TenantMembership` (every active one for a super admin), the
   * session sucursal first with `isCurrent: true`, then by name. Each lists
   * its roles with `grantable` = the grant rule of `assertRolesGrantable`.
   */
  async createOptions(): Promise<MemberCreateOptionsDto> {
    const { userId, tenantId: current, isSuperAdmin } = this.cls.get();
    const tenants = await this.prisma.tenant.findMany({
      where: {
        isActive: true,
        ...(isSuperAdmin ? {} : { memberships: { some: { userId } } }),
      },
      select: {
        id: true,
        name: true,
        roles: {
          select: {
            id: true,
            name: true,
            permissions: {
              select: {
                permission: { select: { subject: true, action: true } },
              },
            },
          },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });

    const branches: MemberCreateOptionsDto['branches'] = [];
    for (const tenant of tenants) {
      const actor: RankActor = { userId, tenantId: tenant.id, isSuperAdmin };
      let ability: AppAbility | null = null;
      if (!isSuperAdmin) {
        ability = await this.caslAbilityFactory.createForUser(userId, {
          tenantId: tenant.id,
          isSuperAdmin: false,
        });
        if (!ability.can('create', 'TenantMembership')) continue;
      }
      branches.push({
        tenantId: tenant.id,
        name: tenant.name,
        isCurrent: tenant.id === current,
        roles: tenant.roles.map((role) => ({
          id: role.id,
          name: role.name,
          grantable:
            !ability ||
            grantsHeld(
              actor,
              ability,
              role.permissions.map((row) => row.permission),
            ),
        })),
      });
    }
    return {
      branches: [
        ...branches.filter((branch) => branch.isCurrent),
        ...branches.filter((branch) => !branch.isCurrent),
      ],
    };
  }

  /** Current member view (all role rows of the person in the sucursal). */
  private async memberView(
    tx: Prisma.TransactionClient,
    tenantId: string,
    userId: string,
  ): Promise<TenantMemberDto> {
    const rows = await tx.tenantMembership.findMany({
      where: { userId, tenantId },
      include: { role: { select: { id: true, name: true } } },
    });
    return groupMembers(rows)[0];
  }

  async create(
    tenantId: string,
    dto: CreateMembershipDto,
  ): Promise<TenantMemberDto> {
    const gate = await this.assertCanManageTenant(
      tenantId,
      'create',
      'TenantMembership',
    );
    const roleIds = this.resolveRoleIds(dto);
    const { userId } = dto;
    return this.underUserLock(userId, async (tx) => {
      await this.assertTenantRoles(tx, tenantId, roleIds);
      await this.assertRoleSetGrantable(gate, roleIds, tx);
      // L9 #2 — an account with no membership anywhere is not managed by any
      // sucursal; only a super admin may claim it (no orphan takeover).
      if (gate.ability) {
        const memberships = await tx.tenantMembership.count({
          where: { userId },
        });
        if (memberships === 0) {
          throw new ForbiddenException('ACCOUNT_UNASSIGNED');
        }
      }
      // D6 — a member's roles change only through PATCH (rank-checked).
      const already = await tx.tenantMembership.count({
        where: { userId, tenantId },
      });
      if (already > 0) throw new ConflictException('TENANT_MEMBERSHIP_EXISTS');
      await tx.tenantMembership.createMany({
        data: roleIds.map((roleId) => ({ userId, tenantId, roleId })),
      });
      return this.memberView(tx, tenantId, userId);
    });
  }

  async findByTenant(tenantId: string) {
    await this.assertCanManageTenant(tenantId, 'read', 'TenantMembership');
    return this.membershipRepo.findByTenant(tenantId);
  }

  async findByTenantDetailed(
    tenantId: string,
  ): Promise<TenantMembershipDetailedDto[]> {
    await this.assertCanManageTenant(tenantId, 'read', 'TenantMembership');
    const rows = await this.tenantPrisma.getClient().tenantMembership.findMany({
      where: { tenantId },
      include: {
        user: {
          select: { id: true, email: true, name: true, isActive: true },
        },
        role: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    // D6 — one entry per person (newest first), with all their roles.
    return groupMembers(rows).map((member) => ({
      ...member,
      user: rows.find((row) => row.userId === member.userId)!.user,
    }));
  }

  async findEligibleUsers(
    tenantId: string,
    query: ListEligibleUsersQueryDto,
  ): Promise<EligibleUsersListDto> {
    const gate = await this.assertCanManageTenant(
      tenantId,
      'create',
      'TenantMembership',
    );

    const { search, page = 1, limit = 20, includeInactive = false } = query;

    if (search !== undefined && search.length === 1) {
      throw new BadRequestException('SEARCH_QUERY_TOO_SHORT');
    }

    // L9 #3 — no directory browsing for tenant admins: only an exact,
    // case-insensitive email match. Super admins keep the searchable list.
    let match: Prisma.UserWhereInput;
    if (gate.ability) {
      const email = search?.trim().toLowerCase() ?? '';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return {
          data: [],
          meta: { total: 0, page, limit, totalPages: 0 },
        };
      }
      match = { email: { equals: email, mode: 'insensitive' } };
    } else {
      match =
        search && search.length >= 2
          ? {
              OR: [
                { email: { contains: search, mode: 'insensitive' } },
                { name: { contains: search, mode: 'insensitive' } },
              ],
            }
          : {};
    }

    const where: Prisma.UserWhereInput = {
      ...(includeInactive ? {} : { isActive: true }),
      tenantMemberships: { none: { tenantId } },
      ...match,
    };

    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.tenantPrisma.getClient().user.findMany({
        where,
        select: { id: true, email: true, name: true, isActive: true },
        skip,
        take: limit,
        orderBy: { name: 'asc' },
      }),
      this.tenantPrisma.getClient().user.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * D6 — replaces the member's whole role set in this sucursal. Any membership
   * id of the member identifies them. Rows whose role stays are kept; removed
   * rows are reused for added roles (stable ids), extra rows are deleted or
   * created. All in the locked transaction, after every check.
   */
  async update(
    tenantId: string,
    membershipId: string,
    dto: UpdateMembershipDto,
  ): Promise<TenantMemberDto> {
    const gate = await this.assertCanManageTenant(
      tenantId,
      'update',
      'TenantMembership',
    );
    const roleIds = this.resolveRoleIds(dto);
    const { userId } = await this.findInTenant(tenantId, membershipId);
    return this.underUserLock(userId, async (tx) => {
      await this.assertMemberManageable(gate, userId, tx);
      await this.assertTenantRoles(tx, tenantId, roleIds);
      await this.assertRoleSetGrantable(gate, roleIds, tx);
      const current = await tx.tenantMembership.findMany({
        where: { userId, tenantId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      const wanted = new Set(roleIds);
      const held = new Set(current.map((row) => row.roleId));
      const removed = current.filter((row) => !wanted.has(row.roleId));
      const added = roleIds.filter((roleId) => !held.has(roleId));
      const reused = Math.min(removed.length, added.length);
      for (let i = 0; i < reused; i++) {
        await tx.tenantMembership.update({
          where: { id: removed[i].id },
          data: { roleId: added[i] },
        });
      }
      if (removed.length > reused) {
        await tx.tenantMembership.deleteMany({
          where: { id: { in: removed.slice(reused).map((row) => row.id) } },
        });
      }
      if (added.length > reused) {
        await tx.tenantMembership.createMany({
          data: added
            .slice(reused)
            .map((roleId) => ({ userId, tenantId, roleId })),
        });
      }
      return this.memberView(tx, tenantId, userId);
    });
  }

  /** D6 — removes the person from the sucursal: every role row there. */
  async remove(tenantId: string, membershipId: string): Promise<void> {
    const gate = await this.assertCanManageTenant(
      tenantId,
      'delete',
      'TenantMembership',
    );
    const { userId } = await this.findInTenant(tenantId, membershipId);
    await this.underUserLock(userId, async (tx) => {
      await this.assertMemberManageable(gate, userId, tx);
      await tx.tenantMembership.deleteMany({ where: { userId, tenantId } });
    });
  }

  /**
   * L9 #4 — the rank check and the write run in one transaction holding the
   * target user's row lock (same lock as AdminUserService.update), so a
   * concurrent role change cannot slip between check and write.
   */
  private async underUserLock<T>(
    userId: string,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        // User.id is PostgreSQL TEXT; never cast it to UUID.
        await tx.$queryRaw(
          Prisma.sql`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`,
        );
        return work(tx);
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('TENANT_MEMBERSHIP_EXISTS');
      }
      throw error;
    }
  }

  private async findInTenant(tenantId: string, membershipId: string) {
    const tenantMemberships = await this.membershipRepo.findByTenant(tenantId);
    const membership = tenantMemberships.find((m) => m.id === membershipId);
    if (!membership) throw new NotFoundException('TENANT_MEMBERSHIP_NOT_FOUND');
    return membership;
  }
}

type MemberRow = {
  id: string;
  userId: string;
  tenantId: string;
  roleId: string;
  createdAt: Date;
  role: MemberRoleDto;
};

/**
 * D6 — collapses role rows into one entry per person, in first-seen order.
 * Roles are ordered oldest first (ties by role name, then row id); the first
 * one supplies the compatibility fields `id`, `roleId`, `role`, `createdAt`.
 */
function groupMembers(rows: MemberRow[]): TenantMemberDto[] {
  const byUser = new Map<string, MemberRow[]>();
  for (const row of rows) {
    const list = byUser.get(row.userId) ?? [];
    list.push(row);
    byUser.set(row.userId, list);
  }
  return [...byUser.values()].map((list) => {
    const sorted = [...list].sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.role.name.localeCompare(b.role.name) ||
        a.id.localeCompare(b.id),
    );
    const first = sorted[0];
    return {
      id: first.id,
      userId: first.userId,
      tenantId: first.tenantId,
      roleId: first.roleId,
      createdAt: first.createdAt,
      role: { id: first.role.id, name: first.role.name },
      roles: sorted.map((row) => ({ id: row.role.id, name: row.role.name })),
    };
  });
}
