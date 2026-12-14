/**
 * linked-customers / T13a (S6, doc 76 §9.7) — the store credit ledger of ANOTHER
 * sucursal, written on the caller's transaction with raw SQL that names its
 * tenant explicitly (the tenant-scoped model client would rewrite tenantId
 * to the session's sucursal).
 */
import type { Prisma } from '@prisma/client';
import {
  applyStoreCreditMovementIn,
  lockStoreCreditRows,
  storeCreditInsufficientIn,
  type RawTxClient,
} from './store-credit-cross-tenant';

type Call = { kind: 'query' | 'exec'; sql: Prisma.Sql };

function fakeTx(balances: Record<string, number | null>) {
  const calls: Call[] = [];
  const tx = {
    $queryRaw: jest.fn((sql: Prisma.Sql) => {
      calls.push({ kind: 'query', sql });
      if (sql.sql.includes('FOR NO KEY UPDATE')) {
        const [customerId, tenantId] = sql.values as string[];
        const balance = balances[`${tenantId}:${customerId}`];
        return Promise.resolve(
          balance === null || balance === undefined ? [] : [{ balance }],
        );
      }
      if (sql.sql.includes('INSERT INTO "customer_store_credit_movements"')) {
        return Promise.resolve([
          {
            id: sql.values[0],
            seq: 7,
            customerId: sql.values[2],
            type: sql.values[3],
            amountCents: sql.values[4],
            balanceAfterCents: sql.values[5],
            saleId: sql.values[6],
            refundId: sql.values[7],
            reason: sql.values[8],
            byUserId: sql.values[9],
            createdAt: new Date('2026-12-12T00:00:00.000Z'),
          },
        ]);
      }
      return Promise.resolve([]);
    }),
    $executeRaw: jest.fn((sql: Prisma.Sql) => {
      calls.push({ kind: 'exec', sql });
      return Promise.resolve(1);
    }),
  };
  return { tx: tx as unknown as RawTxClient, calls };
}

describe('store credit of another sucursal (raw, explicit tenant)', () => {
  it('STORE_CREDIT_INSUFFICIENT names the sucursal: {tenantId, availableCents} at the root and under details', () => {
    const error = storeCreditInsufficientIn('t-centro', 1500);
    expect(error.code).toBe('STORE_CREDIT_INSUFFICIENT');
    expect(error.details).toEqual({
      tenantId: 't-centro',
      availableCents: 1500,
      details: { tenantId: 't-centro', availableCents: 1500 },
    });
  });

  it('debits the customer of the given tenant: lock, UPDATE and INSERT all carry that tenant', async () => {
    const { tx, calls } = fakeTx({ 't-centro:c-1': 5000 });
    const row = await applyStoreCreditMovementIn(tx, 't-centro', {
      customerId: 'c-1',
      type: 'SALE_DEBIT',
      amountCents: -2000,
      saleId: 'sale-norte',
      byUserId: 'u-1',
    });
    expect(row).toMatchObject({
      customerId: 'c-1',
      type: 'SALE_DEBIT',
      amountCents: -2000,
      balanceAfterCents: 3000,
      saleId: 'sale-norte',
      byUserId: 'u-1',
    });
    expect(calls.map((c) => c.kind)).toEqual(['query', 'exec', 'query']);
    const [lock, update, insert] = calls.map((c) => c.sql);
    expect(lock.sql).toContain('FOR NO KEY UPDATE');
    expect(lock.values).toEqual(['c-1', 't-centro']);
    expect(update.sql).toContain('UPDATE "customers"');
    expect(update.values).toEqual([3000, 'c-1', 't-centro']);
    expect(insert.sql).toContain('"StoreCreditMovementType"');
    expect(insert.values.slice(1, 6)).toEqual([
      't-centro',
      'c-1',
      'SALE_DEBIT',
      -2000,
      3000,
    ]);
  });

  it('a debit above the balance → 422 {tenantId, availableCents}; nothing written', async () => {
    const { tx, calls } = fakeTx({ 't-centro:c-1': 1500 });
    await expect(
      applyStoreCreditMovementIn(tx, 't-centro', {
        customerId: 'c-1',
        type: 'SALE_DEBIT',
        amountCents: -1501,
      }),
    ).rejects.toMatchObject({
      code: 'STORE_CREDIT_INSUFFICIENT',
      details: { tenantId: 't-centro', availableCents: 1500 },
    });
    expect(calls.map((c) => c.kind)).toEqual(['query']);
  });

  it('an unknown customer in that tenant → CUSTOMER_NOT_FOUND; a zero amount is refused', async () => {
    const { tx } = fakeTx({});
    await expect(
      applyStoreCreditMovementIn(tx, 't-centro', {
        customerId: 'gone',
        type: 'SALE_CANCEL_RESTORE',
        amountCents: 100,
      }),
    ).rejects.toMatchObject({ code: 'CUSTOMER_NOT_FOUND' });
    await expect(
      applyStoreCreditMovementIn(tx, 't-centro', {
        customerId: 'c-1',
        type: 'SALE_DEBIT',
        amountCents: 0,
      }),
    ).rejects.toThrow('non-zero integer');
  });

  it('locks several customers of several tenants ONE row at a time in (tenantId, customerId) order, once each', async () => {
    const { tx, calls } = fakeTx({
      't-b:c-2': 10,
      't-a:c-9': 20,
      't-a:c-1': null,
    });
    const balances = await lockStoreCreditRows(tx, [
      { tenantId: 't-b', customerId: 'c-2' },
      { tenantId: 't-a', customerId: 'c-9' },
      { tenantId: 't-a', customerId: 'c-1' },
      { tenantId: 't-b', customerId: 'c-2' },
    ]);
    expect(calls.map((c) => c.sql.values)).toEqual([
      ['c-1', 't-a'],
      ['c-9', 't-a'],
      ['c-2', 't-b'],
    ]);
    expect(balances.get('t-a:c-1')).toBeNull();
    expect(balances.get('t-a:c-9')).toBe(20);
    expect(balances.get('t-b:c-2')).toBe(10);
  });
});
