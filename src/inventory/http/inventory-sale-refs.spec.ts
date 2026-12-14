/**
 * PRODUCTOS-10 — kardex movements that come from a sale (`groupType SALE`,
 * `groupId` = saleId: SALE and SALE_CANCELLATION rows) expose `saleId` and
 * `saleFolio`. The folios are read in ONE tenant-scoped batch per page.
 */
import type { StockMovement } from '@prisma/client';
import { loadSaleFolios, loadSaleMoveRefs } from './inventory-sale-refs';
import { toMovementView } from './inventory-views';

const TENANT = 'tenant-1';

function row(overrides: Partial<StockMovement>): StockMovement {
  return {
    id: 'm-1',
    tenantId: TENANT,
    productId: 'p-1',
    variantId: null,
    lotId: null,
    productName: 'Audit Producto 1',
    variantLabel: null,
    lotNumber: null,
    bucketKind: 'PRODUCT_UNTRACKED',
    type: 'ADJUSTMENT',
    reason: 'DAMAGE',
    note: null,
    removalCause: null,
    delta: -1,
    balanceAfter: 9,
    productBalanceAfter: 9,
    groupType: 'ADJUSTMENT',
    groupId: 'adj-1',
    actorId: null,
    actorDisplayName: 'Ana',
    createdAt: new Date('2026-12-05T15:39:00.000Z'),
    ...overrides,
  } as StockMovement;
}

const saleRow = (id: string, saleId: string, type = 'SALE') =>
  row({
    id,
    type: type as StockMovement['type'],
    reason: null,
    groupType: 'SALE',
    groupId: saleId,
  });

describe('loadSaleFolios (PRODUCTOS-10)', () => {
  it('reads every distinct sale of the page in one tenant-scoped query', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { id: 's-1', folio: 'A-202612-000018' },
      { id: 's-2', folio: null },
    ]);
    const folios = await loadSaleFolios({ sale: { findMany } }, TENANT, [
      saleRow('m-1', 's-1'),
      saleRow('m-2', 's-1', 'SALE_CANCELLATION'),
      saleRow('m-3', 's-2'),
      row({ id: 'm-4' }),
    ]);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { tenantId: TENANT, id: { in: ['s-1', 's-2'] } },
      select: { id: true, folio: true },
    });
    expect(folios.get('s-1')).toBe('A-202612-000018');
    expect(folios.get('s-2')).toBeNull();
  });

  it('a page without sale movements does not query', async () => {
    const findMany = jest.fn();
    const folios = await loadSaleFolios({ sale: { findMany } }, TENANT, [
      row({}),
    ]);
    expect(findMany).not.toHaveBeenCalled();
    expect(folios.size).toBe(0);
  });
});

describe('toMovementView sale reference (PRODUCTOS-10)', () => {
  it('a sale movement carries saleId and saleFolio', () => {
    const folios = new Map([['s-1', 'A-202612-000018']]);
    expect(toMovementView(saleRow('m-1', 's-1'), folios)).toMatchObject({
      type: 'SALE',
      group: { type: 'SALE', id: 's-1' },
      saleId: 's-1',
      saleFolio: 'A-202612-000018',
    });
  });

  it('a sale whose row is gone (or has no folio) keeps saleId, folio null', () => {
    expect(toMovementView(saleRow('m-1', 's-9'), new Map())).toMatchObject({
      saleId: 's-9',
      saleFolio: null,
    });
  });

  it('non-sale movements answer null for both', () => {
    expect(toMovementView(row({}))).toMatchObject({
      saleId: null,
      saleFolio: null,
    });
  });
});

describe('toMovementView balance display texts (bulk-read-gaps)', () => {
  it('scale 1: the plain integers as text', () => {
    expect(toMovementView(row({}))).toMatchObject({
      balanceAfter: 9,
      balanceAfterDisplay: '9',
      productBalanceAfter: 9,
      productBalanceAfterDisplay: '9',
    });
  });

  it('scale 1000 (row snapshot): 3 decimals, also on a UNIT_CONVERSION row', () => {
    expect(
      toMovementView(
        row({
          delta: -400,
          balanceAfter: 4600,
          productBalanceAfter: 12400,
          quantityScale: 1000,
        } as Partial<StockMovement>),
      ),
    ).toMatchObject({
      quantityScale: 1000,
      balanceAfterDisplay: '4.600',
      productBalanceAfterDisplay: '12.400',
    });
  });
});

describe('loadSaleMoveRefs (move-sale T2, doc 79 §5)', () => {
  const move = {
    originTenantId: 'centro',
    originSaleId: 'sale-o',
    targetTenantId: 'norte',
    targetSaleId: 'sale-t',
    originTenant: { name: 'Centro' },
    targetTenant: { name: 'Norte' },
    originSale: { folio: 'A-202612-000010' },
    targetSale: { folio: 'A-202612-000045' },
  };
  const ref = {
    originTenantId: 'centro',
    originBranchName: 'Centro',
    originFolio: 'A-202612-000010',
    targetTenantId: 'norte',
    targetBranchName: 'Norte',
    targetFolio: 'A-202612-000045',
  };

  it('reads the moves of the page SALE_MOVE_* rows in one query (both sides)', async () => {
    const findMany = jest
      .fn<Promise<unknown[]>, [{ where: unknown }]>()
      .mockResolvedValue([move]);
    const refs = await loadSaleMoveRefs(
      { saleMove: { findMany } } as never,
      'norte',
      [
        saleRow('m-1', 'sale-t', 'SALE_MOVE_SALE'),
        saleRow('m-2', 'sale-x', 'SALE'),
      ],
    );
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where).toEqual({
      OR: [
        { originTenantId: 'norte', originSaleId: { in: ['sale-t'] } },
        { targetTenantId: 'norte', targetSaleId: { in: ['sale-t'] } },
      ],
    });
    // verify H2 — keyed by the kardex row (a sale may be the target of one
    // move and the origin of the next).
    expect(refs.get('m-1')).toEqual(ref);
    expect(refs.has('sale-t')).toBe(false);
    expect(refs.has('m-2')).toBe(false);
  });

  it('a re-moved sale (target of move 1, origin of move 2): each row gets its own move', async () => {
    const second = {
      originTenantId: 'norte',
      originSaleId: 'sale-t',
      targetTenantId: 'sur',
      targetSaleId: 'sale-s',
      originTenant: { name: 'Norte' },
      targetTenant: { name: 'Sur' },
      originSale: { folio: 'A-202612-000045' },
      targetSale: { folio: 'A-202612-000003' },
    };
    const findMany = jest.fn().mockResolvedValue([second, move]);
    const refs = await loadSaleMoveRefs(
      { saleMove: { findMany } } as never,
      'norte',
      [
        saleRow('m-return', 'sale-t', 'SALE_MOVE_RETURN'),
        saleRow('m-sale', 'sale-t', 'SALE_MOVE_SALE'),
      ],
    );
    expect(refs.get('m-sale')).toEqual(ref);
    expect(refs.get('m-return')).toEqual({
      originTenantId: 'norte',
      originBranchName: 'Norte',
      originFolio: 'A-202612-000045',
      targetTenantId: 'sur',
      targetBranchName: 'Sur',
      targetFolio: 'A-202612-000003',
    });
  });

  it('no move row on the page → no query', async () => {
    const findMany = jest.fn();
    expect(
      await loadSaleMoveRefs({ saleMove: { findMany } }, 'norte', [
        saleRow('m-2', 'sale-x', 'SALE'),
      ]),
    ).toEqual(new Map());
    expect(findMany).not.toHaveBeenCalled();
  });

  it('the view carries `move` only on the moved rows', () => {
    const refs = new Map([
      ['m-1', ref],
      ['m-2', ref],
    ]);
    expect(
      toMovementView(
        saleRow('m-1', 'sale-t', 'SALE_MOVE_SALE'),
        new Map(),
        refs,
      ).move,
    ).toEqual(ref);
    expect(
      toMovementView(saleRow('m-2', 'sale-t', 'SALE'), new Map(), refs),
    ).not.toHaveProperty('move');
  });
});
