/**
 * D7 / PRODUCTOS-02 — «Margen y ganancia: calcularlos sin IVA».
 *
 * Captured prices include taxes; the purchase cost used for the margin is
 * the NET cost. The server margin compares like with like: it takes the
 * IVA out of the sale price (`price / (1 + IVA rate)`) before subtracting
 * the net cost, and the percent is over that net price. IEPS is taken out
 * of the price too since S6 («IEPS fuera del margen del servidor, igual que el
 * IVA»): divisor `1 + IVA + IEPS`, the same additive stacking as
 * PurchaseCost. A product that does not charge taxes
 * (`chargeProductTaxes = false`) has no taxes inside its price.
 */
import { ProductsService } from './products.service';
import { Product } from './domain/product.entity';
import { computeNetPriceMargin } from './domain/price-margin';
import { makeStockJournalStub } from './infrastructure/product-stock-journal.test-support';

const PRODUCT_ID = '00000000-0000-4000-8000-000000000001';

type Margin = { amountCents: number; amountDecimal: number; percent: number };
type Priced = {
  priceCents: number;
  margin: Margin;
  tierPrices: { margin: Margin }[];
};
/** Typed view of the private enrichers under test. */
interface MarginEnrichers {
  enrichPriceListResponse(priceList: unknown, product: Product): Priced;
  enrichVariantPriceResponse(
    variantPrice: unknown,
    product: Product,
    variantCost: number | null,
  ): Priced;
}

function createService(): MarginEnrichers {
  const service = new ProductsService(
    {} as never,
    {} as never,
    {} as never,
    {
      getTenantId: jest.fn().mockReturnValue('tenant-1'),
      getClient: jest.fn(),
    } as never,
    {} as never,
    makeStockJournalStub(),
  );
  return service as unknown as MarginEnrichers;
}

type CreateParams = Parameters<typeof Product.create>[0];

function product(
  ivaRate: CreateParams['ivaRate'],
  extra: Pick<CreateParams, 'chargeProductTaxes' | 'iepsRate'> = {},
) {
  return Product.create({
    id: PRODUCT_ID,
    name: 'Audit Producto 1',
    ivaRate,
    purchaseCostMode: 'NET',
    purchaseCostValue: 10000,
    ...extra,
  });
}

const priceList = (priceCents: number, tiers: number[] = []) => ({
  id: 'pl-1',
  productId: PRODUCT_ID,
  globalPriceList: { name: 'PUBLICO' },
  priceCents,
  tierPrices: tiers.map((p, i) => ({
    id: `t${i}`,
    minQuantity: (i + 1) * 5,
    priceCents: p,
  })),
});

describe('computeNetPriceMargin (D7)', () => {
  it('takes IVA 16 % out of the captured price (audit example)', () => {
    // $199.90 with IVA 16 % → $172.33 net; cost $100.00 net → $72.33 (42 %).
    expect(computeNetPriceMargin(19990, 10000, 0.16)).toEqual({
      amountCents: 7233,
      amountDecimal: 72.33,
      percent: 42,
    });
  });

  it('IVA 0 keeps the price as the net price', () => {
    expect(computeNetPriceMargin(19990, 10000, 0)).toEqual({
      amountCents: 9990,
      amountDecimal: 99.9,
      percent: 50,
    });
  });

  it('price 0 → percent 0 (negative amount)', () => {
    expect(computeNetPriceMargin(0, 10000, 0.16)).toEqual({
      amountCents: -10000,
      amountDecimal: -100,
      percent: 0,
    });
  });
});

describe('ProductsService margins exclude IVA (D7 / PRODUCTOS-02)', () => {
  const service = createService();

  it('price list + tiers with IVA 16 %', () => {
    const enriched = service.enrichPriceListResponse(
      priceList(19990, [18000]),
      product('IVA_16'),
    );
    expect(enriched.margin).toEqual({
      amountCents: 7233,
      amountDecimal: 72.33,
      percent: 42,
    });
    // Mayoreo $180.00 → $155.17 net → $55.17 (36 %), not $80.00 (44 %).
    expect(enriched.tierPrices[0].margin).toEqual({
      amountCents: 5517,
      amountDecimal: 55.17,
      percent: 36,
    });
    // Prices themselves are untouched.
    expect(enriched.priceCents).toBe(19990);
  });

  it('price list with IVA 0 %: unchanged figures', () => {
    const enriched = service.enrichPriceListResponse(
      priceList(19990, [18000]),
      product('IVA_0'),
    );
    expect(enriched.margin).toEqual({
      amountCents: 9990,
      amountDecimal: 99.9,
      percent: 50,
    });
    expect(enriched.tierPrices[0].margin.amountCents).toBe(8000);
  });

  it('IVA exento and chargeProductTaxes=false have no IVA inside the price', () => {
    const exempt = service.enrichPriceListResponse(
      priceList(19990),
      product('IVA_EXENTO'),
    );
    expect(exempt.margin.amountCents).toBe(9990);

    const notTaxed = service.enrichPriceListResponse(
      priceList(19990),
      product('IVA_16', { chargeProductTaxes: false }),
    );
    expect(notTaxed.margin.amountCents).toBe(9990);
  });

  it('S6: IEPS is taken out of the price too (additive 1 + IVA + IEPS)', () => {
    // $199.90 with IVA 16 % + IEPS 8 % → 19990 / 1.24 = $161.21 net;
    // cost $100.00 net → $61.21 (38 %). Mayoreo $180.00 → $145.16 → $45.16 (31 %).
    const enriched = service.enrichPriceListResponse(
      priceList(19990, [18000]),
      product('IVA_16', { iepsRate: 'IEPS_8' }),
    );
    expect(enriched.margin).toEqual({
      amountCents: 6121,
      amountDecimal: 61.21,
      percent: 38,
    });
    expect(enriched.tierPrices[0].margin).toEqual({
      amountCents: 4516,
      amountDecimal: 45.16,
      percent: 31,
    });
    expect(enriched.priceCents).toBe(19990);
  });

  it('S6: IEPS with IVA 0 % removes only the IEPS', () => {
    // 19990 / 1.08 = $185.09 net → $85.09 (46 %).
    const enriched = service.enrichPriceListResponse(
      priceList(19990),
      product('IVA_0', { iepsRate: 'IEPS_8' }),
    );
    expect(enriched.margin).toEqual({
      amountCents: 8509,
      amountDecimal: 85.09,
      percent: 46,
    });
  });

  it('S6: variant price with IEPS 8 % + IVA 16 % (variant cost override)', () => {
    const enriched = service.enrichVariantPriceResponse(
      {
        id: 'vp-1',
        variantId: 'v-1',
        priceListId: 'pl-1',
        priceCents: 12400,
        priceList: { id: 'pl-1', globalPriceList: { name: 'PUBLICO' } },
        tierPrices: [],
      },
      product('IVA_16', { iepsRate: 'IEPS_8' }),
      4500,
    );
    // $124.00 / 1.24 = $100.00 net − $45.00 = $55.00 (55 %).
    expect(enriched.margin).toEqual({
      amountCents: 5500,
      amountDecimal: 55,
      percent: 55,
    });
  });

  it('S6: products without IEPS (NO_APLICA / IEPS_0) keep the IVA-only figures', () => {
    for (const iepsRate of ['NO_APLICA', 'IEPS_0'] as const) {
      const enriched = service.enrichPriceListResponse(
        priceList(19990, [18000]),
        product('IVA_16', { iepsRate }),
      );
      expect(enriched.margin).toEqual({
        amountCents: 7233,
        amountDecimal: 72.33,
        percent: 42,
      });
      expect(enriched.tierPrices[0].margin.amountCents).toBe(5517);
    }
  });

  it('S6: chargeProductTaxes=false has neither IVA nor IEPS inside the price', () => {
    const enriched = service.enrichPriceListResponse(
      priceList(19990),
      product('IVA_16', { iepsRate: 'IEPS_8', chargeProductTaxes: false }),
    );
    expect(enriched.margin.amountCents).toBe(9990);
  });

  it('variant price + tiers with IVA 16 % (variant cost override)', () => {
    const enriched = service.enrichVariantPriceResponse(
      {
        id: 'vp-1',
        variantId: 'v-1',
        priceListId: 'pl-1',
        priceCents: 11600,
        priceList: { id: 'pl-1', globalPriceList: { name: 'PUBLICO' } },
        tierPrices: [{ id: 'vt-1', minQuantity: 3, priceCents: 5800 }],
      },
      product('IVA_16'),
      4500,
    );
    // $116.00 → $100.00 net − $45.00 = $55.00 (55 %).
    expect(enriched.margin).toEqual({
      amountCents: 5500,
      amountDecimal: 55,
      percent: 55,
    });
    // $58.00 → $50.00 net − $45.00 = $5.00 (10 %).
    expect(enriched.tierPrices[0].margin).toEqual({
      amountCents: 500,
      amountDecimal: 5,
      percent: 10,
    });
  });

  it('variant price with IVA 0 %: unchanged figures', () => {
    const enriched = service.enrichVariantPriceResponse(
      {
        id: 'vp-1',
        variantId: 'v-1',
        priceListId: 'pl-1',
        priceCents: 11600,
        priceList: { id: 'pl-1', globalPriceList: { name: 'PUBLICO' } },
        tierPrices: [],
      },
      product('IVA_0'),
      null,
    );
    expect(enriched.margin).toEqual({
      amountCents: 1600,
      amountDecimal: 16,
      percent: 14,
    });
  });
});
