/**
 * linked-products / T8 (S7, doc 75 §3.3, §5.2) — `differingValues`: the
 * OTHER branch's current value of exactly each `differingFields` key, in the
 * same shape the phase-2 preview shows (`fields[key].value`).
 */
import { parseChangeKeys } from '../apply/linked-change-keys';
import { fieldView } from '../apply/linked-change-view';
import { differingFields } from './linked-differing-fields';
import { differingValues } from './linked-differing-values';
import type {
  LinkedProductSnapshot,
  LinkedVariantSnapshot,
} from './linked-snapshot';

const LIST_PUBLICO = 'gpl-publico';
const LIST_MAYOREO = 'gpl-mayoreo';

function variant(
  over: Partial<LinkedVariantSnapshot> & { variantId: string },
): LinkedVariantSnapshot {
  return {
    variantLinkKey: null,
    quantity: 0,
    fields: {
      name: 'Chico',
      sku: null,
      barcode: null,
      priceCents: 1000,
      purchaseCost: 500,
      minQuantity: 0,
    },
    prices: { [LIST_PUBLICO]: { priceCents: 1000, tiers: [] } },
    ...over,
  };
}

function snapshot(
  over: Partial<LinkedProductSnapshot> = {},
  fields: Partial<LinkedProductSnapshot['fields']> = {},
): LinkedProductSnapshot {
  return {
    tenantId: 't-centro',
    productId: 'p-centro',
    name: 'Croquetas 2kg',
    archived: false,
    hasVariants: true,
    quantity: 0,
    unit: 'UNIDAD',
    soldInBulk: false,
    quantityScale: 1,
    fields: {
      name: 'Croquetas 2kg',
      description: null,
      location: null,
      type: 'PRODUCT',
      sku: 'CRO-2',
      barcode: null,
      unit: 'UNIDAD',
      satKey: null,
      categoryId: 'cat-1',
      brandId: null,
      sellInPos: true,
      includeInOnlineCatalog: true,
      hidePriceInOnlineCatalog: false,
      supportedCatalogPriceListIds: ['a'],
      onlineStockPresentation: null,
      onlineStockPresentationCustomQty: null,
      requiresPrescription: false,
      chargeProductTaxes: true,
      ivaRate: 'IVA_16',
      iepsRate: 'NO_APLICA',
      purchaseCost: { mode: 'NET', netCents: 5000, grossCents: 5800 },
      useStock: true,
      useLotsAndExpirations: false,
      minQuantity: 0,
      hasVariants: true,
      priceCents: 10000,
      serviceDetail: null,
      ...fields,
    },
    priceLists: { [LIST_PUBLICO]: { priceCents: 10000, tiers: [] } },
    variants: [variant({ variantId: 'vc1', variantLinkKey: 'k1' })],
    ...over,
  };
}

const source = snapshot();
const target = snapshot(
  {
    tenantId: 't-norte',
    productId: 'p-norte',
    priceLists: {
      [LIST_PUBLICO]: { priceCents: 12000, tiers: [] },
      [LIST_MAYOREO]: {
        priceCents: 9000,
        tiers: [{ minQuantity: 10, priceCents: 8500 }],
      },
    },
    variants: [
      variant({
        variantId: 'vn1',
        variantLinkKey: 'k1',
        fields: {
          name: 'Chico',
          sku: 'N-1',
          barcode: null,
          priceCents: 1200,
          purchaseCost: 700,
          minQuantity: 0,
        },
        prices: {
          [LIST_PUBLICO]: { priceCents: 1200, tiers: [] },
        },
      }),
    ],
  },
  {
    priceCents: 72000,
    location: 'Pasillo 3',
    supportedCatalogPriceListIds: ['a', 'b'],
    purchaseCost: { mode: 'GROSS', netCents: 1, grossCents: 2 },
  },
);

describe('differingValues (linked-products T8, S7)', () => {
  it('gives the other branch value of scalar, priceList and variant keys', () => {
    const keys = differingFields(source, target, { compareCost: true });

    expect(differingValues(target, keys)).toEqual({
      location: 'Pasillo 3',
      supportedCatalogPriceListIds: ['a', 'b'],
      purchaseCost: { mode: 'GROSS', netCents: 1, grossCents: 2 },
      priceCents: 72000,
      [`priceList:${LIST_MAYOREO}`]: {
        priceCents: 9000,
        tiers: [{ minQuantity: 10, priceCents: 8500 }],
      },
      [`priceList:${LIST_PUBLICO}`]: { priceCents: 12000, tiers: [] },
      'variant:k1:sku': 'N-1',
      'variant:k1:priceCents': 1200,
      'variant:k1:purchaseCost': 700,
      [`variant:k1:price:${LIST_PUBLICO}`]: { priceCents: 1200, tiers: [] },
    });
  });

  it('has exactly the differingFields keys, each in the preview value shape', () => {
    const keys = differingFields(source, target, { compareCost: true });
    const values = differingValues(target, keys);

    expect(Object.keys(values)).toEqual(keys);
    for (const change of parseChangeKeys(keys)) {
      expect({ value: values[change.key] }).toEqual(
        fieldView(change, target, true),
      );
    }
  });

  it('gives null for a list priced on the source side only', () => {
    const keys = differingFields(target, source, { compareCost: true });

    expect(differingValues(source, keys)[`priceList:${LIST_MAYOREO}`]).toBe(
      null,
    );
  });

  it('carries no cost key when cost is not compared', () => {
    const keys = differingFields(source, target, { compareCost: false });
    const values = differingValues(target, keys);

    expect(values).not.toHaveProperty('purchaseCost');
    expect(values).not.toHaveProperty('variant:k1:purchaseCost');
    expect(Object.keys(values)).toEqual(keys);
  });

  it('is empty when nothing differs', () => {
    expect(differingValues(source, [])).toEqual({});
  });
});
