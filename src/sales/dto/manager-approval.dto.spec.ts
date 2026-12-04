/**
 * pos-manager-approval / T1 (S2 + L4) — request bodies of the manual price
 * routes: optional top-level `reason` (trimmed, 3–200) and optional
 * `approval: { approverUserId, pin }`. Existing bodies (no reason, no
 * approval) stay valid.
 */
import { BadRequestException } from '@nestjs/common';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { OverrideItemPriceDto } from './override-item-price.dto';
import { ApplyItemDiscountDto } from './apply-item-discount.dto';

// The real global pipe (src/main.ts).
const pipe = createAppValidationPipe();
const override = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: OverrideItemPriceDto });
const discount = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: ApplyItemDiscountDto });

describe('manual price bodies — reason + approval (S2/L4)', () => {
  it('keeps the existing bodies valid', async () => {
    await expect(override({ customPriceCents: 500 })).resolves.toMatchObject({
      customPriceCents: 500,
    });
    await expect(
      discount({ type: 'percentage', percent: 10 }),
    ).resolves.toMatchObject({ type: 'percentage', percent: 10 });
  });

  it('accepts and trims the top-level reason', async () => {
    await expect(
      override({ customPriceCents: 500, reason: '  Cliente frecuente  ' }),
    ).resolves.toMatchObject({ reason: 'Cliente frecuente' });
    await expect(
      discount({ type: 'amount', amountCents: 100, reason: ' Merma ' }),
    ).resolves.toMatchObject({ reason: 'Merma' });
  });

  it.each(['ab', '   ab   ', 'x'.repeat(201), 12])(
    'rejects the reason %p',
    async (reason) => {
      await expect(
        override({ customPriceCents: 500, reason }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        discount({ type: 'percentage', percent: 5, reason }),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  it('accepts the approval object', async () => {
    const body = {
      customPriceCents: 500,
      reason: 'Merma',
      approval: { approverUserId: 'mgr-1', pin: '123456' },
    };
    await expect(override(body)).resolves.toMatchObject(body);
    await expect(
      discount({
        type: 'percentage',
        percent: 50,
        reason: body.reason,
        approval: body.approval,
      }),
    ).resolves.toMatchObject({ approval: body.approval });
  });

  it.each([
    { approverUserId: 'mgr', pin: '123' },
    { approverUserId: 'mgr', pin: '1234567' },
    { approverUserId: 'mgr', pin: 1234 },
    { approverUserId: '', pin: '1234' },
    { pin: '1234' },
    { approverUserId: 'mgr', pin: '1234', reason: 'inside is gone (L4)' },
    'mgr:1234',
  ])('rejects the approval %p', async (approval) => {
    await expect(
      override({ customPriceCents: 500, approval }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('never echoes the PIN in validation messages', async () => {
    const error = (await override({
      customPriceCents: 500,
      approval: { approverUserId: 'mgr', pin: '98765432' },
    }).catch((e: unknown) => e)) as BadRequestException;
    expect(JSON.stringify(error.getResponse())).not.toContain('98765432');
  });
});
