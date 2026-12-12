/**
 * linked-products / T5 (S12, doc 75 §5.3) — the writes of one target branch
 * go through the SAME ProductsService use cases as the edit routes there
 * (PATCH /products/:id, PATCH price-lists/:id, PATCH variants/:id, PUT / DELETE
 * variant prices), merged per product / variant, in a fixed order. Requires
 * the caller's transaction (all-or-nothing per branch).
 */
import type { ProductsService } from '../../products/products.service';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { LinkedApplyExecutor } from './linked-apply.executor';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import type { LinkedApplyImages } from './linked-apply-images';
import type { LinkedApplyStore, SourceVariant } from './linked-apply.store';
import type { LinkedRunResult, LinkedWriteOp } from './linked-change.types';

function harness(inTx = true) {
  const calls: string[] = [];
  const record =
    (name: string, result: unknown = {}) =>
    (...args: unknown[]) => {
      calls.push(`${name} ${JSON.stringify(args)}`);
      return Promise.resolve(result);
    };
  const products = {
    update: jest.fn(record('update')),
    updatePriceList: jest.fn(record('updatePriceList')),
    updateVariant: jest.fn(record('updateVariant')),
    upsertVariantPrice: jest.fn(record('upsertVariantPrice')),
    removeVariantPrice: jest.fn(record('removeVariantPrice')),
    // T6
    addVariant: jest.fn(
      record('addVariant', { id: 'vn-new', tenantId: 't-norte' }),
    ),
    removeVariant: jest.fn(record('removeVariant', undefined)),
    archive: jest.fn(record('archive')),
    restore: jest.fn(record('restore')),
  };
  const tenantPrisma = {
    isInTransaction: () => inTx,
    getTenantId: () => 't-norte',
  };
  const store = {
    loadSourceVariant: jest.fn(() =>
      Promise.resolve<SourceVariant | null>(sourceVariant()),
    ),
    lockVariantLinkInTx: jest.fn(record('lockVariantLinkInTx', undefined)),
    variantLinkKeyInTx: jest.fn(() => Promise.resolve<string | null>(null)),
    linkedVariantInTx: jest.fn(() => Promise.resolve<string | null>(null)),
    priceListRowsInTx: jest.fn(() =>
      Promise.resolve<Record<string, string>>({ L1: 'pl-1', L3: 'pl-3' }),
    ),
    createVariantPackagingInTx: jest.fn(
      record('createVariantPackagingInTx', undefined),
    ),
    linkVariantsInTx: jest.fn(record('linkVariantsInTx', undefined)),
  };
  const images = {
    replaceInTx: jest.fn((...args: unknown[]): Promise<LinkedRunResult> => {
      void args;
      return Promise.resolve({
        obsoleteFileIds: ['f-old'],
        usedFileIds: ['f-new'],
      });
    }),
  };
  const executor = new LinkedApplyExecutor(
    products as unknown as ProductsService,
    tenantPrisma as unknown as TenantPrismaService,
    store as unknown as LinkedApplyStore,
    images as unknown as LinkedApplyImages,
  );
  return { executor, products, store, images, calls };
}

function sourceVariant(over: Partial<SourceVariant> = {}): SourceVariant {
  return {
    id: 'v-src',
    tenantId: 't-centro',
    name: 'Grande',
    option: null,
    value: null,
    options: [{ axis: 'Talla', value: 'G' }],
    sku: 'RES-GR',
    barcode: null,
    minQuantity: 2,
    purchaseNetCostCents: 300,
    catalogPublishMode: 'ON',
    onlineStockPresentation: null,
    onlineStockPresentationCustomQty: null,
    prices: [
      { globalPriceListId: 'L1', priceCents: 900, tiers: [] },
      // Not a list of the product there: nothing to write.
      { globalPriceListId: 'L2', priceCents: 800, tiers: [] },
      // Created at 0 by addVariant: nothing to write.
      { globalPriceListId: 'L3', priceCents: 0, tiers: [] },
    ],
    packaging: { weightG: 500, lengthCm: '10', widthCm: '5', heightCm: '2' },
    ...over,
  };
}

const ADD = {
  op: 'addVariant',
  groupId: 'g-1',
  sourceTenantId: 't-centro',
  sourceProductId: 'p-centro',
  sourceVariantId: 'v-src',
  copyCost: true,
} as const;

describe('LinkedApplyExecutor (linked-products T5, S12)', () => {
  it('merges product and variant edits and runs every write through ProductsService in order', async () => {
    const { executor, calls } = harness();
    const custom = jest.fn(() => Promise.resolve());
    const ops: LinkedWriteOp[] = [
      {
        op: 'upsertVariantPrice',
        variantId: 'v1',
        priceListRowId: 'pl1',
        dto: { priceCents: 5 },
      },
      { op: 'updateVariant', variantId: 'v1', dto: { sku: 'A' } },
      { op: 'updateProduct', dto: { name: 'X' } },
      {
        op: 'updatePriceList',
        priceListRowId: 'pl2',
        dto: { priceCents: 7, tierPrices: [] },
      },
      { op: 'updateProduct', dto: { priceCents: 100 } },
      { op: 'updateVariant', variantId: 'v1', dto: { minQuantity: 2 } },
      { op: 'removeVariantPrice', variantId: 'v2', priceListRowId: 'pl1' },
      { op: 'custom', key: 'images', run: custom },
    ];
    await executor.run('p1', ops);
    expect(calls).toEqual([
      'update ["p1",{"name":"X","priceCents":100}]',
      'updatePriceList ["p1","pl2",{"priceCents":7,"tierPrices":[]}]',
      'updateVariant ["p1","v1",{"sku":"A","minQuantity":2}]',
      'upsertVariantPrice ["p1","v1","pl1",{"priceCents":5}]',
      'removeVariantPrice ["p1","v2","pl1"]',
    ]);
    expect(custom).toHaveBeenCalledWith('p1');
  });

  it('writes nothing for no ops', async () => {
    const { executor, calls } = harness();
    await executor.run('p1', []);
    expect(calls).toEqual([]);
  });

  it('refuses to run outside the target transaction', async () => {
    const { executor, calls } = harness(false);
    await expect(
      executor.run('p1', [{ op: 'updateProduct', dto: { name: 'X' } }]),
    ).rejects.toThrow(/transaction/);
    expect(calls).toEqual([]);
  });

  describe('T6 structural ops', () => {
    it('addVariant: creates the source variant through addVariant (stock 0), then prices, catalog fields, packaging and a NEW link pair', async () => {
      const { executor, calls, store } = harness();
      await executor.run('p-norte', [ADD]);
      expect(store.loadSourceVariant).toHaveBeenCalledWith(
        't-centro',
        'p-centro',
        'v-src',
      );
      expect(calls).toEqual([
        'lockVariantLinkInTx ["g-1","v-src"]',
        'addVariant ["p-norte",{"options":[{"axis":"Talla","value":"G"}],"sku":"RES-GR","minQuantity":2,"purchaseNetCostCents":300}]',
        'upsertVariantPrice ["p-norte","vn-new","pl-1",{"priceCents":900,"tierPrices":[]}]',
        'updateVariant ["p-norte","vn-new",{"catalogPublishMode":"ON"}]',
        'createVariantPackagingInTx ["t-norte","vn-new",{"weightG":500,"lengthCm":"10","widthCm":"5","heightCm":"2"}]',
        expect.stringMatching(
          /^linkVariantsInTx \["g-1","[0-9a-f-]{36}",\[\{"tenantId":"t-centro","variantId":"v-src"\},\{"tenantId":"t-norte","variantId":"vn-new"\}\]\]$/,
        ),
      ]);
      expect(calls.join('\n')).not.toMatch(/"quantity"/);
    });

    it('addVariant: reuses the source variant key (only the target row) and names a variant without axes', async () => {
      const { executor, calls, store } = harness();
      store.variantLinkKeyInTx.mockResolvedValueOnce('k-1');
      store.loadSourceVariant.mockResolvedValueOnce(
        sourceVariant({
          options: [],
          name: 'Chica',
          catalogPublishMode: 'INHERIT',
          prices: [],
          packaging: null,
          purchaseNetCostCents: null,
          barcode: '750',
        }),
      );
      await executor.run('p-norte', [ADD]);
      expect(calls).toEqual([
        'lockVariantLinkInTx ["g-1","v-src"]',
        'addVariant ["p-norte",{"name":"Chica","sku":"RES-GR","barcode":"750","minQuantity":2}]',
        'linkVariantsInTx ["g-1","k-1",[{"tenantId":"t-norte","variantId":"vn-new"}]]',
      ]);
    });

    it('addVariant: writes nothing when the key is already linked there (concurrent apply)', async () => {
      const { executor, calls, store } = harness();
      store.variantLinkKeyInTx.mockResolvedValueOnce('k-1');
      store.linkedVariantInTx.mockResolvedValueOnce('vn-other');
      await executor.run('p-norte', [ADD]);
      expect(calls).toEqual(['lockVariantLinkInTx ["g-1","v-src"]']);
    });

    it('addVariant: a source variant deleted meanwhile is a validation error', async () => {
      const { executor, store } = harness();
      store.loadSourceVariant.mockResolvedValueOnce(null);
      await expect(executor.run('p-norte', [ADD])).rejects.toBeInstanceOf(
        InvalidArgumentError,
      );
    });

    it('runs removeVariant, images, archive and restore through their paths; returns the image results', async () => {
      const { executor, calls, images } = harness();
      const rows = [
        {
          variant: false,
          variantLinkKey: null,
          fileId: 'f-new',
          url: 'u',
          isMain: true,
          sortOrder: 0,
        },
      ];
      const out = await executor.run('p-norte', [
        { op: 'archiveProduct', actorId: 'u1' },
        { op: 'replaceImages', groupId: 'g-1', rows },
        { op: 'removeVariant', variantId: 'vn-1' },
        { op: 'updateProduct', dto: { name: 'X' } },
      ]);
      expect(calls).toEqual([
        'update ["p-norte",{"name":"X"}]',
        'removeVariant ["p-norte","vn-1"]',
        'archive ["p-norte","u1"]',
      ]);
      expect(images.replaceInTx).toHaveBeenCalledWith('g-1', 'p-norte', rows);
      expect(out).toEqual({
        obsoleteFileIds: ['f-old'],
        usedFileIds: ['f-new'],
      });

      const r = harness();
      const none = await r.executor.run('p-norte', [{ op: 'restoreProduct' }]);
      expect(r.calls).toEqual(['restore ["p-norte"]']);
      expect(none).toEqual({ obsoleteFileIds: [], usedFileIds: [] });
    });

    it('addVariant without read:ProductCost in the session: no cost, warning COST_NOT_COPIED only when the source had one', async () => {
      const { executor, calls } = harness();
      const out = await executor.run('p-norte', [{ ...ADD, copyCost: false }]);
      expect(calls[1]).toBe(
        'addVariant ["p-norte",{"options":[{"axis":"Talla","value":"G"}],"sku":"RES-GR","minQuantity":2}]',
      );
      expect(out).toEqual({
        obsoleteFileIds: [],
        usedFileIds: [],
        warnings: ['COST_NOT_COPIED'],
      });

      for (const cost of [null, 0]) {
        const r = harness();
        r.store.loadSourceVariant.mockResolvedValueOnce(
          sourceVariant({ purchaseNetCostCents: cost }),
        );
        const none = await r.executor.run('p-norte', [
          { ...ADD, copyCost: false },
        ]);
        expect(none).toEqual({ obsoleteFileIds: [], usedFileIds: [] });
      }
    });
  });
});
