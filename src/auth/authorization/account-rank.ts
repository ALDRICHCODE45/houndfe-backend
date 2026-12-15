/**
 * Account / role rank rules shared by AdminUserService, TenantsMembershipService
 * and AdminRoleService (audit wave 1 security fixes D-1 and re-verification).
 *
 *  - ACCOUNT_MANAGED_ELSEWHERE — accounts are global; a tenant actor may not
 *    touch a person who is also a member of another sucursal. The strict form
 *    (`elsewhere: true`, any other sucursal) stays for the account itself
 *    (AdminUserService). move-user-customer / T6 (doc 80 §7.2, owner
 *    2026-12-15: «puede quien tenga permiso en todas») adds
 *    `assertManagedEverywhere`: only the other sucursales where the editor is
 *    NOT allowed count (membership PATCH / DELETE: `update:TenantMembership`;
 *    staff move: `move:User`).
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

/** Minimal Prisma surface of the §7.2 rule (root client or transaction). */
export type ElsewhereClient = {
  tenantMembership: {
    findMany(args: {
      where: { userId: string; tenantId: { not: string } };
      distinct: ['tenantId'];
      select: { tenantId: true };
      orderBy: { tenantId: 'asc' };
    }): Promise<Array<{ tenantId: string }>>;
  };
};

/** Whether the editor may manage the person in that sucursal. */
export type ManagedIn = (tenantId: string) => Promise<boolean>;

/**
 * doc 80 §7.2 — the target's OTHER sucursales (not `actor.tenantId`) where
 * `managedIn` says no, sorted by id. Empty for a super admin, for one's own
 * account and without a session sucursal (the same exemptions as
 * `assertAccountManageable`).
 */
export async function unmanagedBranches(
  client: ElsewhereClient,
  actor: RankActor,
  targetId: string,
  managedIn: ManagedIn,
): Promise<string[]> {
  const { tenantId } = actor;
  if (actor.isSuperAdmin || !tenantId || actor.userId === targetId) return [];
  const others = await client.tenantMembership.findMany({
    where: { userId: targetId, tenantId: { not: tenantId } },
    distinct: ['tenantId'],
    select: { tenantId: true },
    orderBy: { tenantId: 'asc' },
  });
  const out: string[] = [];
  for (const { tenantId: other } of others)
    if (!(await managedIn(other))) out.push(other);
  return out;
}

/** doc 80 §7.2 — 403 ACCOUNT_MANAGED_ELSEWHERE when any branch says no. */
export async function assertManagedEverywhere(
  client: ElsewhereClient,
  actor: RankActor,
  targetId: string,
  managedIn: ManagedIn,
): Promise<void> {
  const unmanaged = await unmanagedBranches(client, actor, targetId, managedIn);
  if (unmanaged.length)
    throw new ForbiddenException('ACCOUNT_MANAGED_ELSEWHERE');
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
