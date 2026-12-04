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
});
