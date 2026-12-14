/**
 * move-sale / L14 (doc 79 §3.1) — the pure rules of
 * GET /sales/:id/move/target-products: the query (q, limit, cursor) and the
 * page / cursor of the (name, variantName, id) order.
 */
import { MoveRuleError } from './move-command';
import {
  TARGET_SEARCH_DEFAULT_LIMIT,
  TARGET_SEARCH_MAX_LIMIT,
  decodeTargetCursor,
  encodeTargetCursor,
  pageOfTargetProducts,
  parseTargetSearch,
  type TargetProductItem,
} from './move-target-search';

const invalid = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(MoveRuleError);
    expect(error).toMatchObject({ status: 400, code: 'INVALID_ARGUMENT' });
    return;
  }
  throw new Error('expected 400 INVALID_ARGUMENT');
};

const item = (over: Partial<TargetProductItem>): TargetProductItem => ({
  productId: 'p',
  name: 'Croquetas',
  variantId: null,
  variantName: null,
  sku: null,
  barcode: null,
  linked: false,
  stock: null,
  ...over,
});

describe('parseTargetSearch', () => {
  it('trims q; default limit 20; no cursor', () => {
    expect(parseTargetSearch({ q: '  croq ' })).toEqual({
      q: 'croq',
      folded: 'croq',
      limit: TARGET_SEARCH_DEFAULT_LIMIT,
      after: null,
    });
  });

  it('folds accents and case for the match (the global search fold)', () => {
    expect(parseTargetSearch({ q: 'CHAMPÚ' }).folded).toBe('champu');
  });

  it('q missing, blank or longer than 100 → 400 INVALID_ARGUMENT', () => {
    invalid(() => parseTargetSearch({}));
    invalid(() => parseTargetSearch({ q: '   ' }));
    invalid(() => parseTargetSearch({ q: ['a', 'b'] }));
    invalid(() => parseTargetSearch({ q: 'x'.repeat(101) }));
    expect(parseTargetSearch({ q: 'x' }).q).toBe('x');
  });

  it('limit: an integer 1–50, else 400', () => {
    expect(parseTargetSearch({ q: 'a', limit: '1' }).limit).toBe(1);
    expect(parseTargetSearch({ q: 'a', limit: '50' }).limit).toBe(
      TARGET_SEARCH_MAX_LIMIT,
    );
    for (const limit of ['0', '51', '-1', '2.5', 'abc', ''])
      invalid(() => parseTargetSearch({ q: 'a', limit }));
  });

  it('cursor: round-trips; a forged or malformed one → 400', () => {
    const cursor = encodeTargetCursor(
      item({
        productId: 'p1',
        name: 'Collar',
        variantId: 'v1',
        variantName: 'M',
      }),
    );
    expect(parseTargetSearch({ q: 'a', cursor }).after).toEqual({
      name: 'Collar',
      variantName: 'M',
      rowId: 'v1',
    });
    for (const bad of ['%%%', 'bm90LWpzb24', encodeURIComponent('{"x":1}')])
      invalid(() => parseTargetSearch({ q: 'a', cursor: bad }));
    invalid(() =>
      decodeTargetCursor(
        Buffer.from(JSON.stringify(['a', 'b', 3])).toString('base64url'),
      ),
    );
  });
});

describe('pageOfTargetProducts', () => {
  it('limit + 1 rows → the first `limit` and a cursor after the last one', () => {
    const rows = [
      item({ productId: 'p1', name: 'A' }),
      item({ productId: 'p2', name: 'B', variantId: 'v2', variantName: 'S' }),
      item({ productId: 'p3', name: 'C' }),
    ];
    const page = pageOfTargetProducts(rows, 2);
    expect(page.items.map((i) => i.productId)).toEqual(['p1', 'p2']);
    expect(decodeTargetCursor(page.nextCursor!)).toEqual({
      name: 'B',
      variantName: 'S',
      rowId: 'v2',
    });
  });

  it('the last page has nextCursor null; a plain product row keys by its id', () => {
    const page = pageOfTargetProducts([item({ productId: 'p1' })], 2);
    expect(page).toEqual({
      items: [item({ productId: 'p1' })],
      nextCursor: null,
    });
    expect(
      decodeTargetCursor(encodeTargetCursor(item({ productId: 'p1' }))),
    ).toEqual({ name: 'Croquetas', variantName: '', rowId: 'p1' });
  });
});
