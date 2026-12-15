/**
 * Account / role rank rules shared by AdminUserService, TenantsMembershipService
 * and AdminRoleService (audit wave 1 security fixes D-1 and re-verification).
 *
 *  - ACCOUNT_MANAGED_ELSEWHERE — accounts are global; a tenant actor may not
 *    touch a person who is also a member of another sucursal.
 *  - INSUFFICIENT_RANK (strict) — a tenant actor may touch another person only
 *    if that person's permissions in this sucursal are a STRICT subset of the
 *    actor's: every target permission passes the actor's ability AND the
 *    actor holds at least one permission the target does not. Peers with the
 *    same permissions cannot take over each other.
 *  - INSUFFICIENT_RANK (grant) — a tenant actor may only grant (assign a role
 *    holding, or add to a role) permissions the actor holds.
 *
 * Global super admins are exempt; acting on one's own account is exempt from
 * the account rules (not from the grant rule).
 */
import { ForbiddenException } from '@nestjs/common';
import type { AppAbility, AppActions, AppSubjects } from './domain/permission';

export type RankActor = {
  userId: string;
  tenantId: string | null;
  isSuperAdmin: boolean;
};

type Grant = { subject: string; action: string };

/** Minimal Prisma surface (root client or transaction). */
export type RankClient = {
  tenantMembership: {
    findFirst(args: {
      where: { userId: string; tenantId: { not: string } };
      select: { id: true };
    }): Promise<{ id: string } | null>;
  };
  rolePermission: {
    findMany(args: {
      where: object;
      select: { permission: { select: { subject: true; action: true } } };
    }): Promise<Array<{ permission: Grant }>>;
  };
};

const key = (g: Grant) => `${g.action}:${g.subject}`;

export function insufficientRank(): ForbiddenException {
  return new ForbiddenException('INSUFFICIENT_RANK');
}

async function tenantGrants(
  client: RankClient,
  userId: string,
  tenantId: string,
): Promise<Grant[]> {
  const rows = await client.rolePermission.findMany({
    where: { role: { tenantMemberships: { some: { userId, tenantId } } } },
    select: { permission: { select: { subject: true, action: true } } },
  });
  return rows.map((row) => row.permission);
}

export async function assertAccountManageable(
  client: RankClient,
  actor: RankActor,
  ability: AppAbility,
  targetId: string,
  opts: { elsewhere?: boolean; rank?: boolean },
): Promise<void> {
  const { tenantId } = actor;
  if (actor.isSuperAdmin || !tenantId || actor.userId === targetId) return;
  if (opts.elsewhere) {
    const other = await client.tenantMembership.findFirst({
      where: { userId: targetId, tenantId: { not: tenantId } },
      select: { id: true },
    });
    if (other) throw new ForbiddenException('ACCOUNT_MANAGED_ELSEWHERE');
  }
  if (!opts.rank) return;
  const target = await tenantGrants(client, targetId, tenantId);
  assertGrantsHeld(actor, ability, target);
  const targetKeys = new Set(target.map(key));
  const actorGrants = await tenantGrants(client, actor.userId, tenantId);
  if (!actorGrants.some((g) => !targetKeys.has(key(g)))) {
    throw insufficientRank();
  }
}

/**
 * The grant rule as a predicate: true when the actor holds every grant (a
 * super admin holds them all). move-user-customer / T5 uses it for the
 * per-role `grantable` flag of GET /admin/users/create-options.
 */
export function grantsHeld(
  actor: RankActor,
  ability: AppAbility,
  grants: Grant[],
): boolean {
  if (actor.isSuperAdmin) return true;
  return grants.every((g) =>
    ability.can(g.action as AppActions, g.subject as AppSubjects),
  );
}

export function assertGrantsHeld(
  actor: RankActor,
  ability: AppAbility,
  grants: Grant[],
): void {
  if (!grantsHeld(actor, ability, grants)) throw insufficientRank();
}

export async function assertRolesGrantable(
  client: Pick<RankClient, 'rolePermission'>,
  actor: RankActor,
  ability: AppAbility,
  roleIds: string[],
): Promise<void> {
  if (actor.isSuperAdmin || roleIds.length === 0) return;
  const rows = await client.rolePermission.findMany({
    where: { roleId: { in: roleIds } },
    select: { permission: { select: { subject: true, action: true } } },
  });
  assertGrantsHeld(
    actor,
    ability,
    rows.map((row) => row.permission),
  );
}
