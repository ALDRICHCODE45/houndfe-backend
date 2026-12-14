/**
 * linked-customers / T14 (S6, doc 76 §9.7) — the cancellation restore of a
 * sale paid with store credit of other sucursales, at the service seam
 * (PostgreSQL proof: shared-store-credit.integration.spec.ts):
 *
 *   - a source customer deleted since the use → that share is credited to
 *     the SALE's customer (SALE_CANCEL_RESTORE in the own ledger) and NO
 *     REVERSAL is written (the source sucursal's liability is gone, it keeps
 *     owing the selling sucursal); without a sale customer it stays in the
 *     refund (money), as before;
 *   - a lost lock race while locking the sources → the retryable 409
 *     CONCURRENT_UPDATE_CONFLICT, never a 500;
 *   - the previews (bot REFUND_DESTINATION_REQUIRED / 202 refundPreview)
 *     compute the store-credited part with the SAME plan as the restore.
 */
jest.mock('./refunds/refund-store-credit', () => {
  const actual = jest.requireActual<
    typeof import('./refunds/refund-store-credit')
  >('./refunds/refund-store-credit');
  return {
    ...actual,
    creditRefundToStoreCredit: jest.fn(() => Promise.resolve()),
    restoreRefundToSourceStoreCredit: jest.fn(() => Promise.resolve()),
  };
});

import { Prisma } from '@prisma/client';
import { SalesService } from './sales.service';
import type { ISaleRepository } from './domain/sale.repository';
import type { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { ConcurrentLockConflictError } from '../customers/domain/concurrent-lock-conflict.error';
import {
  creditRefundToStoreCredit,
  restoreRefundToSourceStoreCredit,
} from './refunds/refund-store-credit';

const TENANT = 't-norte';
const SALE_ID = 'sale-n';

type Part = {
  paymentId: string;
  amountCents: number;
  source: { tenantId: string; customerId: string } | null;
};

function harness(options: {
  /** customers (`tenant:id`) that still exist. */
  existing: string[];
  lockError?: Error;
  parts?: Array<{
    id: string;
    amountCents: number;
    sourceTenantId: string | null;
    sourceCustomerId: string | null;
  }>;
}) {
  const client = {
    saleRefund: {
      findFirstOrThrow: jest.fn(() => Promise.resolve({ id: 'r-1' })),
    },
    $queryRaw: jest.fn((sql: Prisma.Sql) => {
      const text = sql.strings.join('?');
      if (text.includes('FOR NO KEY UPDATE')) {
        if (options.lockError) return Promise.reject(options.lockError);
        const [customerId, tenantId] = sql.values as string[];
        return Promise.resolve(
          options.existing.includes(`${tenantId}:${customerId}`)
            ? [{ balance: 0 }]
            : [],
        );
      }
      if (text.includes('FROM "sale_payments"')) {
        return Promise.resolve(options.parts ?? []);
      }
      if (text.includes('FROM "customers"')) {
        // the existence read of the preview: (tenantId, id) pairs
        return Promise.resolve(
          options.existing.map((key) => {
            const [tenantId, id] = key.split(':');
            return { tenantId, id };
          }),
        );
      }
      return Promise.resolve([]);
    }),
  };
  const tenantPrisma = {
    getTenantId: jest.fn(() => TENANT),
    getClient: jest.fn(() => client as never),
  } as unknown as TenantPrismaService;
  const service = new SalesService(
    {} as unknown as ISaleRepository,
    {} as never,
    {} as never,
    {} as never,
    tenantPrisma,
  );
  type Restore = (
    sale: { id: string; customerId: string | null },
    input: {
      parts: Part[];
      grossCents: number;
      deductionsCents: number;
      destinationIsStoreCredit: boolean;
      now: Date;
      actor: null;
    },
  ) => Promise<void>;
  type Expected = (
    sale: { id: string; customerId: string | null },
    input: {
      grossCents: number;
      deductionsCents: number;
      destinationIsStoreCredit: boolean;
    },
  ) => Promise<number>;
  const internals = service as unknown as {
    restoreCrossStoreCredit: Restore;
    expectedCancellationStoreCreditedCents: Expected;
  };
  return {
    client,
    restore: ((sale, input) =>
      internals.restoreCrossStoreCredit(sale, input)) as Restore,
    expected: ((sale, input) =>
      internals.expectedCancellationStoreCreditedCents(
        sale,
        input,
      )) as Expected,
  };
}

const credit = creditRefundToStoreCredit as unknown as jest.Mock<
  Promise<void>,
  Parameters<typeof creditRefundToStoreCredit>
>;
const toSource = restoreRefundToSourceStoreCredit as unknown as jest.Mock<
  Promise<void>,
  Parameters<typeof restoreRefundToSourceStoreCredit>
>;

const centroPart: Part = {
  paymentId: 'p-c',
  amountCents: 2500,
  source: { tenantId: 't-centro', customerId: 'c-centro' },
};
const ownPart: Part = { paymentId: 'p-n', amountCents: 500, source: null };

const restoreInput = (parts: Part[], grossCents = 3000) => ({
  parts,
  grossCents,
  deductionsCents: 0,
  destinationIsStoreCredit: false,
  now: new Date('2026-12-12T10:00:00.000Z'),
  actor: null,
});

beforeEach(() => {
  credit.mockClear();
  toSource.mockClear();
});

describe('restoreCrossStoreCredit — source customer deleted (T14 fix 2)', () => {
  it('source exists → back to the source (REVERSAL path), own part to the sale customer', async () => {
    const h = harness({ existing: ['t-centro:c-centro', `${TENANT}:c-norte`] });
    await h.restore(
      { id: SALE_ID, customerId: 'c-norte' },
      restoreInput([ownPart, centroPart]),
    );
    expect(toSource).toHaveBeenCalledTimes(1);
    expect(toSource.mock.calls[0][2]).toMatchObject({
      source: centroPart.source,
      amountCents: 2500,
    });
    const restores = credit.mock.calls
      .map((c) => c[2])
      .filter((x) => x.type === 'SALE_CANCEL_RESTORE' && x.amountCents > 0);
    expect(restores.map((x) => x.amountCents)).toEqual([500]);
  });

  it('source deleted → its share is SALE_CANCEL_RESTORE for the sale customer, NO reversal', async () => {
    const h = harness({ existing: [`${TENANT}:c-norte`] });
    await h.restore(
      { id: SALE_ID, customerId: 'c-norte' },
      restoreInput([ownPart, centroPart]),
    );
    expect(toSource).not.toHaveBeenCalled();
    const restores = credit.mock.calls
      .map((c) => c[2])
      .filter((x) => x.type === 'SALE_CANCEL_RESTORE' && x.amountCents > 0);
    expect(restores).toEqual([
      expect.objectContaining({ customerId: 'c-norte', amountCents: 500 }),
      expect.objectContaining({
        customerId: 'c-norte',
        amountCents: 2500,
        saleId: SALE_ID,
        refundId: 'r-1',
        atCreation: true,
      }),
    ]);
  });

  it('source deleted and the sale has no customer → nothing credited for that share (stays in the refund, money)', async () => {
    const h = harness({ existing: [] });
    await h.restore(
      { id: SALE_ID, customerId: null },
      restoreInput([centroPart], 2500),
    );
    expect(toSource).not.toHaveBeenCalled();
    expect(credit).not.toHaveBeenCalled();
  });
});

describe('restoreCrossStoreCredit — lock race (T14 fix 3)', () => {
  it('a deadlock while locking a source → retryable 409 (ConcurrentLockConflictError), nothing written', async () => {
    const deadlock = new Prisma.PrismaClientKnownRequestError(
      'Raw query failed. Code: `40P01`. Message: `deadlock detected`',
      { code: 'P2010', clientVersion: 'x', meta: { code: '40P01' } },
    );
    const h = harness({ existing: [], lockError: deadlock });
    await expect(
      h.restore(
        { id: SALE_ID, customerId: 'c-norte' },
        restoreInput([centroPart], 2500),
      ),
    ).rejects.toBeInstanceOf(ConcurrentLockConflictError);
    expect(toSource).not.toHaveBeenCalled();
  });

  it('any other error passes through unchanged', async () => {
    const boom = new Error('boom');
    const h = harness({ existing: [], lockError: boom });
    await expect(
      h.restore(
        { id: SALE_ID, customerId: 'c-norte' },
        restoreInput([centroPart], 2500),
      ),
    ).rejects.toBe(boom);
  });
});

describe('expectedCancellationStoreCreditedCents — previews agree with the restore (T14 fix 4)', () => {
  const rows = [
    {
      id: 'p-n',
      amountCents: 500,
      sourceTenantId: null,
      sourceCustomerId: null,
    },
    {
      id: 'p-c',
      amountCents: 2500,
      sourceTenantId: 't-centro',
      sourceCustomerId: 'c-centro',
    },
  ];
  const input = {
    grossCents: 4000,
    deductionsCents: 0,
    destinationIsStoreCredit: false,
  };

  it('with the sale customer: every store credit part is store-credited (live or deleted source)', async () => {
    const live = harness({ existing: ['t-centro:c-centro'], parts: rows });
    expect(await live.expected({ id: SALE_ID, customerId: 'c-n' }, input)).toBe(
      3000,
    );
    const gone = harness({ existing: [], parts: rows });
    expect(await gone.expected({ id: SALE_ID, customerId: 'c-n' }, input)).toBe(
      3000,
    );
  });

  it('without a sale customer: only parts whose source customer still exists go back (the rest is money)', async () => {
    const live = harness({ existing: ['t-centro:c-centro'], parts: rows });
    expect(await live.expected({ id: SALE_ID, customerId: null }, input)).toBe(
      2500,
    );
    const gone = harness({ existing: [], parts: rows });
    expect(await gone.expected({ id: SALE_ID, customerId: null }, input)).toBe(
      0,
    );
  });

  it('only own parts: the pre-T14 totals (customer → restore; none → 0) and the STORE_CREDIT destination', async () => {
    const ownOnly = [rows[0]];
    const h = harness({ existing: [], parts: ownOnly });
    expect(await h.expected({ id: SALE_ID, customerId: 'c-n' }, input)).toBe(
      500,
    );
    expect(await h.expected({ id: SALE_ID, customerId: null }, input)).toBe(0);
    expect(
      await h.expected(
        { id: SALE_ID, customerId: 'c-n' },
        { ...input, destinationIsStoreCredit: true },
      ),
    ).toBe(4000);
    // no cross part → no existence read
    expect(
      h.client.$queryRaw.mock.calls.some((c) =>
        c[0].strings.join('?').includes('FROM "customers"'),
      ),
    ).toBe(false);
  });
});
