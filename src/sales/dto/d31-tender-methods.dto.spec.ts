import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ChargeSaleDto } from './charge-sale.dto';
import { AddSalePaymentDto } from './add-sale-payment.dto';
import { CustomerCollectionTenderDto } from './customer-collection.dto';
import { SettleRefundDto } from './settle-refund.dto';

/**
 * audit-fixes D31 / D11 — «Vales» (`voucher`) and «Otro» (`other`) are real
 * non-cash tenders: every tender whitelist accepts them, exactly like card
 * and transfer. Unknown methods stay rejected.
 */
const errorsOf = async <T extends object>(
  cls: new () => T,
  payload: Record<string, unknown>,
) => validate(plainToInstance(cls, payload));

describe('D31 — voucher / other tender whitelists', () => {
  it.each(['voucher', 'other'])(
    'ChargeSaleDto accepts %s on the legacy and the payments[] shapes',
    async (method) => {
      expect(
        await errorsOf(ChargeSaleDto, { method, amountCents: 1000 }),
      ).toHaveLength(0);
      expect(
        await errorsOf(ChargeSaleDto, {
          payments: [
            { method, amountCents: 1000 },
            { method: 'cash', amountCents: 500 },
          ],
        }),
      ).toHaveLength(0);
    },
  );

  it.each(['voucher', 'other'])(
    'AddSalePaymentDto (debt payment) accepts %s on both shapes',
    async (method) => {
      expect(
        await errorsOf(AddSalePaymentDto, { method, amountCents: 1000 }),
      ).toHaveLength(0);
      expect(
        await errorsOf(AddSalePaymentDto, {
          payments: [{ method, amountCents: 1000 }],
        }),
      ).toHaveLength(0);
    },
  );

  it.each(['voucher', 'other'])(
    'CustomerCollectionTenderDto (Cobrar deuda) accepts %s',
    async (method) => {
      expect(
        await errorsOf(CustomerCollectionTenderDto, {
          method,
          amountCents: 1000,
        }),
      ).toHaveLength(0);
    },
  );

  it.each(['voucher', 'other'])(
    'SettleRefundDto accepts %s',
    async (method) => {
      expect(
        await errorsOf(SettleRefundDto, {
          method,
          amountCents: 1000,
          settledAt: '2026-12-05T10:00:00Z',
        }),
      ).toHaveLength(0);
    },
  );

  it('still rejects an unknown method everywhere', async () => {
    expect(
      (await errorsOf(ChargeSaleDto, { method: 'vales', amountCents: 1 }))
        .length,
    ).toBeGreaterThan(0);
    expect(
      (await errorsOf(AddSalePaymentDto, { method: 'otro', amountCents: 1 }))
        .length,
    ).toBeGreaterThan(0);
    expect(
      (
        await errorsOf(CustomerCollectionTenderDto, {
          method: 'credit',
          amountCents: 1,
        })
      ).length,
    ).toBeGreaterThan(0);
  });
});
