/**
 * audit-decisions-r2 / T7 (S9) — DRIVER_HANDOVER movement policy.
 *
 * Cash a driver collected at the door enters the receiving cashier's OPEN
 * session as positive physical CASH, sourced from the driver handover id, and
 * counts toward the expected cash like any other cash delta.
 */
import {
  POOLED_CASH_CHANNEL,
  assertValidCashMovement,
  expectedCashCents,
  planDriverHandoverMovement,
  type CashMovement,
} from './index';

const valid: CashMovement = {
  sessionId: 'session-1',
  deltaCents: 12_000,
  method: 'CASH',
  channelKey: POOLED_CASH_CHANNEL.channelKey,
  channelLabel: POOLED_CASH_CHANNEL.channelLabel,
  kind: 'DRIVER_HANDOVER',
  sourceType: 'DRIVER_HANDOVER',
  sourceId: 'handover-1',
};

describe('DRIVER_HANDOVER cash movement (S9)', () => {
  it('accepts positive pooled CASH sourced from the handover', () => {
    expect(() => assertValidCashMovement(valid)).not.toThrow();
  });

  it('rejects a negative delta, a non-cash method and a foreign source', () => {
    expect(() =>
      assertValidCashMovement({ ...valid, deltaCents: -1 }),
    ).toThrow();
    expect(() =>
      assertValidCashMovement({ ...valid, method: 'TRANSFER' }),
    ).toThrow();
    expect(() =>
      assertValidCashMovement({ ...valid, sourceType: 'MANUAL' }),
    ).toThrow();
  });

  it('adds to the expected cash of the session', () => {
    expect(expectedCashCents({ openingCents: 50_000, movements: [valid] })).toBe(
      62_000,
    );
  });

  it('plans one movement per handover, none for a zero receipt', () => {
    expect(
      planDriverHandoverMovement({
        sessionId: 'session-1',
        handoverId: 'handover-1',
        receivedCents: 12_000,
        cashChannel: POOLED_CASH_CHANNEL,
      }),
    ).toEqual(valid);
    expect(
      planDriverHandoverMovement({
        sessionId: 'session-1',
        handoverId: 'handover-1',
        receivedCents: 0,
        cashChannel: POOLED_CASH_CHANNEL,
      }),
    ).toBeNull();
  });
});
