/**
 * linked-products / T2 (S7, doc 75 §3.3, §5.1) — `differingFields`: the
 * change keys whose value in a linked branch differs from the session
 * product. Product fields, `priceList:<id>` and `variant:<key>:<field>` of
 * linked variants; cost only when allowed in both branches.
 */
import { differingFields } from './linked-differing-fields';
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
): LinkedProductSnapshot {
  return {
    tenantId: 't-centro',
    productId: 'p-centro',
    name: 'Croquetas 2kg',
    archived: false,
    hasVariants: false,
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
      supportedCatalogPriceListIds: ['a', 'b'],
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
      hasVariants: false,
      priceCents: 10000,
      serviceDetail: null,
    },
    priceLists: {
      [LIST_PUBLICO]: { priceCents: 10000, tiers: [] },
      [LIST_MAYOREO]: {
        priceCents: 9000,
        tiers: [{ minQuantity: 10, priceCents: 8500 }],
      },
    },
    variants: [],
    ...over,
  };
}

const withFields = (
  base: LinkedProductSnapshot,
  fields: Partial<LinkedProductSnapshot['fields']>,
): LinkedProductSnapshot => ({
  ...base,
  fields: { ...base.fields, ...fields },
});

const ALL_COST = { compareCost: true };

describe('differingFields (linked-products T2, S7)', () => {
  it('is empty when every comparable value matches', () => {
    expect(differingFields(snapshot(), snapshot(), ALL_COST)).toEqual([]);
  });

  it('lists scalar product fields whose value differs', () => {
    const target = withFields(snapshot(), {
      priceCents: 12000,
      location: 'Pasillo 3',
      ivaRate: 'IVA_0',
    });

    expect(differingFields(snapshot(), target, ALL_COST)).toEqual([
      'location',
      'ivaRate',
      'priceCents',
    ]);
  });

  it('compares supportedCatalogPriceListIds as a set and objects by value', () => {
    const target = withFields(snapshot(), {
      supportedCatalogPriceListIds: ['b', 'a'],
      purchaseCost: { grossCents: 5800, netCents: 5000, mode: 'NET' },
    });
    expect(differingFields(snapshot(), target, ALL_COST)).toEqual([]);

    const other = withFields(snapshot(), {
      supportedCatalogPriceListIds: ['a'],
      serviceDetail: { capacity: 2, notes: null },
    });
    expect(differingFields(snapshot(), other, ALL_COST)).toEqual([
      'supportedCatalogPriceListIds',
      'serviceDetail',
    ]);
  });

  it('marks priceList:<id> when the price, a tier or the presence differs', () => {
    const tierChanged = snapshot({
      priceLists: {
        [LIST_PUBLICO]: { priceCents: 10000, tiers: [] },
        [LIST_MAYOREO]: {
          priceCents: 9000,
          tiers: [{ minQuantity: 10, priceCents: 8000 }],
        },
        'gpl-vip': { priceCents: 9500, tiers: [] },
      },
    });

    expect(differingFields(snapshot(), tierChanged, ALL_COST)).toEqual([
      `priceList:${LIST_MAYOREO}`,
      'priceList:gpl-vip',
    ]);
  });

  it('compares linked variants by variantLinkKey and ignores unlinked ones', () => {
    const source = snapshot({
      hasVariants: true,
      variants: [
        variant({ variantId: 'vc1', variantLinkKey: 'k1' }),
        variant({ variantId: 'vc2', variantLinkKey: 'k2' }),
        variant({ variantId: 'vc3', variantLinkKey: null }),
      ],
    });
    const target = snapshot({
      tenantId: 't-norte',
      productId: 'p-norte',
      hasVariants: true,
      variants: [
        variant({
          variantId: 'vn1',
          variantLinkKey: 'k1',
          fields: {
            name: 'Chico',
            sku: 'N-1',
            barcode: null,
            priceCents: 1200,
            purchaseCost: 500,
            minQuantity: 0,
          },
          prices: {
            [LIST_PUBLICO]: { priceCents: 1200, tiers: [] },
            [LIST_MAYOREO]: { priceCents: 1100, tiers: [] },
          },
        }),
        // k2 matches; vn3 is not linked: nothing to compare against.
        variant({ variantId: 'vn2', variantLinkKey: 'k2' }),
        variant({
          variantId: 'vn3',
          variantLinkKey: null,
          fields: {
            name: 'Otro',
            sku: null,
            barcode: null,
            priceCents: 1,
            purchaseCost: 1,
            minQuantity: 9,
          },
        }),
      ],
    });

    expect(differingFields(source, target, ALL_COST)).toEqual([
      'variant:k1:sku',
      'variant:k1:priceCents',
      `variant:k1:price:${LIST_MAYOREO}`,
      `variant:k1:price:${LIST_PUBLICO}`,
    ]);
  });

  it('omits product and variant cost keys when cost is not readable in both branches', () => {
    const source = snapshot({
      variants: [variant({ variantId: 'vc1', variantLinkKey: 'k1' })],
    });
    const target = withFields(
      snapshot({
        variants: [
          variant({
            variantId: 'vn1',
            variantLinkKey: 'k1',
            fields: {
              name: 'Chico',
              sku: null,
              barcode: null,
              priceCents: 1000,
              purchaseCost: 999,
              minQuantity: 0,
            },
          }),
        ],
      }),
      { purchaseCost: { mode: 'GROSS', netCents: 1, grossCents: 2 } },
    );

    expect(differingFields(source, target, ALL_COST)).toEqual([
      'purchaseCost',
      'variant:k1:purchaseCost',
    ]);
    expect(differingFields(source, target, { compareCost: false })).toEqual([]);
  });
});
