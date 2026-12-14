/**
 * cash-register-closing / S10 — POS ledger movement planning (S6).
 *
 * Pure planning for the payments bound to a POS session: one tender per
 * non-zero payment, one change row per sale, with the catalog snapshot used
 * for a non-cash channel label. Persistence lives in the ledger module.
 */
import {
  POOLED_CASH_CHANNEL,
  assertNonNegativeCents,
  assertStorageRangeCents,
  assertValidCashMovement,
  planChangeMovement,
  resolveCashChannel,
  type CashCatalogIdentity,
  type CashMovement as DomainCashMovement,
} from '../domain';
import type { CashLedgerPayment } from '../cash-ledger.port';
import { isRecord, ledgerMethodToCashMethod } from './cash-adapter-values';

export function planLedgerPayments(
  sessionId: string,
  input: {
    saleId: string;
    payments: readonly CashLedgerPayment[];
    changeDueCents: number;
  },
): DomainCashMovement[] {
  const planned: DomainCashMovement[] = [];
  for (const payment of input.payments) {
    if (payment.amountCents === 0) {
      // Zero-value tender rows are skipped, never stored.
      continue;
    }
    assertNonNegativeCents(payment.amountCents, 'amountCents');
    assertStorageRangeCents(payment.amountCents, 'amountCents');
    const method = ledgerMethodToCashMethod(payment.method);
    const catalog = readCatalogIdentity(payment.metadataJson);
    const channel = resolveCashChannel({ method, catalog });
    const movement: DomainCashMovement = {
      sessionId,
      deltaCents: payment.amountCents,
      method,
      channelKey: channel.channelKey,
      channelLabel: channel.channelLabel,
      kind: 'SALE_PAYMENT',
      sourceType: 'PAYMENT',
      sourceId: payment.paymentId,
    };
    assertValidCashMovement(movement);
    planned.push(movement);
  }
  const change = planChangeMovement({
    sessionId,
    saleId: input.saleId,
    changeDueCents: input.changeDueCents,
    channel: POOLED_CASH_CHANNEL,
  });
  if (change) {
    planned.push(change);
  }
  return planned;
}

/**
 * move-sale / T2 (doc 79 §6) — the moved money of one side of a move: one
 * row per payment, on the payment's own channel (catalog snapshot), source
 * SALE_MOVE_OUT / SALE_MOVE_IN + the payment id (origin payment for OUT,
 * target payment for IN; a replay fails closed on source uniqueness, and a
 * payment that arrived by a move can still leave by the next one). `amountCents` is what the
 * payment left in the till (cash: net of the change); zero is skipped.
 * T3 — `afterClose`: the OUT rows are a post-close correction of a frozen /
 * closed origin session (an IN row never is: CASH_AFTER_CLOSE_NOT_ALLOWED).
 */
export function planSaleMoveMovements(
  sessionId: string,
  input: {
    direction: 'OUT' | 'IN';
    reason: string;
    payments: readonly CashLedgerPayment[];
    afterClose?: boolean;
  },
): DomainCashMovement[] {
  const planned: DomainCashMovement[] = [];
  for (const payment of input.payments) {
    assertNonNegativeCents(payment.amountCents, 'amountCents');
    assertStorageRangeCents(payment.amountCents, 'amountCents');
    if (payment.amountCents === 0) continue;
    const method = ledgerMethodToCashMethod(payment.method);
    const catalog = readCatalogIdentity(payment.metadataJson);
    const channel = resolveCashChannel({ method, catalog });
    const movement: DomainCashMovement = {
      sessionId,
      deltaCents:
        input.direction === 'OUT' ? -payment.amountCents : payment.amountCents,
      method,
      channelKey: channel.channelKey,
      channelLabel: channel.channelLabel,
      kind: input.direction === 'OUT' ? 'SALE_MOVED_OUT' : 'SALE_MOVED_IN',
      sourceType: input.direction === 'OUT' ? 'SALE_MOVE_OUT' : 'SALE_MOVE_IN',
      sourceId: payment.paymentId,
      reason: input.reason,
      ...(input.afterClose === true ? { afterClose: true } : {}),
    };
    assertValidCashMovement(movement);
    planned.push(movement);
  }
  return planned;
}

/** Extract the catalog snapshot used for a non-cash channel label, if any. */
function readCatalogIdentity(metadata: unknown): CashCatalogIdentity | null {
  if (!isRecord(metadata)) {
    return null;
  }
  const catalog = metadata.catalog;
  if (!isRecord(catalog)) {
    return null;
  }
  const paymentMethodId = catalog.paymentMethodId;
  const name = catalog.name;
  if (typeof paymentMethodId !== 'string' || typeof name !== 'string') {
    return null;
  }
  return { paymentMethodId, name };
}
