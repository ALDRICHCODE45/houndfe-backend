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
  assertRolesGrantable,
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
import { TenantMembershipDetailedDto } from './dto/tenant-membership-detailed.dto';
import { UpdateMembershipDto } from './dto/update-membership.dto';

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
   * super admin, who bypasses every check).
   */
  private async assertCanManageTenant(
    tenantId: string,
    action: AppActions,
    subject: AppSubjects = 'TenantMembership',
  ): Promise<{ actor: RankActor; ability: AppAbility | null }> {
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

  /** Escalation guard: the role must only carry permissions the actor holds. */
  private async assertRoleGrantable(
    gate: { actor: RankActor; ability: AppAbility | null },
    roleId: string,
    client: RankClient = this.prisma,
  ): Promise<void> {
    if (!gate.ability) return;
    await assertRolesGrantable(client, gate.actor, gate.ability, [roleId]);
  }

  /** Takeover guard: managed only here, and strictly outranked by the actor. */
  private async assertMemberManageable(
    gate: { actor: RankActor; ability: AppAbility | null },
    targetUserId: string,
    client: RankClient = this.prisma,
  ): Promise<void> {
    if (!gate.ability) return;
    await assertAccountManageable(
      client,
      gate.actor,
      gate.ability,
      targetUserId,
      { elsewhere: true, rank: true },
    );
  }

  async create(tenantId: string, dto: CreateMembershipDto) {
    const gate = await this.assertCanManageTenant(
      tenantId,
      'create',
      'TenantMembership',
    );
    await this.assertRoleGrantable(gate, dto.roleId);
    // L9 #2 — an account with no membership anywhere is not managed by any
    // sucursal; only a super admin may claim it (no orphan takeover).
    if (gate.ability) {
      const memberships = await this.prisma.tenantMembership.count({
        where: { userId: dto.userId },
      });
      if (memberships === 0) {
        throw new ForbiddenException('ACCOUNT_UNASSIGNED');
      }
    }
    return this.membershipRepo.create({ ...dto, tenantId });
  }

  async findByTenant(tenantId: string) {
    await this.assertCanManageTenant(tenantId, 'read', 'TenantMembership');
    return this.membershipRepo.findByTenant(tenantId);
  }

  async findByTenantDetailed(
    tenantId: string,
  ): Promise<TenantMembershipDetailedDto[]> {
    await this.assertCanManageTenant(tenantId, 'read', 'TenantMembership');
    return this.tenantPrisma.getClient().tenantMembership.findMany({
      where: { tenantId },
      include: {
        user: { select: { id: true, email: true, name: true, isActive: true } },
        role: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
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

  async update(
    tenantId: string,
    membershipId: string,
    dto: UpdateMembershipDto,
  ) {
    const gate = await this.assertCanManageTenant(
      tenantId,
      'update',
      'TenantMembership',
    );
    const membership = await this.findInTenant(tenantId, membershipId);
    return this.underUserLock(membership.userId, async (tx) => {
      await this.assertMemberManageable(gate, membership.userId, tx);
      await this.assertRoleGrantable(gate, dto.roleId, tx);
      const role = await tx.role.findUnique({
        where: { id: dto.roleId },
        select: { tenantId: true },
      });
      if (!role || role.tenantId !== tenantId) {
        throw new BadRequestException('ROLE_TENANT_MISMATCH');
      }
      return tx.tenantMembership.update({
        where: { id: membershipId },
        data: { roleId: dto.roleId },
      });
    });
  }

  async remove(tenantId: string, membershipId: string): Promise<void> {
    const gate = await this.assertCanManageTenant(
      tenantId,
      'delete',
      'TenantMembership',
    );
    const membership = await this.findInTenant(tenantId, membershipId);
    await this.underUserLock(membership.userId, async (tx) => {
      await this.assertMemberManageable(gate, membership.userId, tx);
      await tx.tenantMembership.delete({ where: { id: membershipId } });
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
