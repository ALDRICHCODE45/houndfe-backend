import { Prisma } from '@prisma/client';
import { createMongoAbility } from '@casl/ability';
import type {
  AppAbility,
  AppActions,
  AppSubjects,
} from '../../auth/authorization/domain/permission';
import { ReceivingContractError } from './receiving-contract';

export interface ReceivingPrincipal {
  actorId: string;
  tenantId: string;
}

/**
 * Owned transaction only, after the Tenant SHARE lock (PO authority
 * precedent): the actor and the grant edges are locked FOR SHARE so a role
 * edit cannot interleave. Every listed grant must hold (doc 69 §6). Returns
 * the actor's name for movement/receipt snapshots.
 */
export async function requireReceivingAuthority(
  tx: Prisma.TransactionClient,
  scope: ReceivingPrincipal,
  grants: ReadonlyArray<[AppActions, AppSubjects]>,
): Promise<{ displayName: string }> {
  const actors = await tx.$queryRaw<
    { id: string; isActive: boolean; name: string }[]
  >(Prisma.sql`
    SELECT u."id", u."isActive", u."name" FROM "users" u
    WHERE u."id" = ${scope.actorId} FOR SHARE OF u
  `);
  if (actors[0]?.id !== scope.actorId || actors[0].isActive !== true)
    throw new ReceivingContractError('UNAUTHORIZED');
  const rows = await tx.$queryRaw<
    { action: string; subject: string }[]
  >(Prisma.sql`
    SELECT p."action", p."subject"
    FROM "tenant_memberships" m
    JOIN "roles" r ON r."id" = m."roleId"
      AND (r."tenantId" = m."tenantId" OR r."tenantId" IS NULL)
    JOIN "role_permissions" rp ON rp."roleId" = r."id"
    JOIN "permissions" p ON p."id" = rp."permissionId"
    WHERE m."tenantId" = ${scope.tenantId} AND m."userId" = ${scope.actorId}
    FOR SHARE OF m, r, rp, p
  `);
  const ability = createMongoAbility<AppAbility>(
    rows.map(({ action, subject }) => ({
      action: action as AppActions,
      subject: subject as AppSubjects,
    })),
  );
  if (grants.some(([action, subject]) => !ability.can(action, subject)))
    throw new ReceivingContractError('FORBIDDEN');
  return { displayName: actors[0].name };
}
