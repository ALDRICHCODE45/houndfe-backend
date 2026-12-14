/**
 * bot-sale-cancel / T4 (S11; doc 74 §5.1, §5.5, bot contract §4.6, §5.1) —
 * money of a refund that goes back to the customer's store credit:
 *
 *   - at cancellation (`planCancellationStoreCredit`): what the sale was paid
 *     WITH store credit always comes back (SALE_CANCEL_RESTORE), whatever the
 *     destination; with destination STORE_CREDIT the rest of the net too
 *     (REFUND_CREDIT). Deductions come out of the part NOT paid with store
 *     credit first, and only beyond it out of the store credit part (owner
 *     open point, doc 74 §13-11 / bot contract §12-10);
 *   - later, when staff change the destination to STORE_CREDIT (PATCH
 *     …/destination): the whole remainder (REFUND_CREDIT).
 *
 * Each credit is one automatic settlement of the refund (`store_credit`,
 * `settledByUserId` null, no reference), one ledger movement (under the
 * customer row lock) and one STORE_CREDITED history row, on the caller's
 * transaction (the refund row is created / locked by the caller).
 */
import { StoreCreditMovementType } from '@prisma/client';
import {
  applyStoreCreditMovement,
  movementKind,
  type StoreCreditMovementRow,
} from '../../customers/store-credit/store-credit-ledger';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { reverseCrossStoreCredit } from '../shared-store-credit/cross-store-credit';
import type { StoreCreditSourceRef } from '../shared-store-credit/store-credit-sources';

type TenantClient = ReturnType<TenantPrismaService['getClient']>;

export interface CancellationStoreCreditPlan {
  /** SALE_CANCEL_RESTORE: the store credit part of the payments, after deductions. */
  restoreCents: number;
  /** REFUND_CREDIT: the rest of the net, only with destination STORE_CREDIT. */
  refundCreditCents: number;
}

/**
 * gross = what was paid (all tenders), storeCreditPaid = its STORE_CREDIT
 * part, deductions = the applied total (≤ gross). Without a customer nothing
 * can go to store credit (the callers refuse a STORE_CREDIT destination
 * without one).
 */
export function planCancellationStoreCredit(input: {
  grossCents: number;
  storeCreditPaidCents: number;
  deductionsCents: number;
  destinationIsStoreCredit: boolean;
  hasCustomer: boolean;
}): CancellationStoreCreditPlan {
  if (!input.hasCustomer || input.grossCents <= 0) {
    return { restoreCents: 0, refundCreditCents: 0 };
  }
  const storeCreditPaid = Math.min(
    Math.max(0, input.storeCreditPaidCents),
    input.grossCents,
  );
  const otherPaid = input.grossCents - storeCreditPaid;
  const deductions = Math.min(
    Math.max(0, input.deductionsCents),
    input.grossCents,
  );
  const fromOther = Math.min(deductions, otherPaid);
  const restoreCents = storeCreditPaid - (deductions - fromOther);
  const netCents = input.grossCents - deductions;
  return {
    restoreCents,
    refundCreditCents: input.destinationIsStoreCredit
      ? netCents - restoreCents
      : 0,
  };
}

/**
 * Credits `amountCents` of the refund to the customer's store credit: ledger
 * movement, automatic settlement, settled counter (+ `storeCreditedCents`
 * when `atCreation`), STORE_CREDITED history row. Returns nothing; a zero
 * amount is a no-op.
 */
export async function creditRefundToStoreCredit(
  tx: TenantClient,
  tenantId: string,
  input: {
    refundId: string;
    customerId: string;
    saleId: string | null;
    amountCents: number;
    type: Extract<
      StoreCreditMovementType,
      'REFUND_CREDIT' | 'SALE_CANCEL_RESTORE'
    >;
    /** Who caused it (history only; the settlement stays automatic). */
    actor: { id: string; name: string | null } | null;
    /** true at cancellation: also counts in `storeCreditedCents`. */
    atCreation: boolean;
    now: Date;
  },
): Promise<void> {
  if (input.amountCents <= 0) return;
  const movement = await applyStoreCreditMovement(tx, tenantId, {
    customerId: input.customerId,
    type: input.type,
    amountCents: input.amountCents,
    saleId: input.saleId,
    refundId: input.refundId,
    byUserId: input.actor?.id ?? null,
  });
  await recordStoreCreditSettlement(tx, tenantId, input, movement, {});
}

/**
 * linked-customers / T13a (S6, doc 76 §9.7) — the cancellation of a sale
 * paid in part with ANOTHER sucursal's store credit: that part goes back to
 * the customer of THAT sucursal (SALE_CANCEL_RESTORE in its ledger) and the
 * inter-branch USE is reversed (REVERSAL row). For the refund of the sale's
 * sucursal it is one more automatic `store_credit` settlement (it never
 * stays pending), with a STORE_CREDITED history row whose `after` also
 * names `sourceTenantId`. The caller holds the source row lock
 * (`SharedStoreCredit.lockForRestore`).
 */
export async function restoreRefundToSourceStoreCredit(
  tx: TenantClient,
  tenantId: string,
  input: {
    refundId: string;
    saleId: string;
    salePaymentId: string;
    source: StoreCreditSourceRef;
    amountCents: number;
    actor: { id: string; name: string | null } | null;
    now: Date;
  },
): Promise<void> {
  if (input.amountCents <= 0) return;
  const movement = await reverseCrossStoreCredit(tx, {
    debtorTenantId: tenantId,
    source: input.source,
    amountCents: input.amountCents,
    saleId: input.saleId,
    salePaymentId: input.salePaymentId,
    refundId: input.refundId,
    byUserId: input.actor?.id ?? null,
  });
  await recordStoreCreditSettlement(
    tx,
    tenantId,
    {
      refundId: input.refundId,
      amountCents: input.amountCents,
      type: 'SALE_CANCEL_RESTORE',
      actor: input.actor,
      atCreation: true,
      now: input.now,
    },
    movement,
    { sourceTenantId: input.source.tenantId },
  );
}

/** The refund side of a store credit credit: settlement, counters, history. */
async function recordStoreCreditSettlement(
  tx: TenantClient,
  tenantId: string,
  input: {
    refundId: string;
    amountCents: number;
    type: Extract<
      StoreCreditMovementType,
      'REFUND_CREDIT' | 'SALE_CANCEL_RESTORE'
    >;
    actor: { id: string; name: string | null } | null;
    atCreation: boolean;
    now: Date;
  },
  movement: Pick<StoreCreditMovementRow, 'id' | 'balanceAfterCents'>,
  extraAfter: { sourceTenantId?: string },
): Promise<void> {
  await tx.saleRefundSettlement.create({
    data: {
      tenantId,
      saleRefundId: input.refundId,
      settledByUserId: null,
      amountCents: input.amountCents,
      method: 'STORE_CREDIT',
      reference: null,
      settledAt: input.now,
    },
  });
  await tx.saleRefund.update({
    where: { id: input.refundId, tenantId },
    data: {
      settledCents: { increment: input.amountCents },
      ...(input.atCreation
        ? { storeCreditedCents: { increment: input.amountCents } }
        : {}),
    },
  });
  await tx.saleRefundEvent.create({
    data: {
      tenantId,
      saleRefundId: input.refundId,
      action: 'STORE_CREDITED',
      actorUserId: input.actor?.id ?? null,
      actorName: input.actor?.name ?? null,
      after: {
        amountCents: input.amountCents,
        movement: input.type,
        movementId: movement.id,
        balanceAfterCents: movement.balanceAfterCents,
        ...extraAfter,
      },
    },
  });
}

/**
 * store-credit-followups — the `after` of a STORE_CREDITED history row as the
 * API shows it: `movement` is the public movement kind of
 * `GET /customers/:id/store-credit/movements` (`SALE_CANCEL_RESTORE` →
 * `SALE_PAYMENT_RETURN`, `REFUND_CREDIT` stays), never the DB type. The rows
 * keep the DB type (written before and after this fix); the mapping is on
 * read, so every stored row reads the same. Anything else passes unchanged.
 */
export function storeCreditedHistoryAfter(after: unknown): unknown {
  if (after === null || typeof after !== 'object' || Array.isArray(after)) {
    return after;
  }
  const row = after as Record<string, unknown>;
  const movement = row.movement;
  if (
    typeof movement !== 'string' ||
    !Object.prototype.hasOwnProperty.call(StoreCreditMovementType, movement)
  ) {
    return after;
  }
  const amountCents = typeof row.amountCents === 'number' ? row.amountCents : 0;
  return {
    ...row,
    movement: movementKind(movement as StoreCreditMovementType, amountCents),
  };
}
