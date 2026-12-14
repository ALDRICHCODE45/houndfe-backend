/**
 * move-sale / T4 (doc 79 §6, §7) — the other side of each moved-money row of
 * a session: `SALE_MOVED_OUT` → where the sale went (the target branch and
 * the new folio there); `SALE_MOVED_IN` → where it came from (the origin
 * branch and its folio).
 *
 * Read from THIS branch's side of `sale_moves` only (origin side for OUT,
 * target side for IN, `tenantId` named explicitly), one batched query. Of the
 * other branch only its id, name and the other sale's folio are read — the
 * same data the sale's «Movida a / desde» trail shows. A row that cannot be
 * resolved maps to `null` (never guessed).
 */
import type { CashMovement } from '@prisma/client';
import { Prisma } from '@prisma/client';
import type { TenantClient } from './cash-adapter-client';
import type { MovementSaleRef } from './cash-adapter-sale-refs';

export interface MoveCounterpart {
  readonly otherBranch: {
    readonly tenantId: string;
    readonly name: string | null;
  };
  readonly otherFolio: string | null;
}

/** The kinds that carry a counterpart in their JSON. */
export const MOVED_MONEY_KINDS: ReadonlySet<string> = new Set([
  'SALE_MOVED_OUT',
  'SALE_MOVED_IN',
]);

type Movement = Pick<CashMovement, 'id' | 'kind'>;

interface Row {
  direction: 'OUT' | 'IN';
  saleId: string;
  tenantId: string;
  name: string | null;
  folio: string | null;
}

/**
 * Movement id → its counterpart, for every SALE_MOVED_OUT / IN movement given
 * (`null` when unresolved); other movements get no entry.
 */
export async function moveCounterparts(
  tx: TenantClient,
  tenantId: string,
  movements: readonly Movement[],
  refs: ReadonlyMap<string, MovementSaleRef>,
): Promise<Map<string, MoveCounterpart | null>> {
  const moved = movements.filter((m) => MOVED_MONEY_KINDS.has(m.kind));
  const result = new Map<string, MoveCounterpart | null>();
  if (moved.length === 0) return result;
  const idsOf = (kind: string) => [
    ...new Set(
      moved
        .filter((m) => m.kind === kind)
        .map((m) => refs.get(m.id)?.saleId ?? null)
        .filter((id): id is string => id !== null),
    ),
  ];
  const outIds = idsOf('SALE_MOVED_OUT');
  const inIds = idsOf('SALE_MOVED_IN');
  const rows =
    outIds.length + inIds.length === 0
      ? []
      : await tx.$queryRaw<Row[]>(Prisma.sql`
          SELECT 'OUT' AS "direction", m."originSaleId" AS "saleId",
                 m."targetTenantId" AS "tenantId", t."name" AS "name",
                 s."folio" AS "folio"
            FROM "sale_moves" m
            LEFT JOIN "tenants" t ON t."id" = m."targetTenantId"
            LEFT JOIN "sales" s
              ON s."id" = m."targetSaleId" AND s."tenantId" = m."targetTenantId"
           WHERE m."originTenantId" = ${tenantId}
             AND m."originSaleId" = ANY(${outIds}::text[])
          UNION ALL
          SELECT 'IN', m."targetSaleId", m."originTenantId", t."name", s."folio"
            FROM "sale_moves" m
            LEFT JOIN "tenants" t ON t."id" = m."originTenantId"
            LEFT JOIN "sales" s
              ON s."id" = m."originSaleId" AND s."tenantId" = m."originTenantId"
           WHERE m."targetTenantId" = ${tenantId}
             AND m."targetSaleId" = ANY(${inIds}::text[])`);
  const byKey = new Map(
    rows.map((r) => [
      `${r.direction}:${r.saleId}`,
      {
        otherBranch: { tenantId: r.tenantId, name: r.name },
        otherFolio: r.folio,
      } satisfies MoveCounterpart,
    ]),
  );
  for (const movement of moved) {
    const saleId = refs.get(movement.id)?.saleId ?? null;
    const direction = movement.kind === 'SALE_MOVED_OUT' ? 'OUT' : 'IN';
    result.set(
      movement.id,
      saleId === null ? null : (byKey.get(`${direction}:${saleId}`) ?? null),
    );
  }
  return result;
}
