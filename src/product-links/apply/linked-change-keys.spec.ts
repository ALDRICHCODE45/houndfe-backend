/**
 * linked-products / T5 (S10, S12, doc 75 §5.1, §10) — the change keys of
 * preview / apply: product fields, `priceList:<id>`, `variant:<key>:<field>`
 * and `variant:<key>:price:<id>`. Stock never propagates (400
 * LINKED_STOCK_NOT_PROPAGATED); anything else unknown is 400
 * LINKED_CHANGE_KEY_INVALID, before anything is read or written.
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import {
  LINKED_CHANGE_KEY_INVALID,
  LINKED_STOCK_NOT_PROPAGATED,
  parseChangeKeys,
} from './linked-change-keys';

const K1 = '5b0f6f43-3f1e-4b8e-9d55-2f5b6c1d7a10';
const PL = '9a3c1f5e-1b2d-4c7e-8f90-0a1b2c3d4e5f';

function codeOf(keys: string[]): string | null {
  try {
    parseChangeKeys(keys);
    return null;
  } catch (error) {
    if (error instanceof InvalidArgumentError) return error.code;
    throw error;
  }
}

describe('parseChangeKeys (linked-products T5, S10, S12)', () => {
  it('parses product fields, price lists, variant fields and variant prices', () => {
    const parsed = parseChangeKeys([
      'name',
      'priceCents',
      'purchaseCost',
      `priceList:${PL}`,
      `variant:${K1}:sku`,
      `variant:${K1}:purchaseCost`,
      `variant:${K1}:price:${PL}`,
    ]);
    expect(
      parsed.map(({ key, kind, field, linkKey, globalPriceListId }) => ({
        key,
        kind,
        field,
        linkKey,
        globalPriceListId,
      })),
    ).toEqual([
      { key: 'name', kind: 'product', field: 'name' },
      { key: 'priceCents', kind: 'product', field: 'priceCents' },
      { key: 'purchaseCost', kind: 'product', field: 'purchaseCost' },
      { key: `priceList:${PL}`, kind: 'priceList', globalPriceListId: PL },
      {
        key: `variant:${K1}:sku`,
        kind: 'variant',
        linkKey: K1,
        field: 'sku',
      },
      {
        key: `variant:${K1}:purchaseCost`,
        kind: 'variant',
        linkKey: K1,
        field: 'purchaseCost',
      },
      {
        key: `variant:${K1}:price:${PL}`,
        kind: 'variantPrice',
        linkKey: K1,
        globalPriceListId: PL,
      },
    ]);
  });

  it('marks only purchase cost keys as cost', () => {
    const parsed = parseChangeKeys([
      'purchaseCost',
      `variant:${K1}:purchaseCost`,
      'priceCents',
      `variant:${K1}:priceCents`,
    ]);
    expect(parsed.map((c) => c.handler.isCost(c))).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  it('drops repeated keys, keeping the first position', () => {
    expect(parseChangeKeys(['name', 'sku', 'name']).map((c) => c.key)).toEqual([
      'name',
      'sku',
    ]);
  });

  it.each([
    ['quantity'],
    ['lots'],
    ['initialStock'],
    ['stockOnHand'],
    ['availableToSell'],
    // Turning variants on zeroes the product's own stock there.
    ['hasVariants'],
    [`variant:${K1}:quantity`],
    [`variant:${K1}:lots`],
    [`variant:${K1}:stockOnHand`],
  ])('rejects the stock key %s with 400 LINKED_STOCK_NOT_PROPAGATED', (key) => {
    expect(codeOf(['name', key])).toBe(LINKED_STOCK_NOT_PROPAGATED);
  });

  it.each([
    ['nope'],
    [''],
    ['priceList:'],
    ['priceList:a:b'],
    ['variant:'],
    [`variant:${K1}`],
    [`variant:${K1}:color`],
    [`variant:${K1}:price:`],
    [`variant::sku`],
    ['variants'],
    ['priceLists'],
    ['axes'],
    // T6 keys need their exact shape.
    ['images:x'],
    ['archiveProduct:x'],
    ['addVariant:'],
    [`addVariant:${K1}:x`],
    ['removeVariant:'],
    [`removeVariant:${K1}:x`],
  ])('rejects %p with 400 LINKED_CHANGE_KEY_INVALID', (key) => {
    expect(codeOf([key])).toBe(LINKED_CHANGE_KEY_INVALID);
  });

  it('rejects a non-string key and an empty list', () => {
    expect(codeOf([42 as unknown as string])).toBe(LINKED_CHANGE_KEY_INVALID);
    expect(codeOf([])).toBe(LINKED_CHANGE_KEY_INVALID);
  });
});
