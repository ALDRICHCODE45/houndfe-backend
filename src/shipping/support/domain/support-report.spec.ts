/**
 * shipping-support-policy / T3 (S4; contract §4.3, §11.1 Q5, §12.5) — query
 * validation and grouping math of the support report.
 */
import {
  buildSupportReport,
  parseSupportReportQuery,
  SupportReportInvalidError,
  type SupportReportQuery,
  type SupportReportRow,
} from './support-report';

function row(overrides: Partial<SupportReportRow> = {}): SupportReportRow {
  return {
    localDate: '2026-12-01',
    channel: 'POS',
    costCents: 30000,
    supportCents: 24000,
    customerChargeCents: 6000,
    saleChargeCents: 6000,
    insuranceChargedToCustomer: null,
    insuranceCostCents: null,
    policyVersion: 1,
    winningRule: 'PER_PIECE',
    override: null,
    computedSupportCents: null,
    ...overrides,
  };
}

const query = (
  groupBy: SupportReportQuery['groupBy'],
  from = '2026-12-01',
  to = '2026-12-03',
): SupportReportQuery => ({ from, to, groupBy });

const zero = {
  orders: 0,
  costCents: 0,
  supportCents: 0,
  chargedCents: 0,
  manualAdjustmentCents: 0,
};

describe('parseSupportReportQuery', () => {
  it('accepts a half-open local range and defaults groupBy to day', () => {
    expect(
      parseSupportReportQuery({ from: '2026-12-01', to: '2026-12-02' }),
    ).toEqual({ from: '2026-12-01', to: '2026-12-02', groupBy: 'day' });
    expect(
      parseSupportReportQuery({
        from: '2026-01-01',
        to: '2027-01-02',
        groupBy: 'rule',
      }),
    ).toEqual({ from: '2026-01-01', to: '2027-01-02', groupBy: 'rule' });
  });

  it.each([
    [{ to: '2026-12-02' }, 'from', 'REQUIRED'],
    [{ from: '', to: '2026-12-02' }, 'from', 'REQUIRED'],
    [{ from: '2026-12-01' }, 'to', 'REQUIRED'],
    [{ from: '2026-13-01', to: '2026-12-02' }, 'from', 'INVALID_DATE'],
    [{ from: '2026-02-30', to: '2026-12-02' }, 'from', 'INVALID_DATE'],
    [
      { from: '2026-12-01T00:00:00Z', to: '2026-12-02' },
      'from',
      'INVALID_DATE',
    ],
    [{ from: ['2026-12-01'], to: '2026-12-02' }, 'from', 'INVALID_DATE'],
    [{ from: '2026-12-01', to: '2026-12-1' }, 'to', 'INVALID_DATE'],
    [{ from: '2026-12-02', to: '2026-12-02' }, 'to', 'NOT_AFTER_FROM'],
    [{ from: '2026-12-03', to: '2026-12-02' }, 'to', 'NOT_AFTER_FROM'],
    // 2028 is a leap year: 2028-01-01 → 2029-01-02 is 367 days.
    [{ from: '2028-01-01', to: '2029-01-02' }, 'to', 'OUT_OF_RANGE'],
    [
      { from: '2026-12-01', to: '2026-12-02', groupBy: 'week' },
      'groupBy',
      'OUT_OF_RANGE',
    ],
    [
      { from: '2026-12-01', to: '2026-12-02', groupBy: ['day'] },
      'groupBy',
      'OUT_OF_RANGE',
    ],
  ])('%j → %s %s', (input, field, rule) => {
    let caught: unknown;
    try {
      parseSupportReportQuery(input);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SupportReportInvalidError);
    expect(caught).toMatchObject({ field, rule });
  });

  it('allows exactly 366 days', () => {
    expect(
      parseSupportReportQuery({ from: '2028-01-01', to: '2029-01-01' }).to,
    ).toBe('2029-01-01');
  });
});

describe('buildSupportReport', () => {
  it('day: one group per local date of [from, to), zeros included', () => {
    const report = buildSupportReport(query('day'), [
      row(),
      row({
        localDate: '2026-12-01',
        costCents: 10000,
        supportCents: 0,
        customerChargeCents: 10000,
        saleChargeCents: 10000,
        computedChargeCents: 10000,
        winningRule: null,
      }),
    ]);
    expect(report.groups).toEqual([
      {
        key: '2026-12-01',
        orders: 2,
        costCents: 40000,
        supportCents: 24000,
        chargedCents: 16000,
        manualAdjustmentCents: 0,
      },
      { key: '2026-12-02', ...zero },
    ]);
    expect(report.totals).toEqual({
      orders: 2,
      costCents: 40000,
      supportCents: 24000,
      chargedCents: 16000,
      manualAdjustmentCents: 0,
    });
  });

  it('channel: POS and CHATBOT (ONLINE sales) always present', () => {
    const report = buildSupportReport(query('channel'), [
      row({ channel: 'ONLINE', computedChargeCents: null }),
    ]);
    expect(report.groups).toEqual([
      { key: 'POS', ...zero },
      {
        key: 'CHATBOT',
        orders: 1,
        costCents: 30000,
        supportCents: 24000,
        chargedCents: 6000,
        manualAdjustmentCents: 0,
      },
    ]);
  });

  it('charged = the sale charge minus the insurance the customer pays; the adjustment is option charge − charged', () => {
    // Option: cost 30000, support 24000, charge 6000; insurance 1500 paid by
    // the customer. The manager charged 5500 in total (4000 shipping + 1500
    // insurance): the store absorbed 2000 more.
    const report = buildSupportReport(query('channel'), [
      row({
        insuranceChargedToCustomer: true,
        insuranceCostCents: 1500,
        saleChargeCents: 5500,
      }),
    ]);
    expect(report.totals).toEqual({
      orders: 1,
      costCents: 30000,
      supportCents: 24000,
      chargedCents: 4000,
      manualAdjustmentCents: 2000,
    });
    // charged = cost − support − manualAdjustment.
    expect(report.totals.chargedCents).toBe(
      report.totals.costCents -
        report.totals.supportCents -
        report.totals.manualAdjustmentCents,
    );
  });

  it('insurance absorbed by the store (or no insurance) is not subtracted', () => {
    const report = buildSupportReport(query('channel'), [
      row({ insuranceChargedToCustomer: false, insuranceCostCents: 1500 }),
      row({ insuranceChargedToCustomer: null, insuranceCostCents: 1500 }),
    ]);
    expect(report.totals).toMatchObject({
      chargedCents: 12000,
      manualAdjustmentCents: 0,
    });
  });

  it('FREE preset with the insurance charged: charged shipping is 0, never negative', () => {
    const report = buildSupportReport(query('rule'), [
      // FREE (L8 «B»): the sale keeps only the 2500 insurance.
      row({
        insuranceChargedToCustomer: true,
        insuranceCostCents: 2500,
        saleChargeCents: 2500,
      }),
      // A sale charge below the option's insurance (e.g. after an option
      // change to a dearer insurance) clamps to 0.
      row({
        insuranceChargedToCustomer: true,
        insuranceCostCents: 2500,
        saleChargeCents: 1000,
      }),
    ]);
    expect(report.totals).toEqual({
      orders: 2,
      costCents: 60000,
      supportCents: 48000,
      chargedCents: 0,
      manualAdjustmentCents: 12000,
    });
    expect(
      report.groups.find((g) => g.key === 'MANUAL_ADJUSTMENT')!.orders,
    ).toBe(2);
  });

  it('an option change keeps the sale charge: charged comes from the sale, not the new option', () => {
    // Charged 15000 for the first option; changed to an option whose
    // customer charge is 6000 (charge unchanged, OPTION_CHANGE).
    const report = buildSupportReport(query('rule'), [
      row({ saleChargeCents: 15000 }),
    ]);
    expect(report.totals).toEqual({
      orders: 1,
      costCents: 30000,
      supportCents: 24000,
      chargedCents: 15000,
      manualAdjustmentCents: -9000,
    });
  });

  it('bot sales: charged is the sale charge (no insurance)', () => {
    const report = buildSupportReport(query('channel'), [
      row({ channel: 'ONLINE', saleChargeCents: 4000 }),
    ]);
    expect(report.groups.find((g) => g.key === 'CHATBOT')).toMatchObject({
      chargedCents: 4000,
      manualAdjustmentCents: 2000,
    });
  });

  it('a manager charging MORE than the option gives a negative adjustment', () => {
    const report = buildSupportReport(query('rule'), [
      row({ saleChargeCents: 9000 }),
    ]);
    const manual = report.groups.find((g) => g.key === 'MANUAL_ADJUSTMENT');
    expect(manual).toEqual({
      key: 'MANUAL_ADJUSTMENT',
      orders: 1,
      costCents: 30000,
      supportCents: 24000,
      chargedCents: 9000,
      manualAdjustmentCents: -3000,
    });
  });

  it('charged equal to the option charge (never adjusted, or reset by DEFAULT / re-select) → not adjusted', () => {
    const report = buildSupportReport(query('rule'), [row(), row()]);
    expect(report.groups.find((g) => g.key === 'MANUAL_ADJUSTMENT')).toEqual({
      key: 'MANUAL_ADJUSTMENT',
      ...zero,
    });
    expect(report.totals.manualAdjustmentCents).toBe(0);
    expect(report.totals.chargedCents).toBe(12000);
  });

  it('a charge that differs without an audit row still counts as an adjustment (the sale is the truth)', () => {
    const report = buildSupportReport(query('rule'), [
      row({ saleChargeCents: 0 }),
    ]);
    expect(report.groups.find((g) => g.key === 'MANUAL_ADJUSTMENT')).toEqual({
      key: 'MANUAL_ADJUSTMENT',
      orders: 1,
      costCents: 30000,
      supportCents: 24000,
      chargedCents: 0,
      manualAdjustmentCents: 6000,
    });
  });

  it('rule: winning rules, NO_SUPPORT and LEGACY partition the orders; MANUAL_ADJUSTMENT overlaps', () => {
    const rows = [
      row({ winningRule: 'PER_PIECE' }),
      row({
        winningRule: 'FREE_FROM_TOTAL',
        supportCents: 30000,
        customerChargeCents: 0,
        saleChargeCents: 0,
      }),
      row({
        winningRule: 'PERCENT_OF_COST',
        supportCents: 15000,
        customerChargeCents: 15000,
        saleChargeCents: 0,
      }),
      row({
        winningRule: 'FIXED_PER_ORDER',
        supportCents: 10000,
        customerChargeCents: 20000,
        saleChargeCents: 20000,
      }),
      // Policy priced, support 0 (no rule met / scope excluded).
      row({
        winningRule: null,
        supportCents: 0,
        customerChargeCents: 30000,
        saleChargeCents: 30000,
      }),
      // Priced before the policy existed (no snapshot), even with support.
      row({
        policyVersion: null,
        winningRule: null,
        channel: 'ONLINE',
      }),
    ];
    const report = buildSupportReport(query('rule'), rows);
    expect(report.groups.map((g) => g.key)).toEqual([
      'PER_PIECE',
      'FREE_FROM_TOTAL',
      'PERCENT_OF_COST',
      'FIXED_PER_ORDER',
      'NO_SUPPORT',
      'LEGACY',
      'MANUAL_ADJUSTMENT',
    ]);
    const byKey = Object.fromEntries(report.groups.map((g) => [g.key, g]));
    expect(byKey.PERCENT_OF_COST).toEqual({
      key: 'PERCENT_OF_COST',
      orders: 1,
      costCents: 30000,
      supportCents: 15000,
      chargedCents: 0,
      manualAdjustmentCents: 15000,
    });
    expect(byKey.MANUAL_ADJUSTMENT).toEqual({
      ...byKey.PERCENT_OF_COST,
      key: 'MANUAL_ADJUSTMENT',
    });
    expect(byKey.NO_SUPPORT.orders).toBe(1);
    expect(byKey.NO_SUPPORT.supportCents).toBe(0);
    expect(byKey.LEGACY).toEqual({
      key: 'LEGACY',
      orders: 1,
      costCents: 30000,
      supportCents: 24000,
      chargedCents: 6000,
      manualAdjustmentCents: 0,
    });

    // Totals count each order once: the partition sums to them, the
    // MANUAL_ADJUSTMENT overlay is not added again.
    const partition = report.groups.filter(
      (g) => g.key !== 'MANUAL_ADJUSTMENT',
    );
    const sum = (field: keyof typeof zero) =>
      partition.reduce((acc, g) => acc + g[field], 0);
    expect(report.totals).toEqual({
      orders: 6,
      costCents: sum('costCents'),
      supportCents: sum('supportCents'),
      chargedCents: sum('chargedCents'),
      manualAdjustmentCents: sum('manualAdjustmentCents'),
    });
    expect(report.totals.orders).toBe(sum('orders'));
  });

  it('an unknown or NONE winning rule with support is LEGACY; with zero support NO_SUPPORT', () => {
    const report = buildSupportReport(query('rule'), [
      row({ winningRule: 'MYSTERY' }),
      row({ winningRule: 'NONE', supportCents: 0 }),
    ]);
    const byKey = Object.fromEntries(report.groups.map((g) => [g.key, g]));
    expect(byKey.LEGACY.orders).toBe(1);
    expect(byKey.NO_SUPPORT.orders).toBe(1);
  });

  it('T5 verify: a staff-approved bot quote (override SHIPPING_CHARGE_REVIEW) counts as a manual adjustment of computed charge − charged; partition by the computed rule', () => {
    // Policy: PER_PIECE 24000 of 30000. Staff approved charge 5000
    // (support 25000): the quote row carries 25000 / 5000.
    const approved = row({
      channel: 'ONLINE',
      supportCents: 25000,
      customerChargeCents: 5000,
      saleChargeCents: 5000,
      winningRule: 'PER_PIECE',
      override: 'SHIPPING_CHARGE_REVIEW',
      computedSupportCents: 24000,
    });
    // Staff approved a charge ABOVE the policy one (support 20000).
    const stricter = row({
      channel: 'ONLINE',
      supportCents: 20000,
      customerChargeCents: 10000,
      saleChargeCents: 10000,
      override: 'SHIPPING_CHARGE_REVIEW',
      computedSupportCents: 24000,
    });
    // Staff approved exactly the policy amount: still a staff decision.
    const same = row({
      channel: 'ONLINE',
      override: 'SHIPPING_CHARGE_REVIEW',
      computedSupportCents: 24000,
    });
    // Policy gave nothing (NO_SUPPORT), staff gave free shipping.
    const free = row({
      channel: 'ONLINE',
      supportCents: 30000,
      customerChargeCents: 0,
      saleChargeCents: 0,
      winningRule: null,
      override: 'SHIPPING_CHARGE_REVIEW',
      computedSupportCents: 0,
    });
    const report = buildSupportReport(query('rule'), [
      approved,
      stricter,
      same,
      free,
    ]);
    const byKey = Object.fromEntries(report.groups.map((g) => [g.key, g]));
    expect(byKey.PER_PIECE).toEqual({
      key: 'PER_PIECE',
      orders: 3,
      costCents: 90000,
      supportCents: 72000,
      chargedCents: 5000 + 10000 + 6000,
      // (6000 − 5000) + (6000 − 10000) + (6000 − 6000)
      manualAdjustmentCents: 1000 - 4000 + 0,
    });
    expect(byKey.NO_SUPPORT).toEqual({
      key: 'NO_SUPPORT',
      orders: 1,
      costCents: 30000,
      supportCents: 0,
      chargedCents: 0,
      manualAdjustmentCents: 30000,
    });
    expect(byKey.MANUAL_ADJUSTMENT).toEqual({
      key: 'MANUAL_ADJUSTMENT',
      orders: 4,
      costCents: 120000,
      supportCents: 72000,
      chargedCents: 21000,
      manualAdjustmentCents: 27000,
    });
    // Partition unchanged: each order once; charged = cost − support − manual.
    expect(report.totals).toEqual({
      orders: 4,
      costCents: 120000,
      supportCents: 72000,
      chargedCents: 21000,
      manualAdjustmentCents: 27000,
    });
    const t = report.totals;
    expect(t.chargedCents).toBe(
      t.costCents - t.supportCents - t.manualAdjustmentCents,
    );
  });

  it('an override without a readable computed support keeps the stored support, still counted as manual', () => {
    const report = buildSupportReport(query('rule'), [
      row({ override: 'SHIPPING_CHARGE_REVIEW', computedSupportCents: null }),
    ]);
    const byKey = Object.fromEntries(report.groups.map((g) => [g.key, g]));
    expect(byKey.PER_PIECE.orders).toBe(1);
    expect(byKey.MANUAL_ADJUSTMENT).toMatchObject({
      orders: 1,
      supportCents: 24000,
      manualAdjustmentCents: 0,
    });
  });

  it('echoes the query and the business timezone', () => {
    const report = buildSupportReport(query('channel'), []);
    expect(report).toMatchObject({
      from: '2026-12-01',
      to: '2026-12-03',
      groupBy: 'channel',
      timeZone: 'America/Mexico_City',
      totals: zero,
    });
  });
});
