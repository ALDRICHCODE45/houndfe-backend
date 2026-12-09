import type { Prisma } from '@prisma/client';
import {
  businessToday,
  isLotExpired,
} from '../inventory/domain/fefo-allocator';
import {
  displayUnitFor,
  quantityDisplay,
} from '../products/domain/bulk-quantity';
import type { Transfer, TransferAvailability } from './transfer-contract';
import { buildTransfer, staleBefore } from './transfer-response';
import { sideOf, type StoredTransfer } from './transfer-scope';

type Tx = Prisma.TransactionClient;

/** The viewer's `staleDays` (doc 71 §6 default 3 without a settings row). */
export async function viewerStaleDays(
  tx: Tx,
  tenantId: string,
): Promise<number> {
  const settings = await tx.branchTransferSettings.findFirst({
    where: { tenantId },
    select: { staleDays: true },
  });
  return settings?.staleDays ?? 3;
}

/**
 * Builds the wire objects for the viewer: branch names of both sides, the
 * viewer's own `staleDays` (defaults when it has no settings row) and, for
 * the viewer's own DRAFTs only, the live source availability per line.
 */
export async function presentTransfers(
  tx: Tx,
  tenantId: string,
  rows: readonly StoredTransfer[],
  now: Date,
  timeZone: string,
): Promise<Transfer[]> {
  const ids = [
    ...new Set(rows.flatMap((row) => [row.sourceTenantId, row.destTenantId])),
  ];
  const [tenants, staleDays, available] = await Promise.all([
    tx.tenant.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    }),
    viewerStaleDays(tx, tenantId),
    sourceAvailability(tx, tenantId, rows, businessToday(now, timeZone)),
  ]);
  const names = new Map(tenants.map((tenant) => [tenant.id, tenant.name]));
  const before = staleBefore(now, staleDays);
  return rows.map((row) =>
    buildTransfer(row, {
      tenantId,
      names,
      staleBefore: before,
      staleDays,
      available,
    }),
  );
}

/**
 * Read gaps (doc 71 §4.2) — `availableAtSource` per line, live, ONLY for
 * DRAFT transfers whose SOURCE is the viewer: stock is read in the viewer
 * tenant (the source, under its own CLS scope) and never for the destination
 * view. Same rule as send: a variant line takes the variant quantity; any
 * other line the non-expired lots plus the untracked portion (FEFO; a manual
 * lot choice is not narrowed down). Never negative; a vanished product or
 * variant reads 0.
 */
async function sourceAvailability(
  tx: Tx,
  tenantId: string,
  rows: readonly StoredTransfer[],
  today: string,
): Promise<Map<string, TransferAvailability>> {
  const lines = rows
    .filter(
      (row) => row.status === 'DRAFT' && sideOf(row, tenantId) === 'SOURCE',
    )
    .flatMap((row) => row.lines);
  const result = new Map<string, TransferAvailability>();
  if (!lines.length) return result;
  const productIds = [...new Set(lines.map((l) => l.sourceProductId))];
  const variantIds = [
    ...new Set(
      lines.flatMap((l) => (l.sourceVariantId ? [l.sourceVariantId] : [])),
    ),
  ];
  const [products, variants] = await Promise.all([
    tx.product.findMany({
      where: { tenantId, id: { in: productIds } },
      select: {
        id: true,
        quantity: true,
        lots: { select: { quantity: true, expirationDate: true } },
      },
    }),
    tx.variant.findMany({
      where: {
        tenantId,
        id: { in: variantIds },
        productId: { in: productIds },
      },
      select: { id: true, productId: true, quantity: true },
    }),
  ]);
  const productById = new Map(products.map((p) => [p.id, p]));
  const variantById = new Map(variants.map((v) => [v.id, v]));
  for (const line of lines) {
    let quantity = 0;
    if (line.sourceVariantId !== null) {
      const variant = variantById.get(line.sourceVariantId);
      if (variant && variant.productId === line.sourceProductId)
        quantity = variant.quantity;
    } else {
      const product = productById.get(line.sourceProductId);
      if (product) {
        const inLots = product.lots.reduce((sum, lot) => sum + lot.quantity, 0);
        const valid = product.lots
          .filter(
            (lot) =>
              lot.quantity > 0 && !isLotExpired(lot.expirationDate, today),
          )
          .reduce((sum, lot) => sum + lot.quantity, 0);
        quantity = valid + Math.max(product.quantity - inLots, 0);
      }
    }
    quantity = Math.max(quantity, 0);
    const scale = line.quantityScale;
    result.set(line.id, {
      quantity,
      quantityScale: scale,
      displayUnit: displayUnitFor(line.unitSnapshot, scale !== 1),
      quantityDisplay: quantityDisplay(quantity, scale),
    });
  }
  return result;
}
