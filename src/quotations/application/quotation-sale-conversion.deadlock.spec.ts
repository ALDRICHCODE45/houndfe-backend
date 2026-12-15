/**
 * move-user-customer / T8 (T7 leftover; doc 80 §4.3) — the quotation →
 * sale conversion holds the quotation root first and then the customer row
 * (FOR KEY SHARE, CUSTOMER_MOVED re-check), while a customer move takes the
 * customer row and then its quotations: the two can deadlock. The victim's
 * transaction rolled back (no sale, slot released), so it answers the
 * retryable 409 CONCURRENT_UPDATE_CONFLICT, never a 500.
 */
import { Prisma } from '@prisma/client';
import { ConcurrentLockConflictError } from '../../customers/domain/concurrent-lock-conflict.error';
import { QuotationSaleConversionService } from './quotation-sale-conversion.service';

const deadlock = () =>
  new Prisma.PrismaClientKnownRequestError(
    'Raw query failed. Code: `40P01`. Message: `deadlock detected`',
    { code: 'P2010', clientVersion: 'test', meta: { code: '40P01' } },
  );

function serviceFailingWith(error: unknown) {
  const tenantPrisma = {
    runInTransaction: jest.fn().mockRejectedValue(error),
  };
  return new QuotationSaleConversionService(
    tenantPrisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
}

describe('QuotationSaleConversionService.convertToSale — deadlock (doc 80 §4.3)', () => {
  it('a deadlock (P2010 / 40P01) → 409 CONCURRENT_UPDATE_CONFLICT (retryable)', async () => {
    const service = serviceFailingWith(deadlock());
    const failure = service.convertToSale('q-1', 'u-1', 'key-1');
    await expect(failure).rejects.toBeInstanceOf(ConcurrentLockConflictError);
    await expect(failure).rejects.toMatchObject({
      code: 'CONCURRENT_UPDATE_CONFLICT',
    });
  });

  it('a P2034 write conflict → the same 409', async () => {
    const service = serviceFailingWith(
      new Prisma.PrismaClientKnownRequestError('write conflict', {
        code: 'P2034',
        clientVersion: 'test',
      }),
    );
    await expect(
      service.convertToSale('q-1', 'u-1', 'key-1'),
    ).rejects.toBeInstanceOf(ConcurrentLockConflictError);
  });

  it('any other failure passes through unchanged', async () => {
    const other = new Error('boom');
    const service = serviceFailingWith(other);
    await expect(service.convertToSale('q-1', 'u-1', 'key-1')).rejects.toBe(
      other,
    );
  });
});
