/**
 * bot-sale-cancel / T2 (S12, owner L6; doc 74 §2, §3.2, §5.4; bot contract
 * §5.1) — refund deductions. Pure: the caller passes the branch policy, what
 * was paid, the sale's shipping charge, the actor and the clock.
 *
 * The branch policy computes an EXPECTED deduction for EVERY cancellation
 * (bot and POS):
 *
 *   NONE      nothing;
 *   SHIPPING  the shipping charge of the sale, capped at what was paid;
 *   PERCENT   `percent` % of what was paid, rounded half-up to the cent.
 *
 * Nothing is expected when nothing was paid. «Automatic» means applied
 * without asking anyone — never «impossible to change»: staff holding
 * `update:RefundDeduction` may send another list, with a reason per changed,
 * added or removed item. SHIPPING and PERCENT amounts are always computed by
 * the server (a PERCENT edit sends the percent, the backend recomputes the
 * cents); only MANUAL carries its own amount.
 */

export const REFUND_DEDUCTION_KINDS = [
  'SHIPPING',
  'PERCENT',
  'MANUAL',
] as const;
export type RefundDeductionKind = (typeof REFUND_DEDUCTION_KINDS)[number];

export const REFUND_DEDUCTION_POLICY_TYPES = [
  'NONE',
  'SHIPPING',
  'PERCENT',
] as const;
export type RefundDeductionPolicyType =
  (typeof REFUND_DEDUCTION_POLICY_TYPES)[number];

export interface RefundDeductionPolicy {
  type: RefundDeductionPolicyType;
  /** 0.01–100 with at most 2 decimals; only with PERCENT, else null. */
  percent: number | null;
}

export const DEFAULT_REFUND_DEDUCTION_POLICY: RefundDeductionPolicy = {
  type: 'NONE',
  percent: null,
};

/** At most this many deductions on one refund (doc 74 §3.2, §5.4). */
export const MAX_REFUND_DEDUCTIONS = 5;
export const DEDUCTION_REASON_MAX = 500;
export const DEDUCTION_NOTE_MAX = 200;

/** An expected (computed, not applied) deduction: `expectedDeductions[]`. */
export interface ExpectedDeduction {
  kind: RefundDeductionKind;
  amountCents: number;
  percent: number | null;
}

/** An applied deduction as stored on the refund (`deductions[]`). */
export interface AppliedDeduction extends ExpectedDeduction {
  /** Null when the branch policy applied it unchanged. */
  reason: string | null;
  note?: string | null;
  /** Null = the policy at cancel time (nobody changed it). */
  byUser: { id: string; name: string } | null;
  at: string;
}

/** One requested deduction (POS cancel, APPROVE_CANCELLATION, PATCH). */
export interface RequestedDeduction {
  kind: RefundDeductionKind;
  /** MANUAL only (≥ 1); ignored (recomputed) for SHIPPING / PERCENT. */
  amountCents?: number;
  /** PERCENT only. */
  percent?: number;
  reason?: string;
  note?: string;
}

/** An expected item the caller removes, with its reason. */
export interface RemovedDeduction {
  kind: RefundDeductionKind;
  reason?: string;
}

export interface DeductionFacts {
  paidCents: number;
  shippingChargeCents: number;
}

/** True when `value` is 0 < p ≤ 100 with at most two decimals. */
export function isValidDeductionPercent(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= 100 &&
    Math.abs(Math.round(value * 100) - value * 100) < 1e-6
  );
}

/** `percent` % of `paidCents`, half-up to the cent (integer arithmetic). */
export function percentOf(paidCents: number, percent: number): number {
  const hundredths = Math.round(percent * 100);
  return Math.floor((paidCents * hundredths + 5_000) / 10_000);
}

export function expectedDeductions(
  policy: RefundDeductionPolicy,
  facts: DeductionFacts,
): ExpectedDeduction[] {
  if (facts.paidCents <= 0) return [];
  if (policy.type === 'SHIPPING') {
    const amountCents = Math.min(
      Math.max(0, facts.shippingChargeCents),
      facts.paidCents,
    );
    return amountCents > 0
      ? [{ kind: 'SHIPPING', amountCents, percent: null }]
      : [];
  }
  if (policy.type === 'PERCENT' && policy.percent !== null) {
    const amountCents = percentOf(facts.paidCents, policy.percent);
    return amountCents > 0
      ? [{ kind: 'PERCENT', amountCents, percent: policy.percent }]
      : [];
  }
  return [];
}

export const sumDeductions = (
  deductions: ReadonlyArray<{ amountCents: number }>,
): number => deductions.reduce((sum, d) => sum + d.amountCents, 0);

export type DeductionErrorCode =
  | 'REFUND_DEDUCTION_FORBIDDEN'
  | 'REFUND_DEDUCTION_REASON_REQUIRED'
  | 'DEDUCTIONS_EXCEED_GROSS'
  | 'REFUND_DEDUCTION_INVALID';

/** A typed refusal; the caller maps it to its transport (HTTP / inbox). */
export class RefundDeductionError extends Error {
  constructor(
    readonly code: DeductionErrorCode,
    readonly details?: Record<string, unknown>,
  ) {
    super(code);
    this.name = 'RefundDeductionError';
  }
}

const sameItem = (a: ExpectedDeduction, b: ExpectedDeduction) =>
  a.kind === b.kind &&
  a.amountCents === b.amountCents &&
  (a.percent ?? null) === (b.percent ?? null);

const cleanReason = (reason: string | undefined): string | null => {
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  return trimmed.length > 0 && trimmed.length <= DEDUCTION_REASON_MAX
    ? trimmed
    : null;
};

/** The server amount of a requested item (shape already validated). */
function computeRequested(
  item: RequestedDeduction,
  facts: DeductionFacts,
): ExpectedDeduction {
  switch (item.kind) {
    case 'SHIPPING':
      return {
        kind: 'SHIPPING',
        amountCents: Math.min(
          Math.max(0, facts.shippingChargeCents),
          facts.paidCents,
        ),
        percent: null,
      };
    case 'PERCENT':
      return {
        kind: 'PERCENT',
        amountCents: percentOf(facts.paidCents, item.percent as number),
        percent: item.percent as number,
      };
    case 'MANUAL':
      return {
        kind: 'MANUAL',
        amountCents: item.amountCents as number,
        percent: null,
      };
  }
}

/** Shape of one requested item; throws REFUND_DEDUCTION_INVALID (400). */
export function assertRequestedShape(items: readonly RequestedDeduction[]) {
  if (items.length > MAX_REFUND_DEDUCTIONS) {
    throw new RefundDeductionError('REFUND_DEDUCTION_INVALID');
  }
  for (const item of items) {
    if (!(REFUND_DEDUCTION_KINDS as readonly string[]).includes(item.kind)) {
      throw new RefundDeductionError('REFUND_DEDUCTION_INVALID');
    }
    if (item.kind === 'PERCENT' && !isValidDeductionPercent(item.percent)) {
      throw new RefundDeductionError('REFUND_DEDUCTION_INVALID');
    }
    if (
      item.kind === 'MANUAL' &&
      !(
        typeof item.amountCents === 'number' &&
        Number.isSafeInteger(item.amountCents) &&
        item.amountCents >= 1
      )
    ) {
      throw new RefundDeductionError('REFUND_DEDUCTION_INVALID');
    }
    if (
      item.note !== undefined &&
      (typeof item.note !== 'string' || item.note.length > DEDUCTION_NOTE_MAX)
    ) {
      throw new RefundDeductionError('REFUND_DEDUCTION_INVALID');
    }
  }
}

export interface ResolveDeductionsInput {
  /** The list the request is compared with (expected, or currently applied). */
  baseline: ReadonlyArray<ExpectedDeduction | AppliedDeduction>;
  /** `undefined` = keep the baseline (minus `removed` kinds). */
  requested: readonly RequestedDeduction[] | undefined;
  removed?: readonly RemovedDeduction[];
  /** A reason applied to every changed item that has none (PATCH). */
  defaultReason?: string;
  facts: DeductionFacts;
  canEdit: boolean;
  actor: { id: string; name: string } | null;
  now: Date;
}

export interface ResolvedDeductions {
  deductions: AppliedDeduction[];
  /** True when the result differs from the baseline. */
  changed: boolean;
}

/**
 * The deductions to apply (doc 74 §3.2): omitted = the baseline as is (no
 * permission); exactly the baseline = the same; anything else needs
 * `canEdit` (403 REFUND_DEDUCTION_FORBIDDEN) and a reason on every changed /
 * added item and on every removed baseline item (400
 * REFUND_DEDUCTION_REASON_REQUIRED). Then Σ ≤ paid (422
 * DEDUCTIONS_EXCEED_GROSS {grossCents}). Unchanged items keep their
 * baseline metadata (policy items stay `byUser: null`).
 */
export function resolveDeductions(
  input: ResolveDeductionsInput,
): ResolvedDeductions {
  const { baseline, facts, now } = input;
  const at = now.toISOString();
  const keep = (
    item: ExpectedDeduction | AppliedDeduction,
  ): AppliedDeduction =>
    'at' in item ? { ...item } : { ...item, reason: null, byUser: null, at };

  const removed = input.removed ?? [];
  const requested =
    input.requested ??
    (removed.length === 0
      ? undefined
      : baseline
          .filter((item) => !removed.some((r) => r.kind === item.kind))
          .map(
            (item): RequestedDeduction => ({
              kind: item.kind,
              amountCents: item.amountCents,
              ...(item.percent !== null ? { percent: item.percent } : {}),
            }),
          ));
  if (requested === undefined) {
    return { deductions: baseline.map(keep), changed: false };
  }
  assertRequestedShape(requested);
  const computed = requested.map((item) => computeRequested(item, facts));

  // Match each computed item with an unused identical baseline item.
  const unused = [...baseline.keys()];
  const matchOf = computed.map((item) => {
    const index = unused.findIndex((i) => sameItem(baseline[i], item));
    if (index < 0) return null;
    const [baselineIndex] = unused.splice(index, 1);
    return baselineIndex;
  });
  const leftover = unused.map((i) => baseline[i]);
  const changed =
    leftover.length > 0 || matchOf.some((match) => match === null);

  if (!changed) {
    return {
      deductions: matchOf.map((i) => keep(baseline[i as number])),
      changed: false,
    };
  }
  if (!input.canEdit) {
    throw new RefundDeductionError('REFUND_DEDUCTION_FORBIDDEN');
  }
  const defaultReason = cleanReason(input.defaultReason);
  const reasons = requested.map((item, i) =>
    matchOf[i] === null ? (cleanReason(item.reason) ?? defaultReason) : null,
  );
  const missingAdded = matchOf.some(
    (match, i) => match === null && reasons[i] === null,
  );
  // A baseline item that is gone needs a reason: its removal entry's, or the
  // reason of the changed item of the same kind that replaces it (PERCENT
  // 10 → 5 is a change, not a removal plus an addition).
  const missingRemoved = leftover.some(
    (item) =>
      defaultReason === null &&
      !removed.some(
        (r) => r.kind === item.kind && cleanReason(r.reason) !== null,
      ) &&
      !requested.some(
        (req, i) =>
          matchOf[i] === null && req.kind === item.kind && reasons[i] !== null,
      ),
  );
  if (missingAdded || missingRemoved) {
    throw new RefundDeductionError('REFUND_DEDUCTION_REASON_REQUIRED');
  }
  const deductions = computed.map((item, i): AppliedDeduction => {
    const match = matchOf[i];
    if (match !== null) return keep(baseline[match]);
    return {
      ...item,
      reason: reasons[i],
      ...(requested[i].kind === 'MANUAL' && requested[i].note
        ? { note: requested[i].note }
        : {}),
      byUser: input.actor,
      at,
    };
  });
  if (sumDeductions(deductions) > facts.paidCents) {
    throw new RefundDeductionError('DEDUCTIONS_EXCEED_GROSS', {
      grossCents: facts.paidCents,
    });
  }
  return { deductions, changed: true };
}

/** The bot / feed projection of applied deductions (`{kind, amountCents, percent}`). */
export const publicDeductions = (
  deductions: ReadonlyArray<ExpectedDeduction>,
): ExpectedDeduction[] =>
  deductions.map((d) => ({
    kind: d.kind,
    amountCents: d.amountCents,
    percent: d.percent ?? null,
  }));

/** Reads the stored JSON column defensively (legacy rows: `[]`). */
export function readAppliedDeductions(value: unknown): AppliedDeduction[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is AppliedDeduction =>
      typeof item === 'object' &&
      item !== null &&
      typeof (item as AppliedDeduction).kind === 'string' &&
      typeof (item as AppliedDeduction).amountCents === 'number',
  );
}
