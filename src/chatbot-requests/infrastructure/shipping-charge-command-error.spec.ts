/**
 * shipping-support-policy / T5b — the quote engine's SHIPPING_CHARGE codes in
 * the chatbot-request envelope: same status and details as the shipping
 * routes; idempotency/version errors and non-domain errors are left alone.
 */
import { ShippingChargeError } from '../../human-decisions/domain/shipping-charge.repository';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { ShippingQuoteError } from '../../shipping/quotes/domain/shipping-quote.errors';
import { shippingChargeCommandError } from './shipping-charge-command-error';

describe('shippingChargeCommandError', () => {
  it.each([
    ['SHIPPING_CHARGE_OUT_OF_RANGE', { costCents: 30000 }, 422],
    ['EXPECTED_TOTAL_MISMATCH', { currentTotalCents: 99000 }, 422],
    ['SHIPPING_CHARGE_REVIEW_NOT_REQUIRED', undefined, 422],
    ['DELIVERY_ZONE_DENIED', undefined, 422],
    ['PRODUCT_NOT_FOUND', undefined, 404],
    ['CUSTOMER_PHONE_AMBIGUOUS', undefined, 409],
  ] as const)('%s keeps its status and details', (code, details, status) => {
    const mapped = shippingChargeCommandError(
      new ShippingQuoteError(code, 'msg', details),
    );
    expect(mapped).toMatchObject({ code, httpStatus: status });
    expect(mapped?.extra).toEqual(details);
  });

  it('a validation error stays a 400 VALIDATION_ERROR', () => {
    expect(
      shippingChargeCommandError(
        new InvalidArgumentError('bad', 'VALIDATION_ERROR'),
      ),
    ).toMatchObject({ code: 'VALIDATION_ERROR', httpStatus: 400 });
  });

  it('leaves ShippingChargeError and non-domain errors to the caller', () => {
    expect(
      shippingChargeCommandError(
        new ShippingChargeError('VERSION_CONFLICT', 'x'),
      ),
    ).toBeNull();
    expect(shippingChargeCommandError(new Error('boom'))).toBeNull();
  });
});
