/**
 * linked-customers / T13a (S6, doc 76 §9.7) — pure rules of the
 * `sourceTenantId` of a `store_credit` tender (POS charge, «Registrar pago»,
 * «Cobrar todo») and of giving store credit back on cancellation.
 *
 * Unchanged path: a tender without `sourceTenantId`, or with the session's
 * own sucursal, leaves `normalizeStoreCreditSources` WITHOUT the key, so the
 * idempotency hash, the payment rows and every later step are exactly the
 * pre-T13a ones.
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';

export interface SourcedTender {
  method: string;
  amountCents: number;
  sourceTenantId?: string;
}

export interface StoreCreditSourceRef {
  tenantId: string;
  customerId: string;
}

/**
 * Validates and normalizes the sources:
 *   - `sourceTenantId` only on `store_credit` → else 400
 *     STORE_CREDIT_SOURCE_INVALID;
 *   - equal to the session's sucursal → the key is dropped (own balance);
 *   - the same OTHER sucursal on two parts → 400
 *     STORE_CREDIT_SOURCE_DUPLICATE (refused, not merged: one payment row,
 *     one ledger movement and one USE row per source).
 * Returns new objects only where a key is dropped; others are returned as is.
 */
export function normalizeStoreCreditSources<T extends SourcedTender>(
  payments: readonly T[],
  sessionTenantId: string,
): T[] {
  const seen = new Set<string>();
  return payments.map((payment) => {
    if (payment.sourceTenantId === undefined) return payment;
    if (
      payment.method !== 'store_credit' ||
      typeof payment.sourceTenantId !== 'string' ||
      payment.sourceTenantId === ''
    ) {
      throw new InvalidArgumentError(
        'sourceTenantId is only accepted on store_credit',
        'STORE_CREDIT_SOURCE_INVALID',
      );
    }
    if (payment.sourceTenantId === sessionTenantId) {
      const { sourceTenantId: _own, ...rest } = payment;
      void _own;
      return rest as T;
    }
    if (seen.has(payment.sourceTenantId)) {
      throw new InvalidArgumentError(
        'Each other sucursal may appear once as a store credit source',
        'STORE_CREDIT_SOURCE_DUPLICATE',
      );
    }
    seen.add(payment.sourceTenantId);
    return payment;
  });
}

/** Whether a (normalized) tender takes another sucursal's store credit. */
export function isCrossStoreCredit(payment: SourcedTender): boolean {
  return (
    payment.method === 'store_credit' && payment.sourceTenantId !== undefined
  );
}

/** The other sucursales of the (normalized) tenders, sorted, once each. */
export function crossSourceTenantIds(
  payments: readonly SourcedTender[],
): string[] {
  return [
    ...new Set(
      payments.filter(isCrossStoreCredit).map((p) => p.sourceTenantId!),
    ),
  ].sort();
}

/** Σ of the OWN-sucursal `store_credit` tenders (no source). */
export function ownStoreCreditCents(
  payments: readonly SourcedTender[],
): number {
  return payments.reduce(
    (sum, p) =>
      p.method === 'store_credit' && p.sourceTenantId === undefined
        ? sum + p.amountCents
        : sum,
    0,
  );
}

/** One STORE_CREDIT payment row of a sale (source null = own sucursal). */
export interface StoreCreditPart {
  paymentId: string;
  amountCents: number;
  source: StoreCreditSourceRef | null;
}

/**
 * Cancellation (doc 74 §5.1, Diferencias T4 point 6, doc 76 §9.7): what was
 * paid with store credit goes back to where it came from; the deductions
 * come out of the part NOT paid with store credit first (unchanged), and the
 * excess (`Σ parts − restoreCents`) out of the store credit parts in this
 * order: the own-sucursal parts, then the other sucursales' parts by
 * (tenantId, customerId, paymentId). So while the own part can absorb a
 * deduction the inter-branch account is reversed in full; a part that
 * absorbs some keeps that much as a USE without REVERSAL (the debtor
 * sucursal kept the money as the deduction).
 *
 * Returns every part (input order) with what goes back to it (0 … amount).
 */
export function splitStoreCreditRestore<P extends StoreCreditPart>(
  parts: readonly P[],
  restoreCents: number,
): Array<{ part: P; restoreCents: number }> {
  const total = parts.reduce((sum, p) => sum + p.amountCents, 0);
  let cut = Math.max(0, total - Math.max(0, restoreCents));
  const order = [...parts].sort((a, b) => {
    if ((a.source === null) !== (b.source === null)) {
      return a.source === null ? -1 : 1;
    }
    const ka = `${a.source?.tenantId ?? ''}\u0000${a.source?.customerId ?? ''}\u0000${a.paymentId}`;
    const kb = `${b.source?.tenantId ?? ''}\u0000${b.source?.customerId ?? ''}\u0000${b.paymentId}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const absorbed = new Map<P, number>();
  for (const part of order) {
    const take = Math.min(cut, part.amountCents);
    absorbed.set(part, take);
    cut -= take;
  }
  return parts.map((part) => ({
    part,
    restoreCents: part.amountCents - (absorbed.get(part) ?? 0),
  }));
}
