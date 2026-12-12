/**
 * linked-customers / T14 (S6, doc 76 §9.8) — direction of the inter-branch
 * account written by a cross-branch use and its cancellation. A sucursal's
 * store credit balance is that sucursal's debt to the customer: when Norte
 * (the sale) spends the customer's Centro balance, Centro's liability drops
 * and Norte delivered unpaid goods → CENTRO OWES NORTE. So USE / REVERSAL
 * rows carry debtor = the SOURCE sucursal, creditor = the SALE's sucursal,
 * and the source's customer / ledger movement in sourceCustomerId /
 * sourceMovementId.
 */
import type { Prisma } from '@prisma/client';
import {
  reverseCrossStoreCredit,
  useCrossStoreCredit,
} from './cross-store-credit';

const NORTE = 't-norte';
const CENTRO = 't-centro';

function fakeTx() {
  const executed: Prisma.Sql[] = [];
  const tx = {
    $queryRaw: jest.fn((sql: Prisma.Sql) => {
      const text = sql.strings.join('?');
      if (text.includes('FOR NO KEY UPDATE')) {
        return Promise.resolve([{ balance: 5000 }]);
      }
      if (text.includes('INSERT INTO "customer_store_credit_movements"')) {
        return Promise.resolve([
          {
            id: 'mv-centro',
            tenantId: CENTRO,
            customerId: 'c-centro',
            seq: 1,
            type: 'SALE_DEBIT',
            amountCents: -2000,
            balanceAfterCents: 3000,
            saleId: 'sale-n',
            refundId: null,
            byUserId: 'u-1',
            note: null,
            createdAt: new Date(),
          },
        ]);
      }
      return Promise.resolve([]);
    }),
    $executeRaw: jest.fn((sql: Prisma.Sql) => {
      executed.push(sql);
      return Promise.resolve(1);
    }),
  };
  const insertOf = () => {
    const sql = executed.find((s) =>
      s.strings
        .join('?')
        .includes('INSERT INTO "inter_branch_store_credit_movements"'),
    );
    if (!sql) throw new Error('no inter-branch insert');
    return sql;
  };
  return { tx, insertOf };
}

/** Column → bound value of the inter-branch INSERT. */
function columnsOf(sql: Prisma.Sql): Record<string, unknown> {
  const text = sql.strings.join('?');
  const cols = /\(([^)]*)\)\s*VALUES/
    .exec(text)![1]
    .split(',')
    .map((c) => c.trim().replace(/"/g, ''));
  const values = sql.values.slice();
  // `id`, then kind (bound) — every column is bound in order.
  return Object.fromEntries(cols.map((c, i) => [c, values[i]]));
}

describe('cross-branch store credit — inter-branch direction (T14)', () => {
  it('USE: debtor = the source sucursal (its balance was spent), creditor = the sale’s sucursal; source columns named source*', async () => {
    const { tx, insertOf } = fakeTx();
    await useCrossStoreCredit(tx as never, {
      saleTenantId: NORTE,
      source: { tenantId: CENTRO, customerId: 'c-centro' },
      amountCents: 2000,
      saleId: 'sale-n',
      salePaymentId: 'pay-n',
      byUserId: 'u-1',
    });
    const text = insertOf().strings.join('?');
    expect(text).toContain('"sourceCustomerId"');
    expect(text).toContain('"sourceMovementId"');
    expect(text).not.toMatch(/creditorCustomerId|creditorMovementId/);
    expect(columnsOf(insertOf())).toMatchObject({
      kind: 'USE',
      debtorTenantId: CENTRO,
      creditorTenantId: NORTE,
      amountCents: 2000,
      saleId: 'sale-n',
      salePaymentId: 'pay-n',
      sourceCustomerId: 'c-centro',
      sourceMovementId: 'mv-centro',
      createdById: 'u-1',
    });
  });

  it('REVERSAL: same orientation as its USE (debtor = source, creditor = sale)', async () => {
    const { tx, insertOf } = fakeTx();
    await reverseCrossStoreCredit(tx as never, {
      saleTenantId: NORTE,
      source: { tenantId: CENTRO, customerId: 'c-centro' },
      amountCents: 1500,
      saleId: 'sale-n',
      salePaymentId: 'pay-n',
      refundId: 'r-1',
      byUserId: null,
    });
    expect(columnsOf(insertOf())).toMatchObject({
      kind: 'REVERSAL',
      debtorTenantId: CENTRO,
      creditorTenantId: NORTE,
      amountCents: 1500,
      sourceCustomerId: 'c-centro',
      sourceMovementId: 'mv-centro',
    });
  });

  it('REVERSAL called with the legacy `debtorTenantId` name (the SALE’s sucursal) keeps the same orientation', async () => {
    const { tx, insertOf } = fakeTx();
    await reverseCrossStoreCredit(tx as never, {
      debtorTenantId: NORTE,
      source: { tenantId: CENTRO, customerId: 'c-centro' },
      amountCents: 1500,
      saleId: 'sale-n',
      salePaymentId: 'pay-n',
      refundId: 'r-1',
      byUserId: null,
    });
    expect(columnsOf(insertOf())).toMatchObject({
      debtorTenantId: CENTRO,
      creditorTenantId: NORTE,
    });
  });
});
