/**
 * linked-products / T1 (S9, doc 75 §1, §9) — the shared cross-branch
 * authority: which branches a person may act in, and their CASL ability in
 * one of them. «Permisos por sucursal, nunca roles»: every action in a target
 * branch needs a membership there plus the same permission it would need
 * when done from that branch. No global grant, no super-admin shortcut.
 *
 * Reused by T2 (linked reads) and T3 (copies); exported by
 * `ProductLinksModule`. Reads `tenant_memberships` / `tenants` through the
 * root client on purpose: the question is about OTHER tenants, so the
 * tenant-scoped client (session branch) does not apply; every query names
 * the user and the tenant explicitly.
 */
import { Injectable } from '@nestjs/common';
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import type { AppAbility } from '../auth/authorization/domain/permission';
import { PrismaService } from '../shared/prisma/prisma.service';

export interface MemberBranch {
  tenantId: string;
  name: string;
}

/** Outcome of asking to act in one branch (doc 75 §4.3 reasons). */
export type BranchAccess =
  | { kind: 'NOT_A_MEMBER' }
  | { kind: 'TENANT_INACTIVE' }
  | { kind: 'OK'; ability: AppAbility };

const noAbility = (): AppAbility =>
  new AbilityBuilder<AppAbility>(createMongoAbility).build();

@Injectable()
export class BranchAuthority {
  constructor(
    private readonly prisma: PrismaService,
    private readonly abilities: CaslAbilityFactory,
  ) {}

  /**
   * ACTIVE branches where the person has a membership, one entry per branch
   * even with several memberships, sorted by name then id. Says nothing about
   * permissions there: ask `abilityIn`.
   */
  async memberBranches(userId: string): Promise<MemberBranch[]> {
    const rows = await this.prisma.tenantMembership.findMany({
      where: { userId, tenant: { isActive: true } },
      distinct: ['tenantId'],
      select: { tenant: { select: { id: true, name: true } } },
    });
    return rows
      .map(({ tenant }) => ({ tenantId: tenant.id, name: tenant.name }))
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name) || a.tenantId.localeCompare(b.tenantId),
      );
  }

  /**
   * The person's CASL ability inside `tenantId`, from the same factory and
   * context `PermissionsGuard` uses (grants merge across their memberships
   * there; `isSuperAdmin` is always false). A non-member gets an empty
   * ability, checked here explicitly rather than relying on the factory.
   * Does not look at `isActive`: use `accessIn` for an action.
   */
  async abilityIn(userId: string, tenantId: string): Promise<AppAbility> {
    const member = await this.membership(userId, tenantId);
    if (!member) return noAbility();
    return this.buildAbility(userId, tenantId);
  }

  /** Membership + active branch + ability, for acting in a target branch. */
  async accessIn(userId: string, tenantId: string): Promise<BranchAccess> {
    const member = await this.membership(userId, tenantId);
    if (!member) return { kind: 'NOT_A_MEMBER' };
    if (!member.tenant.isActive) return { kind: 'TENANT_INACTIVE' };
    return { kind: 'OK', ability: await this.buildAbility(userId, tenantId) };
  }

  private membership(userId: string, tenantId: string) {
    return this.prisma.tenantMembership.findFirst({
      where: { userId, tenantId },
      select: { tenantId: true, tenant: { select: { isActive: true } } },
    });
  }

  private buildAbility(userId: string, tenantId: string) {
    return this.abilities.createForUser(userId, {
      tenantId,
      isSuperAdmin: false,
    });
  }
}
