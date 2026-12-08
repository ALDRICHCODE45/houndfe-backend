/* eslint-disable @typescript-eslint/require-await -- test doubles are async-shaped */
/**
 * zero-price-lines / T1 review — the draft READ reprice of stale $0.00 lines
 * (`GET /sales/drafts`, `GET /sales/drafts/:id`) is best-effort and bounded:
 *
 *   - R3-002: a resolver error or a busy sales row never fails the read; the
 *     draft is answered as stored (the reprice is retried on a later read);
 *   - R3-003: one batched resolver call per draft, whatever the number of
 *     stale lines, and nothing else when none of them is priced;
 *   - R1-001: only the draft owner's read can write (a manager reading
 *     another user's draft never reprices it);
 *   - R3-001: only the stale lines' base price moves; the promotion pass runs
 *     WITHOUT repricing the other lines.
 */
import { Sale } from './domain/sale.entity';
import type { SaleItemProps } from './domain/sale-item.entity';
import type { ISaleRepository } from './domain/sale.repository';
import { SalesService } from './sales.service';

const OWNER = 'cashier-1';
const PUBLICO = 'gpl-publico';
const MAYOREO = 'gpl-mayoreo';

function draftSale(
  id: string,
  lines: Array<Partial<SaleItemProps>>,
  globalPriceListId: string | null = null,
): Sale {
  const sale = Sale.create({ id, userId: OWNER });
  if (globalPriceListId) sale.setGlobalPriceList(globalPriceListId, true);
  lines.forEach((line, index) =>
    sale.addItem({
      id: `${id}-item-${index + 1}`,
      saleId: id,
      productId: `product-${index + 1}`,
      variantId: null,
      productName: `Producto ${index + 1}`,
      variantName: null,
      quantity: 1,
      unitPriceCents: 0,
      unitPriceCurrency: 'MXN',
      priceSource: 'price_list',
      ...line,
    }),
  );
  return sale;
}

const row = (sale: Sale) => ({ ...sale.toResponse(), status: 'DRAFT' });

function harness(opts: { locked?: Sale | null; lockFree?: boolean } = {}) {
  const saleRepo = {
    findDraftResponseById: jest.fn(),
    findDraftResponsesByUserId: jest.fn(),
    findById: jest.fn(async () => opts.locked ?? null),
    runInTransaction: jest.fn(async (work: () => Promise<unknown>) => work()),
    lockSaleForUpdate: jest.fn(async () => undefined),
    tryLockSaleForUpdate: jest.fn(async () => opts.lockFree ?? true),
    saveDraftItems: jest.fn(async (sale: Sale) => sale),
  } as unknown as jest.Mocked<ISaleRepository> & {
    tryLockSaleForUpdate: jest.Mock;
  };
  const products = {
    batchResolvePriceMap: jest.fn(async () => new Map()),
    resolveListPrice: jest.fn(async () => 0),
    getProductInfoForSale: jest.fn(async () => ({ unitPriceCents: 0 })),
    resolvePriceListGlobalIds: jest.fn(async () => new Map()),
  };
  const client = {
    globalPriceList: {
      findFirst: jest.fn(async () => ({ id: PUBLICO, name: 'PUBLICO' })),
      findMany: jest.fn(async () => []),
    },
  };
  const service = new SalesService(
    saleRepo,
    products as never,
    { emit: jest.fn() } as never,
    { publish: jest.fn() } as never,
    {
      getTenantId: () => 'tenant-1',
      getClient: () => client,
      runInTransaction: async (work: () => Promise<unknown>) => work(),
    } as never,
    { findActiveBySale: jest.fn() },
    { evaluate: jest.fn() } as never,
    {} as never,
    {} as never,
  );
  const recompute = jest
    .spyOn(
      service as unknown as {
        recomputePricingAndPromotions: (...args: unknown[]) => Promise<unknown>;
      },
      'recomputePricingAndPromotions',
    )
    .mockResolvedValue({
      promotionCapacityDemands: [],
      capacityExcludedPromotionIds: [],
    });
  const warn = jest.fn();
  (service as unknown as { logger: { warn: jest.Mock } }).logger = { warn };
  return { service, saleRepo, products, recompute, warn };
}

const priceMap = (entries: Array<[string, number]>) =>
  new Map(entries.map(([key, cents]) => [key, new Map([[1, cents]])]));

describe('zero-price-lines T1 review — best-effort, bounded draft read reprice', () => {
  it('R3-003: three stale lines nothing prices cost ONE batched resolver call and no transaction', async () => {
    const sale = draftSale(
      'sale-1',
      [{}, { variantId: 'variant-2' }, { appliedPriceListId: 'row-mayoreo' }],
      MAYOREO,
    );
    const { service, saleRepo, products } = harness();
    saleRepo.findDraftResponseById.mockResolvedValue(row(sale) as never);

    await service.getDraft('sale-1', OWNER);

    expect(products.batchResolvePriceMap).toHaveBeenCalledTimes(1);
    expect(products.resolveListPrice).not.toHaveBeenCalled();
    expect(products.getProductInfoForSale).not.toHaveBeenCalled();
    expect(saleRepo.runInTransaction).not.toHaveBeenCalled();
    // The one batch carries every stale line's own list AND the default list.
    const inputs = (
      products.batchResolvePriceMap.mock.calls[0] as unknown as [
        Array<{ productId: string; priceListId: string }>,
      ]
    )[0];
    expect(inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          productId: 'product-1',
          priceListId: MAYOREO,
        }),
        expect.objectContaining({
          productId: 'product-1',
          priceListId: PUBLICO,
        }),
        expect.objectContaining({
          productId: 'product-3',
          priceListId: 'row-mayoreo',
        }),
      ]),
    );
  });

  it('R3-002: a resolver error answers the draft as stored and logs it (single read and list)', async () => {
    const a = draftSale('sale-a', [{}]);
    const b = draftSale('sale-b', [{}]);
    const { service, saleRepo, products, warn } = harness();
    products.batchResolvePriceMap.mockRejectedValue(new Error('resolver down'));
    saleRepo.findDraftResponseById.mockResolvedValue(row(a) as never);
    saleRepo.findDraftResponsesByUserId.mockResolvedValue([
      row(a),
      row(b),
    ] as never);

    await expect(service.getDraft('sale-a', OWNER)).resolves.toEqual(row(a));
    await expect(service.getUserDrafts(OWNER)).resolves.toEqual([
      row(a),
      row(b),
    ]);
    expect(warn).toHaveBeenCalled();
    expect(saleRepo.saveDraftItems).not.toHaveBeenCalled();
  });

  it('R3-002: a busy sales row (charge in flight) is skipped without waiting: draft as stored, nothing saved', async () => {
    const stored = draftSale('sale-1', [{}]);
    const { service, saleRepo, products } = harness({
      locked: draftSale('sale-1', [{}]),
      lockFree: false,
    });
    products.batchResolvePriceMap.mockResolvedValue(
      priceMap([[`product-1::::${PUBLICO}`, 38_900]]),
    );
    saleRepo.findDraftResponseById.mockResolvedValue(row(stored) as never);

    await expect(service.getDraft('sale-1', OWNER)).resolves.toEqual(
      row(stored),
    );
    expect(saleRepo.tryLockSaleForUpdate).toHaveBeenCalledWith('sale-1');
    expect(saleRepo.lockSaleForUpdate).not.toHaveBeenCalled();
    expect(saleRepo.findById).not.toHaveBeenCalled();
    expect(saleRepo.saveDraftItems).not.toHaveBeenCalled();
  });

  it('R3-002: a failure under the lock (save error) still answers the draft as stored', async () => {
    const stored = draftSale('sale-1', [{}]);
    const { service, saleRepo, products, warn } = harness({
      locked: draftSale('sale-1', [{}]),
    });
    products.batchResolvePriceMap.mockResolvedValue(
      priceMap([[`product-1::::${PUBLICO}`, 38_900]]),
    );
    saleRepo.saveDraftItems.mockRejectedValue(new Error('lock timeout'));
    saleRepo.findDraftResponseById.mockResolvedValue(row(stored) as never);

    await expect(service.getDraft('sale-1', OWNER)).resolves.toEqual(
      row(stored),
    );
    expect(warn).toHaveBeenCalled();
  });

  it('R1-001: a manager reading another user draft never reprices it', async () => {
    const sale = draftSale('sale-1', [{}]);
    const { service, saleRepo, products } = harness();
    saleRepo.findDraftResponseById.mockResolvedValue(row(sale) as never);

    await service.getDraft('sale-1', 'manager-1', true);

    expect(products.batchResolvePriceMap).not.toHaveBeenCalled();
    expect(saleRepo.runInTransaction).not.toHaveBeenCalled();
  });

  it('R3-001: only the stale $0.00 line moves; the promotion pass runs without repricing the other lines', async () => {
    const stored = draftSale('sale-1', [
      {},
      { unitPriceCents: 1_000, productId: 'product-2' },
    ]);
    const locked = draftSale('sale-1', [
      {},
      { unitPriceCents: 1_000, productId: 'product-2' },
    ]);
    const { service, saleRepo, products, recompute } = harness({ locked });
    products.batchResolvePriceMap.mockResolvedValue(
      priceMap([
        [`product-1::::${PUBLICO}`, 38_900],
        // The priced line's catalog price changed too: it must NOT move.
        [`product-2::::${PUBLICO}`, 1_200],
      ]),
    );
    saleRepo.findDraftResponseById.mockResolvedValue(row(stored) as never);

    await service.getDraft('sale-1', OWNER);

    // Only the stale line is quoted by the resolver.
    const inputs = (
      products.batchResolvePriceMap.mock.calls[0] as unknown as [
        Array<{ productId: string }>,
      ]
    )[0];
    expect(inputs.every((input) => input.productId === 'product-1')).toBe(true);
    expect(recompute).toHaveBeenCalledWith(locked, false, false, {
      repriceLines: false,
    });
    expect(saleRepo.saveDraftItems).toHaveBeenCalledWith(locked);
    expect(locked.items[0].unitPriceCents).toBe(38_900);
    expect(locked.items[1].unitPriceCents).toBe(1_000);
  });
});
