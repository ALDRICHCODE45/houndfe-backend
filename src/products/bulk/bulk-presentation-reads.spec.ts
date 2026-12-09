/**
 * bulk-selling L4 (owner 2026-12-09, 9b-a) — price per kg / l a computed pack
 * uses in a price list (base price, no tiers), mirroring an ordinary line.
 */
import {
  presentationPrice,
  pricePerUnitInList,
} from './bulk-presentation-reads';

const none = {
  productPublic: undefined,
  productInList: undefined,
  variantPublic: undefined,
  variantInList: undefined,
};

describe('pricePerUnitInList (L4)', () => {
  it('product pack: the product row in the list, else PUBLICO', () => {
    expect(
      pricePerUnitInList({
        ...none,
        productPublic: 10000,
        productInList: 8000,
      }),
    ).toBe(8000);
    expect(pricePerUnitInList({ ...none, productPublic: 10000 })).toBe(10000);
    // A non-positive list row is "no price": PUBLICO fallback.
    expect(
      pricePerUnitInList({ ...none, productPublic: 10000, productInList: 0 }),
    ).toBe(10000);
    expect(pricePerUnitInList(none)).toBe(0);
  });

  it('variant pack: own list row, else own PUBLICO, else the product (D15)', () => {
    const base = { productPublic: 10000, productInList: 8000 };
    expect(
      pricePerUnitInList({
        ...base,
        variantPublic: 12000,
        variantInList: 9000,
      }),
    ).toBe(9000);
    expect(
      pricePerUnitInList({
        ...base,
        variantPublic: 12000,
        variantInList: undefined,
      }),
    ).toBe(12000);
    expect(
      pricePerUnitInList({
        ...base,
        variantPublic: undefined,
        variantInList: undefined,
      }),
    ).toBe(8000);
    expect(
      pricePerUnitInList({ ...base, variantPublic: 0, variantInList: 7000 }),
    ).toBe(7000);
  });

  it('a fixed pack ignores the list price; a computed one is price × base, half-up', () => {
    expect(presentationPrice(3500, 8000, 400)).toEqual({
      priceCents: 3500,
      priceSource: 'FIXED',
    });
    expect(presentationPrice(null, 8000, 400)).toEqual({
      priceCents: 3200,
      priceSource: 'COMPUTED',
    });
    expect(presentationPrice(null, 12345, 333)).toEqual({
      priceCents: 4111,
      priceSource: 'COMPUTED',
    });
  });
});
