/**
 * pos-manager-approval / T1 (S1) — PUT /tenants/:tenantId/pos-settings body.
 * `manualPriceManagerApprovalPercent` is required as a key: an integer 1–99,
 * or null («nunca»). Validated through the real global pipe options.
 */
import { BadRequestException } from '@nestjs/common';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { UpdatePosSettingsDto } from './update-pos-settings.dto';

// The real global pipe (src/main.ts).
const pipe = createAppValidationPipe();
const run = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: UpdatePosSettingsDto });

describe('UpdatePosSettingsDto (S1)', () => {
  it.each([1, 15, 99])('accepts the integer %p', async (value) => {
    await expect(
      run({ manualPriceManagerApprovalPercent: value }),
    ).resolves.toEqual({ manualPriceManagerApprovalPercent: value });
  });

  it('accepts null (never require approval)', async () => {
    await expect(
      run({ manualPriceManagerApprovalPercent: null }),
    ).resolves.toEqual({ manualPriceManagerApprovalPercent: null });
  });

  it.each([0, 100, -5, 12.5, '20', true])('rejects %p', async (value) => {
    await expect(
      run({ manualPriceManagerApprovalPercent: value }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a missing key (no silent reset to null)', async () => {
    await expect(run({})).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects unknown fields', async () => {
    await expect(
      run({ manualPriceManagerApprovalPercent: 10, other: 1 }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  // move-sale / T4 (L23) — days after a till's cut a sale may still be
  // moved out of it: integer 0–3650 or null (no limit); omitted = unchanged.
  describe('saleMoveClosedTillCorrectionMaxDays (move-sale L23)', () => {
    it.each([0, 30, 3650, null])('accepts %p', async (value) => {
      await expect(
        run({
          manualPriceManagerApprovalPercent: null,
          saleMoveClosedTillCorrectionMaxDays: value,
        }),
      ).resolves.toEqual({
        manualPriceManagerApprovalPercent: null,
        saleMoveClosedTillCorrectionMaxDays: value,
      });
    });

    it.each([-1, 3651, 1.5, '30', true])('rejects %p', async (value) => {
      await expect(
        run({
          manualPriceManagerApprovalPercent: null,
          saleMoveClosedTillCorrectionMaxDays: value,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('customer-credit T3 (S1) — enum policies: omitted keeps, null is 400', () => {
    const policyFields = [
      'creditOverLimitPolicy',
      'creditOverduePolicy',
      'reservedStockPolicy',
      'stockDeductionMode',
    ] as const;

    it.each(policyFields)('rejects %s: null', async (field) => {
      await expect(
        run({ manualPriceManagerApprovalPercent: null, [field]: null }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('accepts the omitted policies and valid values', async () => {
      await expect(
        run({ manualPriceManagerApprovalPercent: null }),
      ).resolves.toEqual({ manualPriceManagerApprovalPercent: null });
      await expect(
        run({
          manualPriceManagerApprovalPercent: null,
          creditOverLimitPolicy: 'BLOCK',
          creditOverduePolicy: 'WARN',
          reservedStockPolicy: 'ALLOW_WITH_PIN',
          stockDeductionMode: 'AT_DELIVERY',
        }),
      ).resolves.toMatchObject({
        creditOverLimitPolicy: 'BLOCK',
        creditOverduePolicy: 'WARN',
        reservedStockPolicy: 'ALLOW_WITH_PIN',
        stockDeductionMode: 'AT_DELIVERY',
      });
    });
  });

  describe('customer-credit T2 (S8) reminder fields', () => {
    it('accepts the switch and up to 5 unique integer offsets in -30..90', async () => {
      await expect(
        run({
          manualPriceManagerApprovalPercent: null,
          creditRemindersEnabled: true,
          creditReminderOffsetsDays: [-30, -3, 0, 7, 90],
        }),
      ).resolves.toMatchObject({
        creditRemindersEnabled: true,
        creditReminderOffsetsDays: [-30, -3, 0, 7, 90],
      });
      await expect(
        run({
          manualPriceManagerApprovalPercent: null,
          creditReminderOffsetsDays: [],
        }),
      ).resolves.toMatchObject({ creditReminderOffsetsDays: [] });
    });

    it.each([
      [[-31]],
      [[91]],
      [[2.5]],
      [['3']],
      [[1, 1]],
      [[1, 2, 3, 4, 5, 6]],
      [null],
      ['-3,0,7'],
    ])('rejects offsets %p', async (value) => {
      await expect(
        run({
          manualPriceManagerApprovalPercent: null,
          creditReminderOffsetsDays: value,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each([null, 'true', 1])('rejects the switch %p', async (value) => {
      await expect(
        run({
          manualPriceManagerApprovalPercent: null,
          creditRemindersEnabled: value,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });
});
