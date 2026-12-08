/**
 * pos-manager-approval / T1 (S2 + L4) — manager approval of manual price
 * reductions on POS drafts.
 *
 * Reference price = the CURRENT tier price of the SALE's list for the line
 * (sale list, or PUBLICO when the sale has none / the list has no row) —
 * never `originalPriceCents`. A manual price (custom override) or manual
 * line discount (item or global route) that lowers the line MORE than the
 * sucursal threshold needs `{ approval: { approverUserId, pin } }` plus a
 * top-level `reason`. Every manual change (also below the threshold, also
 * with the threshold null) leaves one audit row per line, in the same
 * transaction as the draft write.
 */
import { SalesService } from './sales.service';
import { Sale } from './domain/sale.entity';
import type { IPromotionRepository } from '../promotions/domain/promotion.repository';
import { PosEvaluatePromotionsUseCase } from '../promotions/application/pos-evaluate-promotions.use-case';
import type { ManagerApprovalPort } from '../pos-settings/application/manager-approval.port';

type Dependencies = ConstructorParameters<typeof SalesService>;

const PUBLICO = 'publico';
const MAYOREO = 'mayoreo';

interface Harness {
  service: SalesService;
  sale: Sale;
  saleRepo: { findById: jest.Mock; save: jest.Mock; saveDraftItems: jest.Mock };
  audits: Array<Record<string, unknown>>;
  approval: { thresholdPercent: jest.Mock; verify: jest.Mock };
  inTransaction: { value: boolean };
  savedInTransaction: boolean[];
}

function harness(opts: {
  threshold: number | null;
  /** list id → product price at qty 1 (absent = no row in that list). */
  prices?: Record<string, number>;
  /** Optional tier override: list id → price at a given quantity. */
  tierPrice?: (listId: string, quantity: number) => number | undefined;
  saleList?: string | null;
  items?: Array<{ id: string; unitPriceCents: number }>;
  wired?: boolean;
}): Harness {
  const prices = opts.prices ?? { [PUBLICO]: 1000 };
  const sale = Sale.create({ id: 'sale', userId: 'cashier' });
  for (const item of opts.items ?? [{ id: 'line', unitPriceCents: 1000 }]) {
    sale.addItem({
      id: item.id,
      saleId: 'sale',
      productId: `prod-${item.id}`,
      variantId: null,
      productName: item.id,
      variantName: null,
      quantity: 1,
      unitPriceCents: item.unitPriceCents,
      unitPriceCurrency: 'MXN',
      appliedPriceListId: null,
      priceSource: 'price_list',
    });
  }
  if (opts.saleList) sale.setGlobalPriceList(opts.saleList, true);

  const inTransaction = { value: false };
  const savedInTransaction: boolean[] = [];
  const saleRepo = {
    findById: jest.fn().mockResolvedValue(sale),
    save: jest.fn((value: Sale) => {
      savedInTransaction.push(inTransaction.value);
      return Promise.resolve(value);
    }),
    saveDraftItems: jest.fn((value: Sale) => {
      savedInTransaction.push(inTransaction.value);
      return Promise.resolve(value);
    }),
    // zero-price-lines / verify L1 — updateItemQuantity runs under the sales
    // row lock (the audit transaction above is what `savedInTransaction` sees).
    runInTransaction: jest.fn((work: () => Promise<unknown>) => work()),
    lockSaleForUpdate: jest.fn().mockResolvedValue(undefined),
  };
  const products = {
    resolveListPrice: jest.fn().mockResolvedValue(700),
    batchResolvePriceMap: jest.fn(
      (
        inputs: Array<{
          productId: string;
          variantId: string | null;
          priceListId: string;
          quantity: number;
        }>,
      ) => {
        const map = new Map<string, Map<number, number>>();
        for (const input of inputs) {
          const cents = opts.tierPrice
            ? opts.tierPrice(input.priceListId, input.quantity)
            : prices[input.priceListId];
          if (cents === undefined) continue;
          map.set(
            `${input.productId}::${input.variantId ?? ''}::${input.priceListId}`,
            new Map([[input.quantity, cents]]),
          );
        }
        return Promise.resolve(map);
      },
    ),
    checkStockAvailability: jest
      .fn()
      .mockResolvedValue({ available: true, currentStock: 1000 }),
    getProductInfoForSale: jest.fn(
      (productId: string, variantId: string | null) =>
        Promise.resolve({
          productId,
          variantId,
          productName: productId,
          variantName: null,
          imageUrl: null,
          unitPriceCents: prices[PUBLICO] ?? 0,
        }),
    ),
    resolvePriceListGlobalIds: jest.fn().mockResolvedValue(new Map()),
    resolveProductCategoryBrandIds: jest.fn().mockResolvedValue(new Map()),
  };
  const audits: Array<Record<string, unknown>> = [];
  const client = {
    globalPriceList: {
      findFirst: jest.fn().mockResolvedValue({ id: PUBLICO }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    saleManualPriceAudit: {
      createMany: jest.fn((args: { data: Array<Record<string, unknown>> }) => {
        if (!inTransaction.value) throw new Error('audit outside the tx');
        audits.push(...args.data);
        return Promise.resolve({ count: args.data.length });
      }),
    },
  };
  const tenantPrisma = {
    getClient: () => client,
    getTenantId: () => 't1',
    runInTransaction: async <T>(work: () => Promise<T>): Promise<T> => {
      inTransaction.value = true;
      try {
        return await work();
      } finally {
        inTransaction.value = false;
      }
    },
  };
  const evaluator = new PosEvaluatePromotionsUseCase({
    findAll: jest.fn().mockResolvedValue({ data: [], total: 0 }),
  } as unknown as IPromotionRepository);
  const approval = {
    thresholdPercent: jest.fn().mockResolvedValue(opts.threshold),
    verify: jest.fn().mockResolvedValue(undefined),
  };
  const service = new SalesService(
    saleRepo as unknown as Dependencies[0],
    products as unknown as Dependencies[1],
    { emit: jest.fn() } as unknown as Dependencies[2],
    {} as Dependencies[3],
    tenantPrisma as unknown as Dependencies[4],
    undefined,
    evaluator,
    {} as Dependencies[7],
    {} as Dependencies[8],
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    opts.wired === false
      ? undefined
      : (approval as unknown as ManagerApprovalPort),
  );
  return {
    service,
    sale,
    saleRepo,
    audits,
    approval,
    inTransaction,
    savedInTransaction,
  };
}

const APPROVAL = { approverUserId: 'mgr', pin: '1234' };

describe('SalesService manager approval — price override (S2)', () => {
  it('threshold null: any custom price passes and is audited without approver', async () => {
    const h = harness({ threshold: null });
    const result = await h.service.overrideItemPrice(
      'sale',
      'line',
      { customPriceCents: 500 },
      'cashier',
    );
    expect(result.items[0].unitPriceCents).toBe(500);
    expect(h.approval.verify).not.toHaveBeenCalled();
    expect(h.savedInTransaction).toEqual([true]);
    expect(h.audits).toEqual([
      {
        tenantId: 't1',
        saleId: 'sale',
        saleItemId: 'line',
        kind: 'PRICE_OVERRIDE',
        actorUserId: 'cashier',
        approverUserId: null,
        reason: null,
        beforeUnitPriceCents: 1000,
        afterUnitPriceCents: 500,
        referencePriceCents: 1000,
        reductionPercent: 50,
        thresholdPercent: null,
        approvalRequired: false,
      },
    ]);
  });

  it('below the threshold: unchanged behaviour, the optional reason is audited', async () => {
    const h = harness({ threshold: 20 });
    await h.service.overrideItemPrice(
      'sale',
      'line',
      { customPriceCents: 850, reason: 'Cliente frecuente' },
      'cashier',
    );
    expect(h.approval.verify).not.toHaveBeenCalled();
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({
      reason: 'Cliente frecuente',
      reductionPercent: 15,
      thresholdPercent: 20,
      approvalRequired: false,
      approverUserId: null,
    });
  });

  it('exactly the threshold is not "more than" → no approval', async () => {
    const h = harness({ threshold: 20 });
    await h.service.overrideItemPrice(
      'sale',
      'line',
      { customPriceCents: 800 },
      'cashier',
    );
    expect(h.audits[0]).toMatchObject({
      reductionPercent: 20,
      approvalRequired: false,
    });
  });

  it('above the threshold without approval → APPROVAL_REQUIRED, nothing saved', async () => {
    const h = harness({ threshold: 20 });
    await expect(
      h.service.overrideItemPrice(
        'sale',
        'line',
        { customPriceCents: 790 },
        'cashier',
      ),
    ).rejects.toMatchObject({
      code: 'APPROVAL_REQUIRED',
      details: {
        requestedReductionPercent: 21,
        thresholdPercent: 20,
        referencePriceCents: 1000,
        kind: 'PRICE_OVERRIDE',
        itemId: 'line',
      },
    });
    expect(h.saleRepo.save).not.toHaveBeenCalled();
    expect(h.audits).toEqual([]);
  });

  it('above the threshold with approval but no reason → APPROVAL_REASON_REQUIRED before any PIN check', async () => {
    const h = harness({ threshold: 20 });
    await expect(
      h.service.overrideItemPrice(
        'sale',
        'line',
        { customPriceCents: 500, approval: APPROVAL },
        'cashier',
      ),
    ).rejects.toMatchObject({ code: 'APPROVAL_REASON_REQUIRED' });
    expect(h.approval.verify).not.toHaveBeenCalled();
    expect(h.saleRepo.save).not.toHaveBeenCalled();
  });

  it('above the threshold with a valid approval → saved and audited with the approver', async () => {
    const h = harness({ threshold: 20 });
    const result = await h.service.overrideItemPrice(
      'sale',
      'line',
      { customPriceCents: 500, approval: APPROVAL, reason: 'Merma' },
      'cashier',
    );
    expect(result.items[0].unitPriceCents).toBe(500);
    expect(h.approval.verify).toHaveBeenCalledWith({
      tenantId: 't1',
      approverUserId: 'mgr',
      pin: '1234',
    });
    expect(h.audits).toEqual([
      expect.objectContaining({
        approverUserId: 'mgr',
        reason: 'Merma',
        approvalRequired: true,
        reductionPercent: 50,
        thresholdPercent: 20,
        referencePriceCents: 1000,
      }),
    ]);
  });

  it('a rejected approval (wrong PIN) propagates and saves nothing', async () => {
    const h = harness({ threshold: 20 });
    const error = Object.assign(new Error('APPROVAL_PIN_INVALID'), {
      code: 'APPROVAL_PIN_INVALID',
    });
    h.approval.verify.mockRejectedValue(error);
    await expect(
      h.service.overrideItemPrice(
        'sale',
        'line',
        { customPriceCents: 500, approval: APPROVAL, reason: 'Merma' },
        'cashier',
      ),
    ).rejects.toBe(error);
    expect(h.saleRepo.save).not.toHaveBeenCalled();
    expect(h.audits).toEqual([]);
  });

  it('an approval that is not needed is ignored (no PIN check, no approver)', async () => {
    const h = harness({ threshold: 20 });
    await h.service.overrideItemPrice(
      'sale',
      'line',
      { customPriceCents: 950, approval: APPROVAL },
      'cashier',
    );
    expect(h.approval.verify).not.toHaveBeenCalled();
    expect(h.audits[0]).toMatchObject({ approverUserId: null });
  });

  it("the reference is the sale list's CURRENT price, not originalPriceCents", async () => {
    // Line carries 1000 (PUBLICO) but the sale list (Mayoreo) is 900 now.
    const h = harness({
      threshold: 20,
      saleList: MAYOREO,
      prices: { [PUBLICO]: 1000, [MAYOREO]: 900 },
    });
    // 750 vs 900 = 16.67 % (would be 25 % vs the 1000 original).
    await h.service.overrideItemPrice(
      'sale',
      'line',
      { customPriceCents: 750 },
      'cashier',
    );
    expect(h.audits[0]).toMatchObject({
      referencePriceCents: 900,
      reductionPercent: 16.67,
      approvalRequired: false,
    });
  });

  it('falls back to PUBLICO when the sale list has no row for the product', async () => {
    const h = harness({
      threshold: 20,
      saleList: MAYOREO,
      prices: { [PUBLICO]: 1000 },
    });
    await expect(
      h.service.overrideItemPrice(
        'sale',
        'line',
        { customPriceCents: 700 },
        'cashier',
      ),
    ).rejects.toMatchObject({
      code: 'APPROVAL_REQUIRED',
      details: { referencePriceCents: 1000, requestedReductionPercent: 30 },
    });
  });

  it('a price increase is never gated', async () => {
    const h = harness({ threshold: 1 });
    await h.service.overrideItemPrice(
      'sale',
      'line',
      { customPriceCents: 1500 },
      'cashier',
    );
    expect(h.audits[0]).toMatchObject({
      reductionPercent: -50,
      approvalRequired: false,
    });
  });

  it('choosing a configured list (priceListId) is audited but not gated', async () => {
    const h = harness({ threshold: 10 });
    await h.service.overrideItemPrice(
      'sale',
      'line',
      { priceListId: '7f8b8f8e-1f0a-4c55-8d55-3b3c9f3b1a11' },
      'cashier',
    );
    expect(h.approval.verify).not.toHaveBeenCalled();
    expect(h.audits[0]).toMatchObject({
      kind: 'PRICE_OVERRIDE',
      afterUnitPriceCents: 700,
      reductionPercent: 30,
      approvalRequired: false,
    });
  });

  it('legacy wiring (no approval port): unchanged save path, no audit', async () => {
    const h = harness({ threshold: 20, wired: false });
    await h.service.overrideItemPrice(
      'sale',
      'line',
      { customPriceCents: 100 },
      'cashier',
    );
    expect(h.savedInTransaction).toEqual([false]);
    expect(h.audits).toEqual([]);
  });
});

describe('SalesService manager approval — manual line discounts (S2)', () => {
  it('item discount below the threshold is audited as DISCOUNT', async () => {
    const h = harness({ threshold: 20 });
    await h.service.applyItemDiscount(
      'sale',
      'line',
      { type: 'percentage', percent: 10, reason: 'Promo de mostrador' },
      'cashier',
    );
    expect(h.audits).toEqual([
      expect.objectContaining({
        kind: 'DISCOUNT',
        beforeUnitPriceCents: 1000,
        afterUnitPriceCents: 900,
        referencePriceCents: 1000,
        reductionPercent: 10,
        reason: 'Promo de mostrador',
        approvalRequired: false,
      }),
    ]);
  });

  it('item discount above the threshold needs approval (percent)', async () => {
    const h = harness({ threshold: 20 });
    await expect(
      h.service.applyItemDiscount(
        'sale',
        'line',
        { type: 'percentage', percent: 25 },
        'cashier',
      ),
    ).rejects.toMatchObject({
      code: 'APPROVAL_REQUIRED',
      details: { requestedReductionPercent: 25, kind: 'DISCOUNT' },
    });
    expect(h.saleRepo.save).not.toHaveBeenCalled();
  });

  it('item discount above the threshold needs approval (amount)', async () => {
    const h = harness({ threshold: 20 });
    await expect(
      h.service.applyItemDiscount(
        'sale',
        'line',
        { type: 'amount', amountCents: 300 },
        'cashier',
      ),
    ).rejects.toMatchObject({
      code: 'APPROVAL_REQUIRED',
      details: { requestedReductionPercent: 30 },
    });
  });

  it('a discount on top of a custom price is measured against the list price (cumulative)', async () => {
    const h = harness({ threshold: 20 });
    await h.service.overrideItemPrice(
      'sale',
      'line',
      { customPriceCents: 850 },
      'cashier',
    );
    await expect(
      h.service.applyItemDiscount(
        'sale',
        'line',
        { type: 'amount', amountCents: 100 },
        'cashier',
      ),
    ).rejects.toMatchObject({
      code: 'APPROVAL_REQUIRED',
      details: { requestedReductionPercent: 25, referencePriceCents: 1000 },
    });
  });

  it('item discount with approval + reason is saved with the approver', async () => {
    const h = harness({ threshold: 20 });
    await h.service.applyItemDiscount(
      'sale',
      'line',
      {
        type: 'percentage',
        percent: 40,
        approval: APPROVAL,
        reason: 'Producto dañado',
      },
      'cashier',
    );
    expect(h.approval.verify).toHaveBeenCalledTimes(1);
    expect(h.audits[0]).toMatchObject({
      kind: 'DISCOUNT',
      approverUserId: 'mgr',
      approvalRequired: true,
      reductionPercent: 40,
    });
  });

  it('global discount: one approval covers every line, one audit row per line', async () => {
    const h = harness({
      threshold: 20,
      items: [
        { id: 'a', unitPriceCents: 1000 },
        { id: 'b', unitPriceCents: 1000 },
      ],
    });
    await expect(
      h.service.applyGlobalDiscount(
        'sale',
        { type: 'percentage', percent: 30 },
        'cashier',
      ),
    ).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
    expect(h.saleRepo.save).not.toHaveBeenCalled();

    await h.service.applyGlobalDiscount(
      'sale',
      { type: 'percentage', percent: 30, approval: APPROVAL, reason: 'Socio' },
      'cashier',
    );
    expect(h.approval.verify).toHaveBeenCalledTimes(1);
    expect(h.audits.map((a) => [a.saleItemId, a.approverUserId])).toEqual([
      ['a', 'mgr'],
      ['b', 'mgr'],
    ]);
  });

  it('global discount below the threshold keeps working without reason', async () => {
    const h = harness({
      threshold: 20,
      items: [
        { id: 'a', unitPriceCents: 1000 },
        { id: 'b', unitPriceCents: 1000 },
      ],
    });
    const result = await h.service.applyGlobalDiscount(
      'sale',
      { type: 'percentage', percent: 5 },
      'cashier',
    );
    expect(result.sale.items.map((i) => i.unitPriceCents)).toEqual([950, 950]);
    expect(h.audits).toHaveLength(2);
  });
});

/**
 * Verify fix (L8) — quantity-tier bypass: a custom price (or manual
 * discount) set where the tier reference was low must not survive a
 * quantity change that raises the reference beyond the threshold.
 */
describe('SalesService manager approval — quantity re-check (L8)', () => {
  // PUBLICO: 1000 at qty < 10, 600 at qty >= 10 (wholesale tier).
  const tierPrice = (listId: string, quantity: number) =>
    listId === PUBLICO ? (quantity >= 10 ? 600 : 1000) : undefined;

  function customAtTen(h: Harness, cents = 500) {
    const line = h.sale.items[0];
    line.changeQuantity(10);
    line.overridePrice({
      priceSource: 'custom',
      priceCents: cents,
      customPriceCents: cents,
      appliedPriceListId: null,
    });
  }

  it('custom price re-measured at the new quantity: above the threshold → APPROVAL_REQUIRED, nothing saved', async () => {
    const h = harness({ threshold: 20, tierPrice });
    customAtTen(h); // 500 vs 600 = 16.67 % at qty 10
    const error = (await h.service
      .updateItemQuantity('sale', 'cashier', 'line', { quantity: 1 })
      .catch((e: unknown) => e)) as { code: string; details: unknown };
    expect(error.code).toBe('APPROVAL_REQUIRED');
    expect(error.details).toMatchObject({
      requestedReductionPercent: 50,
      thresholdPercent: 20,
      referencePriceCents: 1000,
      kind: 'PRICE_OVERRIDE',
      itemId: 'line',
      itemIds: ['line'],
    });
    expect(h.saleRepo.saveDraftItems).not.toHaveBeenCalled();
    expect(h.approval.verify).not.toHaveBeenCalled();
  });

  it('with reason + approval the quantity change passes and leaves one approved audit row', async () => {
    const h = harness({ threshold: 20, tierPrice });
    customAtTen(h);
    const result = await h.service.updateItemQuantity(
      'sale',
      'cashier',
      'line',
      { quantity: 1, reason: 'Precio pactado', approval: APPROVAL },
    );
    expect(result.items[0]).toMatchObject({ quantity: 1, unitPriceCents: 500 });
    expect(h.approval.verify).toHaveBeenCalledWith({
      tenantId: 't1',
      approverUserId: 'mgr',
      pin: '1234',
    });
    expect(h.savedInTransaction).toEqual([true]);
    expect(h.audits).toEqual([
      expect.objectContaining({
        saleItemId: 'line',
        kind: 'PRICE_OVERRIDE',
        approverUserId: 'mgr',
        reason: 'Precio pactado',
        beforeUnitPriceCents: 500,
        afterUnitPriceCents: 500,
        referencePriceCents: 1000,
        reductionPercent: 50,
        approvalRequired: true,
      }),
    ]);
  });

  it('approval without reason → APPROVAL_REASON_REQUIRED before any PIN check', async () => {
    const h = harness({ threshold: 20, tierPrice });
    customAtTen(h);
    await expect(
      h.service.updateItemQuantity('sale', 'cashier', 'line', {
        quantity: 1,
        approval: APPROVAL,
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_REASON_REQUIRED' });
    expect(h.approval.verify).not.toHaveBeenCalled();
  });

  it('a manual discount is re-measured too (DISCOUNT)', async () => {
    const h = harness({ threshold: 20, tierPrice });
    const line = h.sale.items[0];
    line.changeQuantity(10);
    line.reprice({
      priceCents: 600,
      priceSource: 'price_list',
      appliedPriceListId: null,
    });
    line.applyDiscount({ type: 'amount', amountCents: 100 }); // 500
    await expect(
      h.service.updateItemQuantity('sale', 'cashier', 'line', { quantity: 2 }),
    ).rejects.toMatchObject({
      code: 'APPROVAL_REQUIRED',
      details: { kind: 'DISCOUNT', referencePriceCents: 1000 },
    });
  });

  it('still within the threshold at the new quantity: no approval, no audit row', async () => {
    const h = harness({ threshold: 20, tierPrice });
    customAtTen(h, 900); // 900 vs 1000 at qty 1 = 10 %
    await h.service.updateItemQuantity('sale', 'cashier', 'line', {
      quantity: 1,
    });
    expect(h.approval.verify).not.toHaveBeenCalled();
    expect(h.audits).toEqual([]);
    expect(h.saleRepo.saveDraftItems).toHaveBeenCalledTimes(1);
  });

  it('lines without a manual price are unchanged (no gate, no audit)', async () => {
    const h = harness({ threshold: 1, tierPrice });
    await h.service.updateItemQuantity('sale', 'cashier', 'line', {
      quantity: 12,
    });
    expect(h.approval.thresholdPercent).not.toHaveBeenCalled();
    expect(h.audits).toEqual([]);
    expect(h.saleRepo.saveDraftItems).toHaveBeenCalledTimes(1);
  });

  it('stacking units onto a custom line via add-item is re-checked as well', async () => {
    const h = harness({ threshold: 20, tierPrice });
    const line = h.sale.items[0];
    line.overridePrice({
      priceSource: 'custom',
      priceCents: 900,
      customPriceCents: 900,
      appliedPriceListId: null,
    });
    // 900 vs 1000 at qty 1 = 10 % (ok); qty 1 + 9 = 10 → ref 600, increase (ok)
    await h.service.addItem('sale', 'cashier', {
      productId: 'prod-line',
      quantity: 9,
    });
    expect(h.sale.items[0].quantity).toBe(10);

    const h2 = harness({ threshold: 20, tierPrice });
    customAtTen(h2); // custom 500 @ qty 10 is fine; tiers only drop with qty
    h2.sale.items[0].changeQuantity(1);
    await expect(
      h2.service.addItem('sale', 'cashier', {
        productId: 'prod-line',
        quantity: 1,
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
  });
});

/**
 * Verify fix (L8) — quotation bypass: quoted custom prices (and manual
 * discounts carried to the sale) are measured against the SALE's reference
 * when the quotation is converted.
 */
describe('SalesService manager approval — quotation conversion (L8)', () => {
  const quotedLine = (over: Record<string, unknown> = {}) => ({
    productId: 'prod-q',
    variantId: null,
    productName: 'Q',
    variantName: null,
    quantity: 1,
    unitPriceCents: 500,
    unitPriceCurrency: 'MXN',
    priceSource: 'custom' as const,
    customPriceCents: 500,
    appliedPriceListId: null,
    originalPriceCents: null,
    sourceLineId: 'q-line-1',
    manualQuotedPrice: true,
    ...over,
  });
  const open = (h: Harness, extra: Record<string, unknown> = {}) =>
    h.service.openDraftFromQuotation({
      userId: 'cashier',
      customerId: null,
      sellerUserId: null,
      globalPriceListId: null,
      priceListExplicitlySet: false,
      vetoedPromotionIds: [],
      lines: [quotedLine()],
      ...extra,
    } as Parameters<SalesService['openDraftFromQuotation']>[0]);

  it('a quoted custom price beyond the threshold → APPROVAL_REQUIRED listing the quotation line ids', async () => {
    const h = harness({ threshold: 20, items: [] });
    const error = (await open(h, {
      approvalInput: { actorUserId: 'cashier', reason: 'sin aprobación' },
    }).catch((e: unknown) => e)) as {
      code: string;
      details: unknown;
    };
    expect(error.code).toBe('APPROVAL_REQUIRED');
    expect(error.details).toMatchObject({
      requestedReductionPercent: 50,
      referencePriceCents: 1000,
      kind: 'PRICE_OVERRIDE',
      itemId: 'q-line-1',
      itemIds: ['q-line-1'],
    });
    expect(h.saleRepo.save).not.toHaveBeenCalled();
  });

  it('with reason + approval the sale opens and every manual line is audited on it', async () => {
    const h = harness({ threshold: 20, items: [] });
    const sale = await open(h, {
      lines: [
        quotedLine(),
        quotedLine({
          productId: 'prod-r',
          sourceLineId: 'q-line-2',
          unitPriceCents: 950,
          customPriceCents: 950,
        }),
        quotedLine({
          productId: 'prod-s',
          sourceLineId: 'q-line-3',
          unitPriceCents: 1000,
          customPriceCents: 1000,
          manualQuotedPrice: false,
        }),
      ],
      approvalInput: {
        actorUserId: 'cashier',
        reason: 'Cotización autorizada',
        approval: APPROVAL,
      },
    });
    expect(h.approval.verify).toHaveBeenCalledTimes(1);
    expect(h.savedInTransaction).toEqual([true]);
    const ids = new Map(sale.items.map((i) => [i.productId, i.id]));
    expect(h.audits).toEqual([
      expect.objectContaining({
        saleId: sale.id,
        saleItemId: ids.get('prod-q'),
        kind: 'PRICE_OVERRIDE',
        approverUserId: 'mgr',
        reason: 'Cotización autorizada',
        afterUnitPriceCents: 500,
        approvalRequired: true,
      }),
      expect.objectContaining({
        saleItemId: ids.get('prod-r'),
        approverUserId: null,
        afterUnitPriceCents: 950,
        approvalRequired: false,
      }),
    ]);
  });

  it('within the threshold (or threshold null) the conversion is unchanged but the manual lines are audited', async () => {
    const h = harness({ threshold: null, items: [] });
    const sale = await open(h, {
      approvalInput: { actorUserId: 'cashier' },
    });
    expect(h.approval.verify).not.toHaveBeenCalled();
    expect(h.audits).toEqual([
      expect.objectContaining({
        saleId: sale.id,
        kind: 'PRICE_OVERRIDE',
        actorUserId: 'cashier',
        approvalRequired: false,
      }),
    ]);
  });
});
