/**
 * move-sale / T2 (doc 79 §4; S2-S6) — pure rules of POST /sales/:id/move:
 *
 *   - the reason: trimmed, 3–500 characters (400 INVALID_ARGUMENT);
 *   - the resolutions, checked against what a preview shows NOW (the move
 *     recomputes it under its locks):
 *       lines     — a NOT_LINKED line needs COPY or LINK_EXISTING (+ the
 *                   target product); a LINKED line takes its linked product
 *                   and accepts no resolution;
 *       customer  — NOT_LINKED needs LINK_EXISTING (+ customer or match
 *                   token), COPY or NO_CUSTOMER; LINKED takes the linked one
 *                   unless NO_CUSTOMER; NONE moves without a customer;
 *       payments  — every non-cash payment needs one of ITS offered target
 *                   methods (none offered → it cannot be resolved: also
 *                   RESOLUTION_REQUIRED); cash goes to the till's cash and
 *                   accepts no method;
 *     anything missing → 400 RESOLUTION_REQUIRED listing all of it; anything
 *     that does not fit → 400 RESOLUTION_INVALID;
 *   - the amount each payment left in the till (cash net of the change),
 *     what the money correction moves out of the origin and into the target;
 *   - the request fingerprint an idempotent replay must match (the token is
 *     left out: a retry after a new preview is the same move).
 */
import { createHash } from 'node:crypto';
import type { PaymentMethodCategory, SalePaymentMethod } from '@prisma/client';
import { canonicalJson } from './move-token';

// 403: the target-products search refuses a target the person cannot read
// (L14, doc 79 §3.1).
export type MoveErrorStatus = 400 | 403 | 404 | 409 | 422;

/** Every refusal of a move, with its HTTP status (mapped by the service). */
export class MoveRuleError extends Error {
  constructor(
    readonly status: MoveErrorStatus,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'MoveRuleError';
  }
}

export const MIN_REASON = 3;
export const MAX_REASON = 500;

export function normalizeMoveReason(raw: unknown): string {
  const reason = typeof raw === 'string' ? raw.trim() : '';
  if (reason.length < MIN_REASON || reason.length > MAX_REASON) {
    throw new MoveRuleError(
      400,
      'INVALID_ARGUMENT',
      `reason: between ${MIN_REASON} and ${MAX_REASON} characters`,
    );
  }
  return reason;
}

export interface MoveRequest {
  targetTenantId: string;
  targetCashSessionId: string;
  reason: string;
  token: string;
  productResolutions?: Array<{
    lineId: string;
    mode: 'COPY' | 'LINK_EXISTING';
    targetProductId?: string;
    /**
     * T4 (FE ask) — LINK_EXISTING of a variant line only: the target variant
     * to pair the line's variant with (like PUT /products/:id/linked/variants).
     */
    targetVariantId?: string;
  }>;
  customerResolution?: {
    mode: 'LINKED' | 'LINK_EXISTING' | 'COPY' | 'NO_CUSTOMER';
    targetCustomerId?: string;
    matchToken?: string;
  };
  paymentMethodResolutions?: Array<{
    paymentId: string;
    targetPaymentMethodId: string;
  }>;
}

export interface TargetMethod {
  paymentMethodId: string;
  name: string;
  type: PaymentMethodCategory;
}

/** What the move needs of the current preview. */
export interface MoveCurrentState {
  lines: Array<{
    lineId: string;
    /** T4 — the origin line sells a variant. */
    variantLine?: boolean;
    target:
      | { status: 'LINKED'; productId: string; variantId: string | null }
      | { status: 'NOT_LINKED' };
  }>;
  customer: {
    status: 'LINKED' | 'NOT_LINKED' | 'NONE';
    targetCustomerId: string | null;
  };
  payments: Array<{
    paymentId: string;
    method: SalePaymentMethod;
    amountCents: number;
    /** Absent for cash (goes to the till's cash). */
    targetMethodOptions?: TargetMethod[];
  }>;
}

export type PlannedLine =
  | {
      lineId: string;
      mode: 'LINKED';
      productId: string;
      variantId: string | null;
    }
  | { lineId: string; mode: 'COPY' }
  | {
      lineId: string;
      mode: 'LINK_EXISTING';
      targetProductId: string;
      /** T4 — present only when the request names one. */
      targetVariantId?: string;
    };

export type PlannedCustomer =
  | { mode: 'LINKED'; customerId: string }
  | { mode: 'NO_CUSTOMER' }
  | { mode: 'COPY' }
  | {
      mode: 'LINK_EXISTING';
      targetCustomerId: string | null;
      matchToken: string | null;
    };

export interface PlannedPayment {
  paymentId: string;
  /** null = cash (the target till's cash). */
  targetMethod: TargetMethod | null;
}

export interface MovePlan {
  lines: PlannedLine[];
  customer: PlannedCustomer;
  payments: PlannedPayment[];
}

const invalid = (field: string, message: string) =>
  new MoveRuleError(400, 'RESOLUTION_INVALID', `${field}: ${message}`, {
    field,
  });

/** T4 — a refused `targetVariantId` (field named as the FE sends it). */
const variantInvalid = (reason: string, message: string) =>
  new MoveRuleError(400, 'RESOLUTION_INVALID', `targetVariantId: ${message}`, {
    field: 'targetVariantId',
    reason,
  });

const nonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

export function planMoveResolutions(
  current: MoveCurrentState,
  request: MoveRequest,
): MovePlan {
  const missing = {
    lines: [] as string[],
    customer: false,
    payments: [] as string[],
  };

  // Lines.
  const lineIds = new Set(current.lines.map((l) => l.lineId));
  const byLine = new Map<
    string,
    NonNullable<MoveRequest['productResolutions']>[number]
  >();
  for (const r of request.productResolutions ?? []) {
    if (!lineIds.has(r.lineId))
      throw invalid('productResolutions', `unknown line ${r.lineId}`);
    if (byLine.has(r.lineId))
      throw invalid('productResolutions', `line ${r.lineId} twice`);
    byLine.set(r.lineId, r);
  }
  const lines: PlannedLine[] = [];
  for (const line of current.lines) {
    const r = byLine.get(line.lineId);
    if (line.target.status === 'LINKED') {
      if (r)
        throw invalid(
          'productResolutions',
          `line ${line.lineId} is already linked in the target`,
        );
      lines.push({
        lineId: line.lineId,
        mode: 'LINKED',
        productId: line.target.productId,
        variantId: line.target.variantId,
      });
      continue;
    }
    if (!r) {
      missing.lines.push(line.lineId);
      continue;
    }
    // T4 — an explicit target variant: LINK_EXISTING of a variant line only.
    if (r.targetVariantId !== undefined) {
      if (r.mode !== 'LINK_EXISTING')
        throw variantInvalid(
          'ONLY_WITH_LINK_EXISTING',
          `line ${line.lineId}: targetVariantId goes only with LINK_EXISTING`,
        );
      if (!nonEmpty(r.targetVariantId))
        throw variantInvalid('INVALID', `line ${line.lineId}: empty value`);
      if (line.variantLine !== true)
        throw variantInvalid(
          'NOT_A_VARIANT_LINE',
          `line ${line.lineId} does not sell a variant`,
        );
    }
    if (r.mode === 'COPY') {
      lines.push({ lineId: line.lineId, mode: 'COPY' });
    } else if (r.mode === 'LINK_EXISTING') {
      if (!nonEmpty(r.targetProductId))
        throw invalid(
          'productResolutions',
          `line ${line.lineId}: LINK_EXISTING needs targetProductId`,
        );
      lines.push({
        lineId: line.lineId,
        mode: 'LINK_EXISTING',
        targetProductId: r.targetProductId,
        ...(r.targetVariantId !== undefined
          ? { targetVariantId: r.targetVariantId }
          : {}),
      });
    } else {
      throw invalid('productResolutions', `line ${line.lineId}: unknown mode`);
    }
  }

  // Customer.
  let customer: PlannedCustomer | null = null;
  const c = request.customerResolution;
  switch (current.customer.status) {
    case 'NONE':
      if (c && c.mode !== 'NO_CUSTOMER')
        throw invalid('customerResolution', 'the sale has no customer');
      customer = { mode: 'NO_CUSTOMER' };
      break;
    case 'LINKED':
      if (!c || c.mode === 'LINKED') {
        customer = {
          mode: 'LINKED',
          customerId: current.customer.targetCustomerId as string,
        };
      } else if (c.mode === 'NO_CUSTOMER') {
        customer = { mode: 'NO_CUSTOMER' };
      } else {
        throw invalid(
          'customerResolution',
          'the customer is linked there: LINKED or NO_CUSTOMER',
        );
      }
      break;
    case 'NOT_LINKED':
      if (!c) {
        missing.customer = true;
      } else if (c.mode === 'COPY' || c.mode === 'NO_CUSTOMER') {
        customer = { mode: c.mode };
      } else if (c.mode === 'LINK_EXISTING') {
        if (!nonEmpty(c.targetCustomerId) && !nonEmpty(c.matchToken))
          throw invalid(
            'customerResolution',
            'LINK_EXISTING needs targetCustomerId or matchToken',
          );
        customer = {
          mode: 'LINK_EXISTING',
          targetCustomerId: nonEmpty(c.targetCustomerId)
            ? c.targetCustomerId
            : null,
          matchToken: nonEmpty(c.matchToken) ? c.matchToken : null,
        };
      } else {
        throw invalid(
          'customerResolution',
          'the customer is not linked there: LINK_EXISTING, COPY or NO_CUSTOMER',
        );
      }
      break;
  }

  // Payments.
  const paymentIds = new Set(current.payments.map((p) => p.paymentId));
  const byPayment = new Map<string, string>();
  for (const r of request.paymentMethodResolutions ?? []) {
    if (!paymentIds.has(r.paymentId))
      throw invalid(
        'paymentMethodResolutions',
        `unknown payment ${r.paymentId}`,
      );
    if (byPayment.has(r.paymentId))
      throw invalid('paymentMethodResolutions', `payment ${r.paymentId} twice`);
    byPayment.set(r.paymentId, r.targetPaymentMethodId);
  }
  const payments: PlannedPayment[] = [];
  for (const p of current.payments) {
    const chosen = byPayment.get(p.paymentId);
    if (!p.targetMethodOptions) {
      if (chosen !== undefined)
        throw invalid(
          'paymentMethodResolutions',
          `payment ${p.paymentId} is cash: it goes to the till's cash`,
        );
      payments.push({ paymentId: p.paymentId, targetMethod: null });
      continue;
    }
    if (chosen === undefined || p.targetMethodOptions.length === 0) {
      missing.payments.push(p.paymentId);
      continue;
    }
    const method = p.targetMethodOptions.find(
      (o) => o.paymentMethodId === chosen,
    );
    if (!method)
      throw invalid(
        'paymentMethodResolutions',
        `payment ${p.paymentId}: that method is not offered for it`,
      );
    payments.push({
      paymentId: p.paymentId,
      targetMethod: {
        paymentMethodId: method.paymentMethodId,
        name: method.name,
        type: method.type,
      },
    });
  }

  if (missing.lines.length || missing.customer || missing.payments.length) {
    throw new MoveRuleError(
      400,
      'RESOLUTION_REQUIRED',
      'Resolve every line, the customer and every payment method first',
      { missing },
    );
  }
  return { lines, customer: customer as PlannedCustomer, payments };
}

/**
 * What each payment left in the till: its amount, except that the cash
 * payments give back the sale's change, in order (the change was handed
 * out of the cash tendered). Throws when the change exceeds the cash.
 */
export function tillAmounts(
  payments: ReadonlyArray<{
    paymentId: string;
    method: SalePaymentMethod;
    amountCents: number;
  }>,
  changeDueCents: number,
): Map<string, number> {
  let change = changeDueCents;
  const out = new Map<string, number>();
  for (const p of payments) {
    if (p.method === 'CASH' && change > 0) {
      const back = Math.min(change, p.amountCents);
      change -= back;
      out.set(p.paymentId, p.amountCents - back);
    } else {
      out.set(p.paymentId, p.amountCents);
    }
  }
  if (change > 0) {
    throw new Error('The change of the sale exceeds its cash payments');
  }
  return out;
}

/** Fingerprint of a move request (token excluded, resolutions sorted). */
export function moveRequestHash(saleId: string, request: MoveRequest): string {
  const sorted = <T>(list: T[] | undefined, key: (item: T) => string) =>
    [...(list ?? [])].sort((a, b) => (key(a) < key(b) ? -1 : 1));
  return createHash('sha256')
    .update(
      canonicalJson({
        saleId,
        targetTenantId: request.targetTenantId,
        targetCashSessionId: request.targetCashSessionId,
        reason: request.reason.trim(),
        productResolutions: sorted(request.productResolutions, (r) => r.lineId),
        customerResolution: request.customerResolution ?? null,
        paymentMethodResolutions: sorted(
          request.paymentMethodResolutions,
          (r) => r.paymentId,
        ),
      }),
    )
    .digest('base64url');
}
