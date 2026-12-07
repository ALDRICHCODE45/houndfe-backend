/**
 * audit-decisions-r2 / T7 (S9, owner L4) — the informative tenant-wide
 * driver-cash total can NEVER fail the caller (advisory R4-001 / R3-003).
 *
 * Any failure reads as `null` ("unknown"). Inside a transaction the aggregate
 * runs under a SAVEPOINT that is rolled back on error, because on PostgreSQL a
 * failed statement aborts the whole transaction and a plain try/catch cannot
 * save the CLOSE. Real PostgreSQL proof: driver-cash.integration.spec.ts.
 */
import type { TenantClient } from './cash-adapter-client';
import { pendingDriverCashCents } from './cash-adapter-driver-cash';

function sqlText(arg: unknown): string {
  const strings = (arg as { strings?: readonly string[] }).strings;
  if (Array.isArray(strings)) return strings.join('?');
  if (Array.isArray(arg)) return (arg as string[]).join('?');
  return String(arg);
}

function fakeTx(options: {
  sum?: number | null;
  aggregateError?: Error;
  savepointError?: Error;
}) {
  const statements: string[] = [];
  const aggregate = jest.fn(() => {
    statements.push('AGGREGATE');
    return options.aggregateError
      ? Promise.reject(options.aggregateError)
      : Promise.resolve({ _sum: { amountCents: options.sum ?? null } });
  });
  const tx = {
    driverCashCustody: { aggregate },
    $executeRaw: jest.fn((arg: unknown) => {
      const text = sqlText(arg);
      statements.push(text);
      if (options.savepointError && text.startsWith('SAVEPOINT')) {
        return Promise.reject(options.savepointError);
      }
      return Promise.resolve(0);
    }),
  };
  // SAFETY: only the two members the helper touches are faked.
  return { tx: tx as unknown as TenantClient, statements, aggregate };
}

describe('pendingDriverCashCents (S9 / L4 informative total)', () => {
  it('inside a transaction: SAVEPOINT → tenant aggregate → RELEASE, returns the sum', async () => {
    const { tx, statements, aggregate } = fakeTx({ sum: 12_000 });

    await expect(
      pendingDriverCashCents(tx, 't-1', { inTransaction: true }),
    ).resolves.toBe(12_000);

    expect(aggregate).toHaveBeenCalledWith({
      where: { tenantId: 't-1', status: 'IN_HANDS' },
      _sum: { amountCents: true },
    });
    expect(statements).toEqual([
      'SAVEPOINT pending_driver_cash',
      'AGGREGATE',
      'RELEASE SAVEPOINT pending_driver_cash',
    ]);
  });

  it('inside a transaction: a failing aggregate rolls back to the savepoint and reads as null (never throws)', async () => {
    const { tx, statements } = fakeTx({
      aggregateError: new Error(
        'relation "driver_cash_custody" does not exist',
      ),
    });

    await expect(
      pendingDriverCashCents(tx, 't-1', { inTransaction: true }),
    ).resolves.toBeNull();

    expect(statements).toEqual([
      'SAVEPOINT pending_driver_cash',
      'AGGREGATE',
      'ROLLBACK TO SAVEPOINT pending_driver_cash',
    ]);
  });

  it('inside a transaction: a failing SAVEPOINT reads as null without running the aggregate', async () => {
    const { tx, aggregate } = fakeTx({
      savepointError: new Error('savepoint failed'),
    });

    await expect(
      pendingDriverCashCents(tx, 't-1', { inTransaction: true }),
    ).resolves.toBeNull();
    expect(aggregate).not.toHaveBeenCalled();
  });

  it('outside a transaction: no savepoint; a failure reads as null', async () => {
    const ok = fakeTx({ sum: null });
    await expect(
      pendingDriverCashCents(ok.tx, 't-1', { inTransaction: false }),
    ).resolves.toBe(0);
    expect(ok.statements).toEqual(['AGGREGATE']);

    const failing = fakeTx({ aggregateError: new Error('boom') });
    await expect(
      pendingDriverCashCents(failing.tx, 't-1', { inTransaction: false }),
    ).resolves.toBeNull();
    expect(failing.statements).toEqual(['AGGREGATE']);
  });
});
