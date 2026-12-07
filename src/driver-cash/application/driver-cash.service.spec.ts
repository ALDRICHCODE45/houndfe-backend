/**
 * audit-decisions-r2 / T7 (S9) — DriverCashService guards that need no
 * database (the PostgreSQL behavior lives in driver-cash.integration.spec).
 *
 * R3-003: a missing or oversized Idempotency-Key speaks the repo's cash
 * command language (`INVALID_IDEMPOTENCY_KEY`, 400 — the same code the
 * cash-register `IdempotencyKey` pipe returns at the HTTP edge), and nothing
 * opens a transaction.
 */
import { DriverCashService, planShortfall } from './driver-cash.service';
import { INVALID_IDEMPOTENCY_KEY_CODE } from '../../cash-register/presentation/pipes/parse-idempotency-key.pipe';

function makeService() {
  const tenantPrisma = {
    getTenantId: () => 'tenant-1',
    getClient: jest.fn(),
    runInTransaction: jest.fn(),
  };
  const service = new DriverCashService(
    tenantPrisma as never,
    {} as never,
  );
  return { service, tenantPrisma };
}

function responseOf(error: unknown): { code?: string; statusCode?: number } {
  return (error as { getResponse: () => { code?: string; statusCode?: number } })
    .getResponse();
}

describe('DriverCashService — Idempotency-Key guard (R3-003)', () => {
  it.each([
    ['missing', ''],
    ['blank', '   '],
    ['longer than 200', 'k'.repeat(201)],
  ])(
    'a %s key is 400 INVALID_IDEMPOTENCY_KEY on both writes and opens no transaction',
    async (_label, key) => {
      const { service, tenantPrisma } = makeService();

      const create = await service
        .createHandover('driver-1', { declaredCents: 100 }, key)
        .catch((error: unknown) => error);
      const receive = await service
        .receiveHandover(
          'cashier-1',
          'handover-1',
          { cashSessionId: 'session-1', receivedCents: 100 },
          key,
        )
        .catch((error: unknown) => error);

      for (const error of [create, receive]) {
        expect(responseOf(error)).toMatchObject({
          code: INVALID_IDEMPOTENCY_KEY_CODE,
          statusCode: 400,
        });
      }
      expect(tenantPrisma.runInTransaction).not.toHaveBeenCalled();
    },
  );
});

describe('planShortfall — owner L21 remainder allocation', () => {
  const entries = [
    { id: 'old', amountCents: 20_000 },
    { id: 'mid', amountCents: 15_000 },
    { id: 'new', amountCents: 5_000 },
  ];
  const plan = (received: number) =>
    planShortfall(entries, received).map((r) => [r.entry.id, r.amountCents]);

  it('covers the oldest entries first; the boundary entry leaves its part', () => {
    expect(plan(30_000)).toEqual([
      ['mid', 5_000],
      ['new', 5_000],
    ]);
  });

  it('an exact or larger receipt leaves nothing', () => {
    expect(plan(40_000)).toEqual([]);
    expect(plan(45_000)).toEqual([]);
  });

  it('a zero receipt leaves every entry whole (Σ = expected)', () => {
    expect(plan(0)).toEqual([
      ['old', 20_000],
      ['mid', 15_000],
      ['new', 5_000],
    ]);
  });
});
