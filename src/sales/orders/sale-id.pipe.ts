/**
 * pos-orders-shipping / T2 fix D6 — `:id` of the «Pasar a pedido» routes:
 * anything that is not a UUID cannot be a sale, so it answers the same
 * `404 SALE_NOT_FOUND` envelope as a missing sale (contract §10.5 «any sale
 * route»), instead of `ParseUUIDPipe`'s 400.
 */
import { HttpStatus, Injectable, type PipeTransform } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { shippingHttpError } from '../../shipping/shipping-http-error';

@Injectable()
export class SaleIdPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    if (typeof value !== 'string' || !isUUID(value)) {
      throw shippingHttpError(
        HttpStatus.NOT_FOUND,
        'SALE_NOT_FOUND',
        'Sale not found',
      );
    }
    return value;
  }
}
