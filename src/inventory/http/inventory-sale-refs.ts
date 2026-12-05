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
