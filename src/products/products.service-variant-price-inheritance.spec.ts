/**
 * audit-fixes-backend / D15 (PRODUCTOS-01) — a variant without its own price
 * takes the price of the parent product («Que tome el precio del producto
 * principal»). "Own price" = a positive price of the variant in the default
 * (PUBLICO) list. A variant with its own price keeps today's behaviour,
 * including the PUBLICO fallback rule of `batchResolvePriceMap` (a ≤ 0 price
 * in a non-default list is omitted so the caller falls back to PUBLICO).
 *
 * Shared resolver used by POS sales, quotations, backorders and the POS
 * catalog; the public catalog applies the same rule in its repository.
 */
import { ProductsService } from './products.service';
import { makeStockJournalStub } from './infrastructure/product-stock-journal.test-support';

type Prisma = ReturnType<typeof makePrisma>;

function makePrisma() {
  return {
    product: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      count: jest.fn(),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    variant: { findFirst: jest.fn() },
    priceList: { findFirst: jest.fn(), findMany: jest.fn() },
    variantPrice: { findFirst: jest.fn(), findMany: jest.fn() },
    productImage: { findFirst: jest.fn().mockResolvedValue(null) },
    backorder: {
      count: jest.fn().mockResolvedValue(0),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    // reserved-stock / T1: deferred-sale holds.
    stockMovement: { groupBy: jest.fn().mockResolvedValue([]) },
  };
}

function makeService(prisma: Prisma) {
  return new ProductsService(
    {} as never,
    prisma as never,
    {} as never,
    {
      getTenantId: jest.fn().mockReturnValue('tenant-1'),
      getClient: jest.fn().mockReturnValue(prisma),
    } as never,
    { assertExists: jest.fn(), findByKey: jest.fn() } as never,
    makeStockJournalStub(),
  );
}

const VARIANT_PRODUCT = {
  id: 'p1',
  name: 'Audit Producto 4',
  hasVariants: true,
  sellInPos: true,
  useStock: true,
  ivaRate: 'IVA_16',
  chargeProductTaxes: true,
};

describe('D15 — variant without its own price inherits the product price', () => {
  let prisma: Prisma;
  let service: ProductsService;

  beforeEach(() => {
    prisma = makePrisma();
    service = makeService(prisma);
  });

  describe('getProductInfoForSale (POS add item, quotations, charge validation)', () => {
    beforeEach(() => {
      prisma.product.findUnique.mockResolvedValue(VARIANT_PRODUCT);
      prisma.variant.findFirst.mockResolvedValue({
        id: 'v-chico',
        productId: 'p1',
        name: 'Chico',
      });
      prisma.priceList.findFirst.mockResolvedValue({ priceCents: 12000 });
    });

    it('uses the product PUBLICO price when the variant has no PUBLICO row', async () => {
      prisma.variantPrice.findFirst.mockResolvedValue(null);

      const info = await service.getProductInfoForSale('p1', 'v-chico');

      expect(info.unitPriceCents).toBe(12000);
      expect(prisma.priceList.findFirst).toHaveBeenCalledWith({
        where: { productId: 'p1', globalPriceList: { isDefault: true } },
      });
    });

    it('uses the product PUBLICO price when the variant PUBLICO price is 0.00', async () => {
      prisma.variantPrice.findFirst.mockResolvedValue({ priceCents: 0 });

      const info = await service.getProductInfoForSale('p1', 'v-chico');

      expect(info.unitPriceCents).toBe(12000);
    });

    it('keeps the variant own price (regression)', async () => {
      prisma.variantPrice.findFirst.mockResolvedValue({ priceCents: 15000 });

      const info = await service.getProductInfoForSale('p1', 'v-chico');

      expect(info.unitPriceCents).toBe(15000);
      expect(prisma.priceList.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('batchResolvePriceMap', () => {
    const variantRow = (
      variantId: string,
      priceCents: number,
      isDefault: boolean,
      globalPriceListId: string,
    ) => ({
      variantId,
      priceListId: `vpl-${globalPriceListId}`,
      priceCents,
      priceList: { globalPriceListId, globalPriceList: { isDefault } },
      tierPrices: [] as Array<{ minQuantity: number; priceCents: number }>,
    });
    const productRow = (
      priceCents: number,
      isDefault: boolean,
      globalPriceListId: string,
      tierPrices: Array<{ minQuantity: number; priceCents: number }> = [],
    ) => ({
      id: `pl-${globalPriceListId}`,
      productId: 'p1',
      globalPriceListId,
      priceCents,
      globalPriceList: { isDefault },
      tierPrices,
    });
    const input = (globalPriceListId: string, quantity = 1) => ({
      productId: 'p1',
      variantId: 'v1',
      priceListId: globalPriceListId,
      globalPriceListId,
      quantity,
    });

    it('prices a variant with no row from the product row of the same list (tier-aware)', async () => {
      prisma.variantPrice.findMany.mockResolvedValue([]);
      prisma.priceList.findMany.mockResolvedValue([
        productRow(9000, false, 'gpl-mayoreo', [
          { minQuantity: 5, priceCents: 8000 },
        ]),
      ]);

      const result = await service.batchResolvePriceMap([
        input('gpl-mayoreo', 1),
        input('gpl-mayoreo', 6),
      ]);

      expect(result.get('p1::v1::gpl-mayoreo')?.get(1)).toBe(9000);
      expect(result.get('p1::v1::gpl-mayoreo')?.get(6)).toBe(8000);
    });

    it('prices a variant whose PUBLICO price is 0.00 from the product PUBLICO price', async () => {
      prisma.variantPrice.findMany.mockResolvedValue([
        variantRow('v1', 0, true, 'gpl-publico'),
      ]);
      prisma.priceList.findMany.mockResolvedValue([
        productRow(12000, true, 'gpl-publico'),
      ]);

      const result = await service.batchResolvePriceMap([input('gpl-publico')]);

      expect(result.get('p1::v1::gpl-publico')?.get(1)).toBe(12000);
    });

    it('still omits an inherited non-default price ≤ 0 (caller falls back to PUBLICO)', async () => {
      prisma.variantPrice.findMany.mockResolvedValue([]);
      prisma.priceList.findMany.mockResolvedValue([
        productRow(0, false, 'gpl-mayoreo'),
      ]);

      const result = await service.batchResolvePriceMap([input('gpl-mayoreo')]);

      expect(result.get('p1::v1::gpl-mayoreo')).toBeUndefined();
    });

    it('keeps the variant own price in the list (regression: variant with own price)', async () => {
      prisma.variantPrice.findMany.mockResolvedValue([
        variantRow('v1', 15000, true, 'gpl-publico'),
      ]);
      prisma.priceList.findMany.mockResolvedValue([
        productRow(12000, true, 'gpl-publico'),
      ]);

      const result = await service.batchResolvePriceMap([input('gpl-publico')]);

      expect(result.get('p1::v1::gpl-publico')?.get(1)).toBe(15000);
    });

    it('PUBLICO fallback rule unchanged: a variant WITH own PUBLICO price and 0 in a non-default list is omitted, never the product list price', async () => {
      prisma.variantPrice.findMany.mockResolvedValue([
        variantRow('v1', 15000, true, 'gpl-publico'),
        variantRow('v1', 0, false, 'gpl-mayoreo'),
      ]);
      prisma.priceList.findMany.mockResolvedValue([
        productRow(9000, false, 'gpl-mayoreo'),
      ]);

      const result = await service.batchResolvePriceMap([input('gpl-mayoreo')]);

      expect(result.get('p1::v1::gpl-mayoreo')).toBeUndefined();
    });

    it('asks the variant query for the variant PUBLICO row and the product query for the variant lines, still two queries', async () => {
      prisma.variantPrice.findMany.mockResolvedValue([]);
      prisma.priceList.findMany.mockResolvedValue([]);

      await service.batchResolvePriceMap([input('gpl-mayoreo')]);

      expect(prisma.variantPrice.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.priceList.findMany).toHaveBeenCalledTimes(1);
      type OrWhere = [{ where: { OR: unknown[] } }];
      const variantWhere = (
        prisma.variantPrice.findMany.mock.calls[0] as OrWhere
      )[0].where.OR;
      expect(variantWhere).toContainEqual({
        variantId: 'v1',
        priceList: { globalPriceList: { isDefault: true } },
      });
      const productWhere = (
        prisma.priceList.findMany.mock.calls[0] as OrWhere
      )[0].where.OR;
      expect(productWhere).toContainEqual({
        productId: 'p1',
        globalPriceListId: 'gpl-mayoreo',
      });
    });
  });

  describe('getApplicablePrices (POS price-list picker / override validation)', () => {
    it('offers the product lists to a variant without its own price', async () => {
      prisma.variantPrice.findMany.mockResolvedValue([]);
      prisma.priceList.findMany.mockResolvedValue([
        {
          id: 'pl-publico',
          priceCents: 12000,
          tierPrices: [],
          globalPriceList: { name: 'PUBLICO', isDefault: true },
        },
        {
          id: 'pl-mayoreo',
          priceCents: 9000,
          tierPrices: [],
          globalPriceList: { name: 'Mayoreo', isDefault: false },
        },
      ]);

      const prices = await service.getApplicablePrices('p1', 'v1', 1);

      expect(prices).toEqual([
        {
          priceListId: 'pl-publico',
          priceListName: 'PUBLICO',
          priceCents: 12000,
        },
        {
          priceListId: 'pl-mayoreo',
          priceListName: 'Mayoreo',
          priceCents: 9000,
        },
      ]);
    });

    it('keeps only the variant rows for a variant with its own price (regression)', async () => {
      prisma.variantPrice.findMany.mockResolvedValue([
        {
          priceListId: 'pl-publico',
          priceCents: 15000,
          tierPrices: [],
          priceList: { globalPriceList: { name: 'PUBLICO', isDefault: true } },
        },
      ]);
      prisma.priceList.findMany.mockResolvedValue([]);

      const prices = await service.getApplicablePrices('p1', 'v1', 1);

      expect(prices).toEqual([
        {
          priceListId: 'pl-publico',
          priceListName: 'PUBLICO',
          priceCents: 15000,
        },
      ]);
      expect(prisma.priceList.findMany).not.toHaveBeenCalled();
    });
  });

  describe('POS catalog (searchForPOS / findOneForPOS)', () => {
    it('shows the product PUBLICO price on a variant without its own price, and the own price on the other', async () => {
      prisma.product.findMany.mockResolvedValue([
        {
          ...VARIANT_PRODUCT,
          sku: null,
          barcode: null,
          unit: 'PIEZA',
          quantity: 0,
          minQuantity: 0,
          category: null,
          brand: null,
          images: [],
          priceLists: [
            {
              priceCents: 12000,
              globalPriceList: { name: 'PUBLICO', isDefault: true },
            },
          ],
          variants: [
            {
              id: 'v-chico',
              name: 'Chico',
              sku: 'AUDIT-PROD-4-CH',
              barcode: null,
              quantity: 5,
              minQuantity: 0,
              images: [],
              variantPrices: [],
            },
            {
              id: 'v-zero',
              name: 'Mediano',
              sku: null,
              barcode: null,
              quantity: 1,
              minQuantity: 0,
              images: [],
              variantPrices: [
                {
                  priceCents: 0,
                  priceList: {
                    globalPriceList: { name: 'PUBLICO', isDefault: true },
                  },
                },
              ],
            },
            {
              id: 'v-grande',
              name: 'Grande',
              sku: 'AUDIT-PROD-4-GR',
              barcode: null,
              quantity: 3,
              minQuantity: 0,
              images: [],
              variantPrices: [
                {
                  priceCents: 15000,
                  priceList: {
                    globalPriceList: { name: 'PUBLICO', isDefault: true },
                  },
                },
              ],
            },
          ],
        },
      ]);
      prisma.product.count.mockResolvedValue(1);

      const result = await service.searchForPOS({ limit: 25, offset: 0 });

      const prices = result.items[0].variants.map((v) => v.price);
      expect(prices).toEqual([
        { priceCents: 12000, priceDecimal: 120, priceListName: 'PUBLICO' },
        { priceCents: 12000, priceDecimal: 120, priceListName: 'PUBLICO' },
        { priceCents: 15000, priceDecimal: 150, priceListName: 'PUBLICO' },
      ]);
    });
  });
});
