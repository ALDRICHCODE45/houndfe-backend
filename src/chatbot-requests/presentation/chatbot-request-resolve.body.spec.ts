/**
 * shipping-support-policy / T5b — the SHIPPING_CHARGE actions of
 * `POST /chatbot-requests/:id/resolve` go through the exact T5 parser
 * (`POST /shipping-charge-decisions/:id/resolve`): exactly one amount on
 * APPROVE, integer ≥ 0, no `resolutionRequestId` (the Idempotency-Key is it).
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { parseResolveBody } from './chatbot-request-resolve.body';

const KEY = '5f0b2c1e-6a43-4f7e-9c1d-2b3a4c5d6e7f';

describe('parseResolveBody — SHIPPING_CHARGE', () => {
  it.each([[{ customerChargeCents: 9000 }], [{ supportCents: 0 }]])(
    'APPROVE_SHIPPING_CHARGE with %j',
    (amount) => {
      expect(
        parseResolveBody(
          { expectedVersion: 2, action: 'APPROVE_SHIPPING_CHARGE', ...amount },
          KEY,
        ),
      ).toEqual({
        expectedVersion: 2,
        action: { type: 'APPROVE_SHIPPING_CHARGE', approval: amount },
      });
    },
  );

  it('REJECT_SHIPPING_CHARGE', () => {
    expect(
      parseResolveBody(
        { expectedVersion: 1, action: 'REJECT_SHIPPING_CHARGE' },
        KEY,
      ),
    ).toEqual({
      expectedVersion: 1,
      action: { type: 'REJECT_SHIPPING_CHARGE' },
    });
  });

  it.each([
    ['no amount', { action: 'APPROVE_SHIPPING_CHARGE' }],
    [
      'both amounts',
      {
        action: 'APPROVE_SHIPPING_CHARGE',
        customerChargeCents: 1,
        supportCents: 1,
      },
    ],
    [
      'a negative amount',
      { action: 'APPROVE_SHIPPING_CHARGE', customerChargeCents: -1 },
    ],
    [
      'a fractional amount',
      { action: 'APPROVE_SHIPPING_CHARGE', supportCents: 1.5 },
    ],
    [
      'an amount on a rejection',
      { action: 'REJECT_SHIPPING_CHARGE', customerChargeCents: 1 },
    ],
    [
      'a resolutionRequestId (derived from the key)',
      {
        action: 'REJECT_SHIPPING_CHARGE',
        resolutionRequestId: KEY,
      },
    ],
    ['an unknown key', { action: 'REJECT_SHIPPING_CHARGE', note: 'x' }],
  ])('rejects %s (400)', (_name, body) => {
    expect(() =>
      parseResolveBody({ expectedVersion: 1, ...body }, KEY),
    ).toThrow(InvalidArgumentError);
  });
});
