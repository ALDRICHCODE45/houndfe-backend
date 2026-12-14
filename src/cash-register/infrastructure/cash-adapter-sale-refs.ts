/**
 * audit-fixes CAJA-11 — which sale a cash movement belongs to.
 *
 * A movement's `sourceId` is NOT always a sale id (see `CashSourceType`):
 *
 *   - PAYMENT → a `SalePayment` id      → its `saleId`
 *   - SALE    → the sale id of the change, OR the id of a customer
 *               collection («Cobrar todo») whose change spans several sales
 *               → the sale only when such a sale exists, else `null`
 *   - REFUND  → a `SaleRefundSettlement` id → its refund → its `saleId`
 *               (`null` for a store credit payout, bot-sale-cancel / T4)
 *   - MANUAL  → never a sale            → `null`
 *   - SALE_MOVE_OUT / SALE_MOVE_IN → a `SalePayment` id (move-sale doc 79
 *               §6: the payment of the sale that left for SALE_MOVED_OUT,
 *               the new sale's payment for SALE_MOVED_IN) → its `saleId`,
 *               like PAYMENT
 *
 * Resolution is read-only, tenant-scoped on every table and batched (one
 * query per table for the whole movement list, never per row). A source that
 * cannot be resolved inside the tenant yields `{ saleId: null, saleFolio:
 * null }`; nothing is guessed.
 */
import type { CashMovement } from '@prisma/client';
import type { TenantClient } from './cash-adapter-client';

export interface MovementSaleRef {
  readonly saleId: string | null;
  readonly saleFolio: string | null;
}

export const NO_SALE: MovementSaleRef = Object.freeze({
  saleId: null,
  saleFolio: null,
});

type MovementSource = Pick<CashMovement, 'id' | 'sourceType' | 'sourceId'>;

function idsOf(
  movements: readonly MovementSource[],
  sourceType: string,
): string[] {
  return [
    ...new Set(
      movements
        .filter((movement) => movement.sourceType === sourceType)
        .map((movement) => movement.sourceId),
    ),
  ];
}

/** Movement id → its sale reference (every given movement gets an entry). */
export async function resolveMovementSales(
  tx: TenantClient,
  tenantId: string,
  movements: readonly MovementSource[],
): Promise<Map<string, MovementSaleRef>> {
  const paymentIds = [
    ...new Set([
      ...idsOf(movements, 'PAYMENT'),
      ...idsOf(movements, 'SALE_MOVE_OUT'),
      ...idsOf(movements, 'SALE_MOVE_IN'),
      // Rows written before the per-direction types (verify H2).
      ...idsOf(movements, 'SALE_MOVE'),
    ]),
  ];
  const changeIds = idsOf(movements, 'SALE');
  const settlementIds = idsOf(movements, 'REFUND');

  const payments =
    paymentIds.length === 0
      ? []
      : await tx.salePayment.findMany({
          where: { tenantId, id: { in: paymentIds } },
          select: { id: true, saleId: true },
        });
  const settlements =
    settlementIds.length === 0
      ? []
      : await tx.saleRefundSettlement.findMany({
          where: { tenantId, id: { in: settlementIds } },
          select: { id: true, saleRefundId: true },
        });
  const refundIds = [...new Set(settlements.map((row) => row.saleRefundId))];
  const refunds =
    refundIds.length === 0
      ? []
      : await tx.saleRefund.findMany({
          where: { tenantId, id: { in: refundIds } },
          select: { id: true, saleId: true },
        });

  const saleOfPayment = new Map(payments.map((row) => [row.id, row.saleId]));
  const saleOfRefund = new Map(refunds.map((row) => [row.id, row.saleId]));
  const saleOfSettlement = new Map<string, string>();
  for (const settlement of settlements) {
    const saleId = saleOfRefund.get(settlement.saleRefundId);
    // bot-sale-cancel / T4 — a store credit payout refund has no sale: its
    // settlement movement resolves to NO_SALE (like a manual movement).
    if (saleId !== undefined && saleId !== null) {
      saleOfSettlement.set(settlement.id, saleId);
    }
  }

  const saleIds = [
    ...new Set([
      ...saleOfPayment.values(),
      ...saleOfSettlement.values(),
      ...changeIds,
    ]),
  ];
  const sales =
    saleIds.length === 0
      ? []
      : await tx.sale.findMany({
          where: { tenantId, id: { in: saleIds } },
          select: { id: true, folio: true },
        });
  const folioOf = new Map(sales.map((row) => [row.id, row.folio]));

  const refOf = (saleId: string | undefined): MovementSaleRef =>
    saleId !== undefined && folioOf.has(saleId)
      ? { saleId, saleFolio: folioOf.get(saleId) ?? null }
      : NO_SALE;

  const result = new Map<string, MovementSaleRef>();
  for (const movement of movements) {
    switch (movement.sourceType) {
      case 'PAYMENT':
      case 'SALE_MOVE_OUT':
      case 'SALE_MOVE_IN':
      case 'SALE_MOVE':
        result.set(movement.id, refOf(saleOfPayment.get(movement.sourceId)));
        break;
      case 'SALE':
        result.set(movement.id, refOf(movement.sourceId));
        break;
      case 'REFUND':
        result.set(movement.id, refOf(saleOfSettlement.get(movement.sourceId)));
        break;
      default:
        result.set(movement.id, NO_SALE);
    }
  }
  return result;
}
