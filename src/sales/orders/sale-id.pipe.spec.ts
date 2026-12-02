/**
 * pos-orders-shipping / T2 fix D6 — a non-UUID `:id` of the order routes is
 * `404 SALE_NOT_FOUND` (contract §10.5), not 400.
 */
import type { HttpException } from '@nestjs/common';
import { SaleIdPipe } from './sale-id.pipe';

describe('SaleIdPipe', () => {
  const pipe = new SaleIdPipe();

  it('passes a UUID through', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(pipe.transform(id)).toBe(id);
  });

  it.each(['not-a-uuid', '', '123', undefined])(
    '%p → 404 SALE_NOT_FOUND envelope',
    (value) => {
      let error: HttpException | undefined;
      try {
        pipe.transform(value);
      } catch (e) {
        error = e as HttpException;
      }
      expect(error?.getStatus()).toBe(404);
      expect(error?.getResponse()).toEqual({
        statusCode: 404,
        error: 'SALE_NOT_FOUND',
        code: 'SALE_NOT_FOUND',
        message: 'Sale not found',
      });
    },
  );
});
