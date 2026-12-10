/**
 * bot-sale-cancel / T2 (S12, owner L6) — expected deductions and the rules
 * for changing them (permission, reasons, server-computed amounts, gross cap).
 */
import {
  RefundDeductionError,
  expectedDeductions,
  isValidDeductionPercent,
  percentOf,
  resolveDeductions,
  type ExpectedDeduction,
} from './refund-deductions';

const NOW = new Date('2026-12-10T18:00:00.000Z');
const facts = { paidCents: 89800, shippingChargeCents: 9900 };
const actor = { id: 'u-1', name: 'Gerente' };
const SHIPPING: ExpectedDeduction = {
  kind: 'SHIPPING',
  amountCents: 9900,
  percent: null,
};

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    return error instanceof RefundDeductionError ? error.code : 'OTHER';
  }
  return undefined;
};

describe('expectedDeductions', () => {
  it('NONE → []; SHIPPING → the shipping charge capped at paid; PERCENT → half-up', () => {
    expect(expectedDeductions({ type: 'NONE', percent: null }, facts)).toEqual(
      [],
    );
    expect(
      expectedDeductions({ type: 'SHIPPING', percent: null }, facts),
    ).toEqual([SHIPPING]);
    expect(
      expectedDeductions(
        { type: 'SHIPPING', percent: null },
        { paidCents: 5000, shippingChargeCents: 9900 },
      ),
    ).toEqual([{ kind: 'SHIPPING', amountCents: 5000, percent: null }]);
    expect(
      expectedDeductions({ type: 'PERCENT', percent: 12.5 }, facts),
    ).toEqual([{ kind: 'PERCENT', amountCents: 11225, percent: 12.5 }]);
  });

  it('nothing paid / no shipping → nothing expected', () => {
    expect(
      expectedDeductions(
        { type: 'PERCENT', percent: 10 },
        { paidCents: 0, shippingChargeCents: 9900 },
      ),
    ).toEqual([]);
    expect(
      expectedDeductions(
        { type: 'SHIPPING', percent: null },
        { paidCents: 1000, shippingChargeCents: 0 },
      ),
    ).toEqual([]);
  });

  it('percentOf rounds half up to the cent; percents need 0 < p ≤ 100, 2 decimals', () => {
    expect(percentOf(105, 10)).toBe(11); // 10.5 → 11
    expect(percentOf(104, 10)).toBe(10); // 10.4 → 10
    expect(percentOf(89800, 0.01)).toBe(9); // 8.98 → 9
    expect(isValidDeductionPercent(0.01)).toBe(true);
    expect(isValidDeductionPercent(100)).toBe(true);
    expect(isValidDeductionPercent(0)).toBe(false);
    expect(isValidDeductionPercent(100.01)).toBe(false);
    expect(isValidDeductionPercent(12.345)).toBe(false);
  });
});

describe('resolveDeductions', () => {
  const base = {
    baseline: [SHIPPING],
    facts,
    actor,
    now: NOW,
  };

  it('omitted or identical → the expected list as is, no permission needed', () => {
    for (const requested of [undefined, [{ kind: 'SHIPPING' as const }]]) {
      const result = resolveDeductions({ ...base, requested, canEdit: false });
      expect(result.changed).toBe(false);
      expect(result.deductions).toEqual([
        { ...SHIPPING, reason: null, byUser: null, at: NOW.toISOString() },
      ]);
    }
  });

  it('a different list without the permission → REFUND_DEDUCTION_FORBIDDEN', () => {
    expect(
      codeOf(() =>
        resolveDeductions({ ...base, requested: [], canEdit: false }),
      ),
    ).toBe('REFUND_DEDUCTION_FORBIDDEN');
  });

  it('removals and additions need reasons; a same-kind change carries its own', () => {
    expect(
      codeOf(() =>
        resolveDeductions({ ...base, requested: [], canEdit: true }),
      ),
    ).toBe('REFUND_DEDUCTION_REASON_REQUIRED');
    expect(
      resolveDeductions({
        ...base,
        requested: undefined,
        removed: [{ kind: 'SHIPPING', reason: 'Cortesía' }],
        canEdit: true,
      }).deductions,
    ).toEqual([]);
    expect(
      codeOf(() =>
        resolveDeductions({
          ...base,
          requested: [
            { kind: 'SHIPPING' },
            { kind: 'MANUAL', amountCents: 100 },
          ],
          canEdit: true,
        }),
      ),
    ).toBe('REFUND_DEDUCTION_REASON_REQUIRED');
    const changed = resolveDeductions({
      baseline: [{ kind: 'PERCENT', amountCents: 8980, percent: 10 }],
      requested: [
        { kind: 'PERCENT', percent: 5, amountCents: 1, reason: 'Acuerdo' },
      ],
      facts,
      actor,
      now: NOW,
      canEdit: true,
    });
    expect(changed.deductions).toEqual([
      {
        kind: 'PERCENT',
        amountCents: 4490,
        percent: 5,
        reason: 'Acuerdo',
        byUser: actor,
        at: NOW.toISOString(),
      },
    ]);
  });

  it('the sum may not pass what was paid; MANUAL needs amountCents ≥ 1', () => {
    expect(
      codeOf(() =>
        resolveDeductions({
          ...base,
          requested: [
            { kind: 'SHIPPING' },
            { kind: 'MANUAL', amountCents: 89800, reason: 'x' },
          ],
          canEdit: true,
        }),
      ),
    ).toBe('DEDUCTIONS_EXCEED_GROSS');
    expect(
      codeOf(() =>
        resolveDeductions({
          ...base,
          requested: [{ kind: 'MANUAL', amountCents: 0, reason: 'x' }],
          canEdit: true,
        }),
      ),
    ).toBe('REFUND_DEDUCTION_INVALID');
  });

  it('PATCH style: a default reason covers every change; unchanged items keep their metadata', () => {
    const applied = {
      ...SHIPPING,
      reason: null,
      byUser: null,
      at: '2026-12-09T10:00:00.000Z',
    };
    const result = resolveDeductions({
      baseline: [applied],
      requested: [{ kind: 'SHIPPING' }, { kind: 'MANUAL', amountCents: 2000 }],
      defaultReason: 'Bolsa abierta',
      facts,
      actor,
      now: NOW,
      canEdit: true,
    });
    expect(result.deductions).toEqual([
      applied,
      {
        kind: 'MANUAL',
        amountCents: 2000,
        percent: null,
        reason: 'Bolsa abierta',
        byUser: actor,
        at: NOW.toISOString(),
      },
    ]);
  });
});
