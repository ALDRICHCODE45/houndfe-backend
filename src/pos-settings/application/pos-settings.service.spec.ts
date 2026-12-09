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
  const prisma = { tenantPosSettings } as unknown as PrismaService;
  return { service: new PosSettingsService(prisma), tenantPosSettings };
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
});
