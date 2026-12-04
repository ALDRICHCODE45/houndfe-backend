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
import { UpdateItemQuantityDto } from './update-item-quantity.dto';
import { MAX_MANUAL_PRICE_CENTS } from './manager-approval.dto';
import { ConvertQuotationToSaleDto } from '../../quotations/dto/convert-quotation-to-sale.dto';
import { OverrideQuotationItemPriceDto } from '../../quotations/dto/override-quotation-item-price.dto';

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

describe('verify fixes (L8) — price cap + quantity/convert approval bodies', () => {
  const quantity = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: UpdateItemQuantityDto });
  const convert = (body: unknown) =>
    pipe.transform(body, {
      type: 'body',
      metatype: ConvertQuotationToSaleDto,
    });
  const quotationPrice = (body: unknown) =>
    pipe.transform(body, {
      type: 'body',
      metatype: OverrideQuotationItemPriceDto,
    });

  it('caps customPriceCents at MAX_MANUAL_PRICE_CENTS (100,000,000)', async () => {
    expect(MAX_MANUAL_PRICE_CENTS).toBe(100_000_000);
    await expect(
      override({ customPriceCents: MAX_MANUAL_PRICE_CENTS }),
    ).resolves.toMatchObject({ customPriceCents: MAX_MANUAL_PRICE_CENTS });
    await expect(
      override({ customPriceCents: MAX_MANUAL_PRICE_CENTS + 1 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      quotationPrice({ unitPriceCents: MAX_MANUAL_PRICE_CENTS + 1 }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('the quantity body keeps { quantity } valid and accepts reason + approval', async () => {
    await expect(quantity({ quantity: 3 })).resolves.toMatchObject({
      quantity: 3,
    });
    await expect(
      quantity({
        quantity: 3,
        reason: ' Mayoreo ',
        approval: { approverUserId: 'mgr', pin: '1234' },
      }),
    ).resolves.toMatchObject({
      reason: 'Mayoreo',
      approval: { approverUserId: 'mgr', pin: '1234' },
    });
    await expect(
      quantity({ quantity: 3, approval: { approverUserId: 'mgr', pin: '1' } }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('the convert-to-sale body is optional and accepts reason + approval', async () => {
    await expect(convert({})).resolves.toEqual({});
    await expect(
      convert({
        reason: 'Precio pactado',
        approval: { approverUserId: 'mgr', pin: '123456' },
      }),
    ).resolves.toMatchObject({ reason: 'Precio pactado' });
    await expect(convert({ reason: 'x' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
