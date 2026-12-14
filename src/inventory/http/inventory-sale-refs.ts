import type { StockMovement } from '@prisma/client';

/** The only Prisma surface the lookup needs (tenant client or transaction). */
export interface SaleFolioReader {
  sale: {
    findMany(args: {
      where: { tenantId: string; id: { in: string[] } };
      select: { id: true; folio: true };
    }): Promise<{ id: string; folio: string | null }[]>;
  };
}

/**
 * PRODUCTOS-10 — folio of every sale referenced by a kardex page
 * (`groupType SALE`, `groupId` = saleId). One tenant-scoped query per page,
 * none when the page has no sale movement. A missing sale (another tenant,
 * or gone) is simply absent from the map.
 */
export async function loadSaleFolios(
  db: SaleFolioReader,
  tenantId: string,
  rows: readonly Pick<StockMovement, 'groupType' | 'groupId'>[],
): Promise<Map<string, string | null>> {
  const ids = [
    ...new Set(
      rows.filter((r) => r.groupType === 'SALE').map((r) => r.groupId),
    ),
  ];
  if (ids.length === 0) return new Map();
  const sales = await db.sale.findMany({
    where: { tenantId, id: { in: ids } },
    select: { id: true, folio: true },
  });
  return new Map(sales.map((s) => [s.id, s.folio]));
}

/**
 * move-sale / T2 (doc 79 §5) — the other side of a moved sale for its
 * kardex rows (`SALE_MOVE_RETURN` in the origin, `SALE_MOVE_SALE` in the
 * target): both branches with their folio, to show the other folio as a
 * secondary line. One query per page (none without such rows); sale_moves
 * names both tenants, and this branch must be one of them.
 */
export interface SaleMoveRef {
  originTenantId: string;
  originBranchName: string;
  originFolio: string | null;
  targetTenantId: string;
  targetBranchName: string;
  targetFolio: string | null;
}

export interface SaleMoveRefReader {
  saleMove: {
    findMany(args: {
      where: {
        OR: Array<
          | { originTenantId: string; originSaleId: { in: string[] } }
          | { targetTenantId: string; targetSaleId: { in: string[] } }
        >;
      };
      select: {
        originTenantId: true;
        originSaleId: true;
        targetTenantId: true;
        targetSaleId: true;
        originTenant: { select: { name: true } };
        targetTenant: { select: { name: true } };
        originSale: { select: { folio: true } };
        targetSale: { select: { folio: true } };
      };
    }): Promise<
      Array<{
        originTenantId: string;
        originSaleId: string;
        targetTenantId: string;
        targetSaleId: string | null;
        originTenant: { name: string };
        targetTenant: { name: string };
        originSale: { folio: string | null };
        targetSale: { folio: string | null } | null;
      }>
    >;
  };
}

const MOVE_TYPES = new Set(['SALE_MOVE_RETURN', 'SALE_MOVE_SALE']);

export async function loadSaleMoveRefs(
  db: SaleMoveRefReader,
  tenantId: string,
  rows: readonly Pick<StockMovement, 'groupType' | 'groupId' | 'type'>[],
): Promise<Map<string, SaleMoveRef>> {
  const ids = [
    ...new Set(
      rows
        .filter((r) => r.groupType === 'SALE' && MOVE_TYPES.has(r.type))
        .map((r) => r.groupId),
    ),
  ];
  if (ids.length === 0) return new Map();
  const moves = await db.saleMove.findMany({
    where: {
      OR: [
        { originTenantId: tenantId, originSaleId: { in: ids } },
        { targetTenantId: tenantId, targetSaleId: { in: ids } },
      ],
    },
    select: {
      originTenantId: true,
      originSaleId: true,
      targetTenantId: true,
      targetSaleId: true,
      originTenant: { select: { name: true } },
      targetTenant: { select: { name: true } },
      originSale: { select: { folio: true } },
      targetSale: { select: { folio: true } },
    },
  });
  const out = new Map<string, SaleMoveRef>();
  for (const m of moves) {
    const ref: SaleMoveRef = {
      originTenantId: m.originTenantId,
      originBranchName: m.originTenant.name,
      originFolio: m.originSale.folio,
      targetTenantId: m.targetTenantId,
      targetBranchName: m.targetTenant.name,
      targetFolio: m.targetSale?.folio ?? null,
    };
    if (m.originTenantId === tenantId) out.set(m.originSaleId, ref);
    if (m.targetTenantId === tenantId && m.targetSaleId)
      out.set(m.targetSaleId, ref);
  }
  return out;
}
