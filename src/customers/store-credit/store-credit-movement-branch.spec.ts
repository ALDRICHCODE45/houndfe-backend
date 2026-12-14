/**
 * linked-customers / T13b (S6, doc 76 §9.7) — GET
 * /customers/:id/store-credit/movements: a SALE_DEBIT / SALE_CANCEL_RESTORE
 * written in THIS sucursal's ledger by another sucursal's sale (cross-branch
 * use / its cancellation) shows that sale's folio and the sucursal name
 * (`sale.branch`), joined through the inter-branch row
 * (`sourceMovementId`; T14: debtor = this sucursal, the source whose balance
 * was used; creditor = the sale's sucursal). Nothing else of the other
 * sucursal; own-sucursal rows keep `{ id, folio }` exactly.
 */
import type { StoreCreditMovementRow } from './store-credit-ledger';
import { toMovementViews } from './store-credit-ledger';

const AT = new Date('2026-12-12T10:00:00.000Z');

const movement = (
  over: Partial<StoreCreditMovementRow> & { id: string },
): StoreCreditMovementRow => ({
  seq: 1,
  customerId: 'c-centro',
  type: 'SALE_DEBIT',
  amountCents: -2000,
  balanceAfterCents: 3000,
  saleId: null,
  refundId: null,
  reason: null,
  byUserId: null,
  createdAt: AT,
  ...over,
});

function txWith(options: {
  ownSales: Array<{ id: string; folio: string | null }>;
  cross: Array<{
    movementId: string;
    tenantId: string;
    name: string;
    folio: string | null;
  }>;
}) {
  return {
    sale: { findMany: jest.fn(() => Promise.resolve(options.ownSales)) },
    user: { findMany: jest.fn(() => Promise.resolve([])) },
    $queryRaw: jest.fn(() => Promise.resolve(options.cross)),
  };
}

type Tx = Parameters<typeof toMovementViews>[0];

describe('toMovementViews — cross-branch sale', () => {
  it('USE debit / REVERSAL restore of Norte sale in Centro ledger → other folio + branch', async () => {
    const tx = txWith({
      ownSales: [{ id: 's-own', folio: 'A-1' }],
      cross: [
        {
          movementId: 'm-debit',
          tenantId: 't-norte',
          name: 'Norte',
          folio: 'N-7',
        },
        {
          movementId: 'm-restore',
          tenantId: 't-norte',
          name: 'Norte',
          folio: 'N-7',
        },
      ],
    });
    const views = await toMovementViews(tx as unknown as Tx, 't-centro', [
      movement({ id: 'm-debit', saleId: 's-norte' }),
      movement({
        id: 'm-restore',
        type: 'SALE_CANCEL_RESTORE',
        amountCents: 2000,
        saleId: 's-norte',
      }),
      movement({ id: 'm-own', saleId: 's-own' }),
    ]);
    expect(views.map((v) => v.sale)).toEqual([
      {
        id: 's-norte',
        folio: 'N-7',
        branch: { tenantId: 't-norte', name: 'Norte' },
      },
      {
        id: 's-norte',
        folio: 'N-7',
        branch: { tenantId: 't-norte', name: 'Norte' },
      },
      { id: 's-own', folio: 'A-1' },
    ]);
    // the join names this sucursal as the debtor (T14: the source owes the
    // sale's sucursal) and only the unknown sales
    const sql = (
      tx.$queryRaw.mock.calls[0] as unknown as [
        { strings: string[]; values: unknown[] },
      ]
    )[0];
    const text = sql.strings.join('?');
    expect(text).toMatch(/ib\."debtorTenantId" = \?/);
    expect(text).toMatch(/ib\."sourceMovementId" = ANY/);
    expect(text).toMatch(/s\."tenantId" = ib\."creditorTenantId"/);
    expect(text).not.toMatch(/creditorMovementId/);
    expect(sql.values).toEqual(
      expect.arrayContaining([
        't-centro',
        ['s-norte'],
        ['m-debit', 'm-restore'],
      ]),
    );
  });

  it('no foreign sale → no inter-branch read (own rows unchanged)', async () => {
    const tx = txWith({ ownSales: [{ id: 's-own', folio: 'A-1' }], cross: [] });
    const views = await toMovementViews(tx as unknown as Tx, 't-centro', [
      movement({ id: 'm-own', saleId: 's-own' }),
      movement({ id: 'm-adj', type: 'MANUAL_ADJUST', amountCents: 10 }),
    ]);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(views.map((v) => v.sale)).toEqual([
      { id: 's-own', folio: 'A-1' },
      null,
    ]);
  });

  it('a sale of another sucursal without inter-branch row stays { id, folio: null }', async () => {
    const tx = txWith({ ownSales: [], cross: [] });
    const views = await toMovementViews(tx as unknown as Tx, 't-centro', [
      movement({ id: 'm-x', saleId: 's-unknown' }),
    ]);
    expect(views[0].sale).toEqual({ id: 's-unknown', folio: null });
  });
});
