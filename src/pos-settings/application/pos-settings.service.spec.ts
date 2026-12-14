/**
 * pos-manager-approval / T1 (S1) — per-sucursal POS settings. No row means
 * the default (`manualPriceManagerApprovalPercent: null` = never). Every
 * query carries `tenantId` explicitly (base client, like the shipping
 * support policy service).
 */
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { PosSettingsService } from './pos-settings.service';

const UPDATED = new Date('2026-12-04T10:00:00.000Z');

function harness(row: unknown) {
  const tenantPosSettings = {
    findUnique: jest.fn().mockResolvedValue(row),
    upsert: jest.fn(
      (args: {
        create: { manualPriceManagerApprovalPercent: number | null };
      }) =>
        Promise.resolve({
          tenantId: 't1',
          manualPriceManagerApprovalPercent:
            args.create.manualPriceManagerApprovalPercent,
          updatedAt: UPDATED,
        }),
    ),
  };
  // T2 verifier follow-up: a PUT of the bot-cancel keys runs in a
  // transaction (row created if missing, read under FOR UPDATE).
  const tx = {
    tenantPosSettings: {
      ...tenantPosSettings,
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const prisma = {
    tenantPosSettings,
    $transaction: jest.fn((work: (client: typeof tx) => Promise<unknown>) =>
      work(tx),
    ),
  } as unknown as PrismaService;
  return { service: new PosSettingsService(prisma), tenantPosSettings, tx };
}

describe('PosSettingsService (S1)', () => {
  it('returns the default (null, never configured) when the tenant has no row', async () => {
    const h = harness(null);
    await expect(h.service.get('t1')).resolves.toEqual({
      manualPriceManagerApprovalPercent: null,
      // reserved-stock / T1 — the historic behaviour by default.
      stockDeductionMode: 'AT_SALE',
      reservedStockPolicy: 'BLOCK',
      // customer-credit / T1 (S1) — nothing changes until configured.
      defaultCreditDays: 15,
      defaultCreditLimitCents: null,
      creditOverLimitPolicy: 'WARN',
      creditOverduePolicy: 'OFF',
      // customer-credit / T2 (S8) — customer reminders OFF by default.
      creditRemindersEnabled: false,
      creditReminderOffsetsDays: [-3, 0, 7],
      // bot-sale-cancel / T2 — paid bot cancels at once, no deductions.
      botCancelMode: 'INSTANT',
      botCancelApprovalThresholdCents: null,
      botCancelApprovalReminderHours: 24,
      refundDeductionPolicy: { type: 'NONE', percent: null },
      // move-sale / T4 (L23) — 30 days after the cut by default.
      saleMoveClosedTillCorrectionMaxDays: 30,
      updatedAt: null,
    });
    expect(h.tenantPosSettings.findUnique).toHaveBeenCalledWith({
      where: { tenantId: 't1' },
    });
  });

  it('returns the stored threshold', async () => {
    const h = harness({
      tenantId: 't1',
      manualPriceManagerApprovalPercent: 20,
      updatedAt: UPDATED,
    });
    await expect(h.service.get('t1')).resolves.toEqual({
      manualPriceManagerApprovalPercent: 20,
      // bot-sale-cancel / T2 — read from the (partial) row.
      refundDeductionPolicy: expect.any(Object) as unknown,
      updatedAt: UPDATED.toISOString(),
    });
    await expect(h.service.thresholdPercent('t1')).resolves.toBe(20);
  });

  it('reserved-stock T1: stores the stock fields only when sent (omitted = unchanged)', async () => {
    const h = harness(null);
    await h.service.put('t1', 'actor', {
      manualPriceManagerApprovalPercent: null,
      stockDeductionMode: 'AT_DELIVERY',
      reservedStockPolicy: 'ALLOW_WITH_PIN',
    });
    expect(h.tenantPosSettings.upsert).toHaveBeenLastCalledWith({
      where: { tenantId: 't1' },
      create: {
        tenantId: 't1',
        manualPriceManagerApprovalPercent: null,
        stockDeductionMode: 'AT_DELIVERY',
        reservedStockPolicy: 'ALLOW_WITH_PIN',
        updatedById: 'actor',
      },
      update: {
        manualPriceManagerApprovalPercent: null,
        stockDeductionMode: 'AT_DELIVERY',
        reservedStockPolicy: 'ALLOW_WITH_PIN',
        updatedById: 'actor',
      },
    });
    await expect(
      h.service.put('t1', 'actor', {
        manualPriceManagerApprovalPercent: null,
        stockDeductionMode: 'LATER' as never,
      }),
    ).rejects.toMatchObject({ code: 'POS_SETTINGS_INVALID' });
  });

  it('customer-credit T1: stores the credit fields only when sent; null clears the limit; the domain guard refuses bad values', async () => {
    const h = harness(null);
    await h.service.put('t1', 'actor', {
      manualPriceManagerApprovalPercent: null,
      defaultCreditDays: 30,
      defaultCreditLimitCents: null,
      creditOverLimitPolicy: 'BLOCK',
      creditOverduePolicy: 'WARN',
    });
    expect(h.tenantPosSettings.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        update: {
          manualPriceManagerApprovalPercent: null,
          defaultCreditDays: 30,
          defaultCreditLimitCents: null,
          creditOverLimitPolicy: 'BLOCK',
          creditOverduePolicy: 'WARN',
          updatedById: 'actor',
        },
      }),
    );
    for (const bad of [
      { defaultCreditDays: 0 },
      { defaultCreditDays: 366 },
      { defaultCreditLimitCents: -1 },
      { creditOverLimitPolicy: 'NEVER' as never },
      { creditOverduePolicy: 'ALLOW' as never },
    ]) {
      await expect(
        h.service.put('t1', 'actor', {
          manualPriceManagerApprovalPercent: null,
          ...bad,
        }),
      ).rejects.toMatchObject({ code: 'POS_SETTINGS_INVALID' });
    }
  });

  it('customer-credit T2: stores the reminder switch and the offsets sorted; omitted = unchanged; bad offsets refused', async () => {
    const h = harness(null);
    await h.service.put('t1', 'actor', {
      manualPriceManagerApprovalPercent: null,
      creditRemindersEnabled: true,
      creditReminderOffsetsDays: [7, -3, 0, 90, -30],
    });
    expect(h.tenantPosSettings.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        update: {
          manualPriceManagerApprovalPercent: null,
          creditRemindersEnabled: true,
          creditReminderOffsetsDays: [-30, -3, 0, 7, 90],
          updatedById: 'actor',
        },
      }),
    );
    await h.service.put('t1', 'actor', {
      manualPriceManagerApprovalPercent: null,
      creditReminderOffsetsDays: [],
    });
    expect(h.tenantPosSettings.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          creditReminderOffsetsDays: [],
        }) as unknown,
      }),
    );
    for (const bad of [
      { creditReminderOffsetsDays: [-31] },
      { creditReminderOffsetsDays: [91] },
      { creditReminderOffsetsDays: [1.5] },
      { creditReminderOffsetsDays: [0, 0] },
      { creditReminderOffsetsDays: [-3, -2, -1, 0, 1, 2] },
      { creditReminderOffsetsDays: null as never },
      { creditRemindersEnabled: 'yes' as never },
    ]) {
      await expect(
        h.service.put('t1', 'actor', {
          manualPriceManagerApprovalPercent: null,
          ...bad,
        }),
      ).rejects.toMatchObject({ code: 'POS_SETTINGS_INVALID' });
    }
  });

  it('move-sale L23: reads the stored limit (null = no limit); stores it only when sent; the domain guard refuses bad values', async () => {
    const stored = harness({
      tenantId: 't1',
      manualPriceManagerApprovalPercent: null,
      saleMoveClosedTillCorrectionMaxDays: null,
      updatedAt: UPDATED,
    });
    await expect(stored.service.get('t1')).resolves.toMatchObject({
      saleMoveClosedTillCorrectionMaxDays: null,
    });

    const h = harness(null);
    await h.service.put('t1', 'actor', {
      manualPriceManagerApprovalPercent: null,
      saleMoveClosedTillCorrectionMaxDays: 45,
    });
    expect(h.tenantPosSettings.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        update: {
          manualPriceManagerApprovalPercent: null,
          saleMoveClosedTillCorrectionMaxDays: 45,
          updatedById: 'actor',
        },
      }),
    );
    await h.service.put('t1', 'actor', {
      manualPriceManagerApprovalPercent: null,
      saleMoveClosedTillCorrectionMaxDays: null,
    });
    expect(h.tenantPosSettings.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          saleMoveClosedTillCorrectionMaxDays: null,
        }),
      }),
    );
    await h.service.put('t1', 'actor', {
      manualPriceManagerApprovalPercent: null,
    });
    expect(
      (
        h.tenantPosSettings.upsert.mock.lastCall as unknown as [
          { update: Record<string, unknown> },
        ]
      )[0].update,
    ).not.toHaveProperty('saleMoveClosedTillCorrectionMaxDays');
    for (const bad of [-1, 3651, 2.5]) {
      await expect(
        h.service.put('t1', 'actor', {
          manualPriceManagerApprovalPercent: null,
          saleMoveClosedTillCorrectionMaxDays: bad,
        }),
      ).rejects.toMatchObject({ code: 'POS_SETTINGS_INVALID' });
    }
  });

  it('thresholdPercent is null without a row', async () => {
    await expect(harness(null).service.thresholdPercent('t1')).resolves.toBe(
      null,
    );
  });

  it('upserts the tenant row with the actor', async () => {
    const h = harness(null);
    await expect(
      h.service.put('t1', 'actor', { manualPriceManagerApprovalPercent: 15 }),
    ).resolves.toEqual({
      manualPriceManagerApprovalPercent: 15,
      // bot-sale-cancel / T2 — read from the (partial) row.
      refundDeductionPolicy: expect.any(Object) as unknown,
      updatedAt: UPDATED.toISOString(),
    });
    expect(h.tenantPosSettings.upsert).toHaveBeenCalledWith({
      where: { tenantId: 't1' },
      create: {
        tenantId: 't1',
        manualPriceManagerApprovalPercent: 15,
        updatedById: 'actor',
      },
      update: { manualPriceManagerApprovalPercent: 15, updatedById: 'actor' },
    });
  });

  it('stores null (turn the approval off)', async () => {
    const h = harness(null);
    await expect(
      h.service.put('t1', 'actor', { manualPriceManagerApprovalPercent: null }),
    ).resolves.toMatchObject({ manualPriceManagerApprovalPercent: null });
  });

  it.each([0, 100, 2.5])(
    'refuses %p even if the DTO was bypassed (domain guard)',
    async (value) => {
      const h = harness(null);
      await expect(
        h.service.put('t1', 'actor', {
          manualPriceManagerApprovalPercent: value,
        }),
      ).rejects.toMatchObject({ code: 'POS_SETTINGS_INVALID' });
      expect(h.tenantPosSettings.upsert).not.toHaveBeenCalled();
    },
  );

  it('bot-sale-cancel T2: the four new keys are validated against the stored row and saved', async () => {
    const h = harness(null);
    await expect(
      h.service.put('t1', 'actor', {
        manualPriceManagerApprovalPercent: null,
        botCancelMode: 'APPROVAL_ABOVE_THRESHOLD',
      }),
    ).rejects.toMatchObject({
      response: {
        error: 'VALIDATION',
        fields: { botCancelApprovalThresholdCents: 'THRESHOLD_REQUIRED' },
      },
    });
    await h.service.put('t1', 'actor', {
      manualPriceManagerApprovalPercent: null,
      botCancelMode: 'APPROVAL_ABOVE_THRESHOLD',
      botCancelApprovalThresholdCents: 50000,
      botCancelApprovalReminderHours: 6,
      refundDeductionPolicy: { type: 'PERCENT', percent: 12.5 },
    });
    const call = h.tenantPosSettings.upsert.mock.lastCall as unknown as [
      { update: Record<string, unknown> },
    ];
    expect(call[0].update).toMatchObject({
      botCancelMode: 'APPROVAL_ABOVE_THRESHOLD',
      botCancelApprovalThresholdCents: 50000,
      botCancelApprovalReminderHours: 6,
      refundDeductionType: 'PERCENT',
    });
    expect(String(call[0].update.refundDeductionPercent)).toBe('12.5');
    // Validated on the row read under its lock, inside the transaction.
    expect(h.tx.tenantPosSettings.createMany).toHaveBeenCalledWith({
      data: [{ tenantId: 't1', updatedById: 'actor' }],
      skipDuplicates: true,
    });
    expect(h.tx.$queryRaw).toHaveBeenCalled();
  });
});
