/**
 * move-sale / T1 (doc 79 §6) — the cash domain accepts the two new kinds the
 * way the migration CHECKs do: SALE_MOVED_OUT negative / SALE_MOVED_IN
 * positive, any non-CREDIT method (not cash-only like CASH_IN / CASH_OUT),
 * source SALE_MOVE, never zero. Existing kinds unchanged.
 */
import {
  CASH_MOVEMENT_SIGNS,
  CASH_MOVEMENT_SOURCES,
  assertValidCashMovement,
} from '../../cash-register/domain/cash-movement.policy';
import { CASH_METHODS } from '../../cash-register/domain/cash-register.types';
import type { CashMovement } from '../../cash-register/domain/cash-register.types';
import { isWritableTillFor } from './move-blockers';

const movement = (over: Partial<CashMovement>): CashMovement => ({
  sessionId: 's1',
  deltaCents: -100,
  method: 'CASH',
  channelKey: 'CASH',
  channelLabel: 'Efectivo',
  kind: 'SALE_MOVED_OUT',
  sourceType: 'SALE_MOVE',
  sourceId: 'payment-1',
  ...over,
});

describe('cash kinds of a moved sale', () => {
  it('signs and sources', () => {
    expect(CASH_MOVEMENT_SIGNS.SALE_MOVED_OUT).toBe('NEGATIVE');
    expect(CASH_MOVEMENT_SIGNS.SALE_MOVED_IN).toBe('POSITIVE');
    expect(CASH_MOVEMENT_SOURCES.SALE_MOVED_OUT).toBe('SALE_MOVE');
    expect(CASH_MOVEMENT_SOURCES.SALE_MOVED_IN).toBe('SALE_MOVE');
    // existing kinds untouched
    expect(CASH_MOVEMENT_SIGNS.CASH_OUT).toBe('NEGATIVE');
    expect(CASH_MOVEMENT_SOURCES.DRIVER_HANDOVER).toBe('DRIVER_HANDOVER');
  });

  it.each(CASH_METHODS.map((m) => [m]))(
    '%s is accepted both ways (no reason needed)',
    (method) => {
      expect(() => assertValidCashMovement(movement({ method }))).not.toThrow();
      expect(() =>
        assertValidCashMovement(
          movement({ method, kind: 'SALE_MOVED_IN', deltaCents: 100 }),
        ),
      ).not.toThrow();
    },
  );

  it.each([
    [{ deltaCents: 0 }],
    [{ deltaCents: 100 }],
    [{ kind: 'SALE_MOVED_IN' as const, deltaCents: -100 }],
    [{ sourceType: 'PAYMENT' as const }],
    [
      {
        kind: 'SALE_MOVED_IN' as const,
        deltaCents: 100,
        sourceType: 'MANUAL' as const,
      },
    ],
  ])('rejects %j', (over) => {
    expect(() => assertValidCashMovement(movement(over))).toThrow();
  });
});

describe('isWritableTillFor (the cash ledger owner rule)', () => {
  const till = { status: 'OPEN', frozenAt: null, cashierUserId: 'ana' };
  it('OPEN, not frozen, owned by the actor', () => {
    expect(isWritableTillFor(till, 'ana')).toBe(true);
  });
  it.each([
    [{ ...till, cashierUserId: 'luis' }],
    [{ ...till, frozenAt: new Date() }],
    [{ ...till, status: 'COUNTING' }],
    [{ ...till, status: 'CLOSED' }],
  ])('not %j', (session) => {
    expect(isWritableTillFor(session, 'ana')).toBe(false);
  });
});
