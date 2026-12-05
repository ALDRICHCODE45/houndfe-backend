import {
  BadRequestException,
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
  ): Promise<void> {
    if (!gate.ability) return;
    await assertRolesGrantable(this.prisma, gate.actor, gate.ability, [roleId]);
  }

  /** Takeover guard: managed only here, and strictly outranked by the actor. */
  private async assertMemberManageable(
    gate: { actor: RankActor; ability: AppAbility | null },
    targetUserId: string,
  ): Promise<void> {
    if (!gate.ability) return;
    await assertAccountManageable(
      this.prisma,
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
    await this.assertCanManageTenant(tenantId, 'create', 'TenantMembership');

    const { search, page = 1, limit = 20, includeInactive = false } = query;

    if (search !== undefined && search.length === 1) {
      throw new BadRequestException('SEARCH_QUERY_TOO_SHORT');
    }

    const where: Prisma.UserWhereInput = {
      ...(includeInactive ? {} : { isActive: true }),
      tenantMemberships: { none: { tenantId } },
      ...(search && search.length >= 2
        ? {
            OR: [
              { email: { contains: search, mode: 'insensitive' } },
              { name: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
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
    await this.assertMemberManageable(gate, membership.userId);
    await this.assertRoleGrantable(gate, dto.roleId);
    return this.membershipRepo.update(membershipId, dto);
  }

  async remove(tenantId: string, membershipId: string): Promise<void> {
    const gate = await this.assertCanManageTenant(
      tenantId,
      'delete',
      'TenantMembership',
    );
    const membership = await this.findInTenant(tenantId, membershipId);
    await this.assertMemberManageable(gate, membership.userId);
    await this.membershipRepo.delete(membershipId);
  }

  private async findInTenant(tenantId: string, membershipId: string) {
    const tenantMemberships = await this.membershipRepo.findByTenant(tenantId);
    const membership = tenantMemberships.find((m) => m.id === membershipId);
    if (!membership) throw new NotFoundException('TENANT_MEMBERSHIP_NOT_FOUND');
    return membership;
  }
}
