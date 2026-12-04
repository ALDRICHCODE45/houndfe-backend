/**
 * pos-manager-approval / T2 (S4) — removing an AUTOMATIC promotion (order or
 * line) from a POS draft, and re-applying it.
 *
 *   DELETE /sales/drafts/:id/promotions/:promotionId  (existing route)
 *     - opted-in MANUAL promotion → opt-out, update:Sale only, no reason
 *       (backwards compatible);
 *     - AUTOMATIC promotion → needs delete:SalePromotion and a reason; the
 *       veto stores actor + reason + time, survives recomputes, and writes an
 *       EXCLUDED audit row in the same transaction as the draft.
 *   POST /sales/drafts/:id/promotions/:promotionId/restore
 *     - removes the veto (same permission), RESTORED audit row; the promotion
 *       is back only if the engine still finds it eligible.
 */
import { SalesService } from './sales.service';
import { Sale } from './domain/sale.entity';

type Dependencies = ConstructorParameters<typeof SalesService>;

interface PromotionRow {
  id: string;
  title: string;
  type: 'PRODUCT_DISCOUNT' | 'ORDER_DISCOUNT' | 'BUY_X_GET_Y' | 'ADVANCED';
  method: 'AUTOMATIC' | 'MANUAL';
}

const AUTO_ORDER: PromotionRow = {
  id: 'promo-welcome',
  title: 'Regalo de bienvenida',
  type: 'ORDER_DISCOUNT',
  method: 'AUTOMATIC',
};
const AUTO_LINE: PromotionRow = {
  id: 'promo-line',
  title: '10% en croquetas',
  type: 'PRODUCT_DISCOUNT',
  method: 'AUTOMATIC',
};
const MANUAL_LINE: PromotionRow = {
  id: 'promo-manual',
  title: 'Cupón',
  type: 'PRODUCT_DISCOUNT',
  method: 'MANUAL',
};

function harness(promotions: PromotionRow[] = [AUTO_ORDER, AUTO_LINE]) {
  const sale = Sale.create({ id: 'sale', userId: 'cashier' });
  sale.addItem({
    id: 'line',
    saleId: 'sale',
    productId: 'prod',
    variantId: null,
    productName: 'Croqueta',
    variantName: null,
    quantity: 1,
    unitPriceCents: 1000,
    unitPriceCurrency: 'MXN',
    appliedPriceListId: null,
    priceSource: 'price_list',
  });

  const inTransaction = { value: false };
  const savedInTransaction: boolean[] = [];
  const saleRepo = {
    findById: jest.fn().mockResolvedValue(sale),
    save: jest.fn((value: Sale) => {
      savedInTransaction.push(inTransaction.value);
      return Promise.resolve(value);
    }),
  };
  const products = {
    batchResolvePriceMap: jest.fn().mockResolvedValue(new Map()),
    resolvePriceListGlobalIds: jest.fn().mockResolvedValue(new Map()),
    resolveProductCategoryBrandIds: jest.fn().mockResolvedValue(new Map()),
  };
  const audits: Array<Record<string, unknown>> = [];
  const client = {
    globalPriceList: {
      findFirst: jest.fn().mockResolvedValue({ id: 'publico' }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    promotion: {
      findFirst: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(promotions.find((p) => p.id === where.id) ?? null),
      ),
    },
    user: {
      findUnique: jest.fn().mockResolvedValue({ id: 'cashier', name: 'Ana' }),
    },
    salePromotionExclusionAudit: {
      create: jest.fn((args: { data: Record<string, unknown> }) => {
        if (!inTransaction.value) throw new Error('audit outside the tx');
        audits.push(args.data);
        return Promise.resolve(args.data);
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
  // Engine: AUTO_ORDER applies unless vetoed; AUTO_LINE applies on the line
  // unless vetoed.
  const engine = {
    evaluate: jest.fn(
      (input: {
        vetoedPromotionIds: string[];
        lines: Array<{ itemId: string }>;
      }) =>
        Promise.resolve({
          lines:
            !input.vetoedPromotionIds.includes(AUTO_LINE.id) && input.lines[0]
              ? [
                  {
                    itemId: input.lines[0].itemId,
                    promotionId: AUTO_LINE.id,
                    discountType: 'percentage',
                    discountValue: 10,
                    discountTitle: AUTO_LINE.title,
                  },
                ]
              : [],
          order: input.vetoedPromotionIds.includes(AUTO_ORDER.id)
            ? null
            : {
                promotionId: AUTO_ORDER.id,
                discountType: 'percentage',
                discountValue: 5,
                discountTitle: AUTO_ORDER.title,
              },
          availableManualPromotions: [],
          targetableManualPromotionIds: [],
          promotionCapacityDemands: [],
          capacityExcludedPromotionIds: [],
        }),
    ),
  };
  const service = new SalesService(
    saleRepo as unknown as Dependencies[0],
    products as unknown as Dependencies[1],
    { emit: jest.fn() } as unknown as Dependencies[2],
    {} as Dependencies[3],
    tenantPrisma as unknown as Dependencies[4],
    undefined,
    engine as unknown as Dependencies[6],
    {} as Dependencies[7],
    {} as Dependencies[8],
  );
  return {
    service,
    sale,
    saleRepo,
    audits,
    engine,
    client,
    savedInTransaction,
  };
}

const ALLOWED = { reason: 'Cliente no aplica', canExcludeAutomatic: true };

describe('SalesService — removing an AUTOMATIC promotion (T2, S4)', () => {
  it('without delete:SalePromotion → 403 INSUFFICIENT_PERMISSIONS, nothing saved', async () => {
    const h = harness();
    await expect(
      h.service.removeAppliedPromotion('sale', 'cashier', AUTO_ORDER.id, {
        reason: 'Cliente no aplica',
        canExcludeAutomatic: false,
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_PERMISSIONS' });
    // Legacy callers (no options) are also refused for automatic promotions.
    await expect(
      h.service.removeAppliedPromotion('sale', 'cashier', AUTO_ORDER.id),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_PERMISSIONS' });
    expect(h.saleRepo.save).not.toHaveBeenCalled();
    expect(h.audits).toEqual([]);
  });

  it('with the permission but no reason → 422 PROMOTION_EXCLUSION_REASON_REQUIRED', async () => {
    const h = harness();
    for (const reason of [undefined, '', '   ']) {
      await expect(
        h.service.removeAppliedPromotion('sale', 'cashier', AUTO_ORDER.id, {
          reason,
          canExcludeAutomatic: true,
        }),
      ).rejects.toMatchObject({ code: 'PROMOTION_EXCLUSION_REASON_REQUIRED' });
    }
    expect(h.saleRepo.save).not.toHaveBeenCalled();
  });

  it('excludes an ORDER promotion: veto with actor + reason, audited in the same transaction, listed in the response', async () => {
    const h = harness();
    const result = await h.service.removeAppliedPromotion(
      'sale',
      'cashier',
      AUTO_ORDER.id,
      { reason: '  Cliente no aplica  ', canExcludeAutomatic: true },
    );

    const input = h.engine.evaluate.mock.calls[0][0];
    expect(input.vetoedPromotionIds).toEqual([AUTO_ORDER.id]);
    expect(result.appliedOrderPromotion).toBeNull();
    expect(h.savedInTransaction).toEqual([true]);
    expect(result.excludedPromotions).toEqual([
      {
        promotionId: AUTO_ORDER.id,
        title: 'Regalo de bienvenida',
        scope: 'ORDER',
        excludedBy: { id: 'cashier', name: 'Ana' },
        reason: 'Cliente no aplica',
        excludedAt: expect.any(Date) as Date,
      },
    ]);
    expect(h.audits).toEqual([
      {
        tenantId: 't1',
        saleId: 'sale',
        promotionId: AUTO_ORDER.id,
        promotionTitle: 'Regalo de bienvenida',
        scope: 'ORDER',
        action: 'EXCLUDED',
        actorUserId: 'cashier',
        reason: 'Cliente no aplica',
        createdAt: expect.any(Date) as Date,
      },
    ]);
  });

  it('excludes a LINE promotion (scope LINE); the line loses the discount', async () => {
    const h = harness();
    const result = await h.service.removeAppliedPromotion(
      'sale',
      'cashier',
      AUTO_LINE.id,
      ALLOWED,
    );
    expect(result.items[0].promotionId).toBeNull();
    expect(result.excludedPromotions).toEqual([
      expect.objectContaining({ promotionId: AUTO_LINE.id, scope: 'LINE' }),
    ]);
    expect(h.audits[0]).toMatchObject({ scope: 'LINE', action: 'EXCLUDED' });
  });

  it('the exclusion survives later recomputes (veto kept with its detail)', async () => {
    const h = harness();
    await h.service.removeAppliedPromotion(
      'sale',
      'cashier',
      AUTO_ORDER.id,
      ALLOWED,
    );
    h.engine.evaluate.mockClear();
    const result = await h.service.removeItemDiscount(
      'sale',
      'line',
      'cashier',
    );
    expect(h.engine.evaluate.mock.calls[0][0].vetoedPromotionIds).toEqual([
      AUTO_ORDER.id,
    ]);
    expect(result.appliedOrderPromotion).toBeNull();
    expect(result.excludedPromotions).toHaveLength(1);
  });

  it('already excluded → idempotent: no second audit row, first reason kept', async () => {
    const h = harness();
    await h.service.removeAppliedPromotion(
      'sale',
      'cashier',
      AUTO_ORDER.id,
      ALLOWED,
    );
    const again = await h.service.removeAppliedPromotion(
      'sale',
      'cashier',
      AUTO_ORDER.id,
      { reason: 'Otro motivo', canExcludeAutomatic: true },
    );
    expect(h.audits).toHaveLength(1);
    expect(again.excludedPromotions).toEqual([
      expect.objectContaining({ reason: 'Cliente no aplica' }),
    ]);
  });

  it('unknown promotion id → 422 PROMOTION_NOT_FOUND, nothing saved', async () => {
    const h = harness();
    await expect(
      h.service.removeAppliedPromotion('sale', 'cashier', 'ghost', ALLOWED),
    ).rejects.toMatchObject({ code: 'PROMOTION_NOT_FOUND' });
    expect(h.saleRepo.save).not.toHaveBeenCalled();
  });

  it('backwards compat: an opted-in MANUAL promotion is opted out with update:Sale only, no reason, no audit', async () => {
    const h = harness([MANUAL_LINE]);
    h.sale.optInManualPromotion(MANUAL_LINE.id);
    const result = await h.service.removeAppliedPromotion(
      'sale',
      'cashier',
      MANUAL_LINE.id,
    );
    expect(h.sale.optedInManualPromotionIds).toEqual([]);
    expect(h.sale.vetoedPromotionIds).toEqual([]);
    expect(result.excludedPromotions).toEqual([]);
    expect(h.audits).toEqual([]);
    expect(h.client.promotion.findFirst).not.toHaveBeenCalled();
  });

  it('backwards compat: a MANUAL promotion that is not opted in is vetoed without the permission or a reason (no audit)', async () => {
    const h = harness([MANUAL_LINE]);
    await h.service.removeAppliedPromotion('sale', 'cashier', MANUAL_LINE.id);
    expect(h.sale.vetoedPromotionIds).toEqual([MANUAL_LINE.id]);
    expect(h.audits).toEqual([]);
  });

  it('keeps the draft guards (not found / not draft / foreign owner) before any permission check', async () => {
    const h = harness();
    await expect(
      h.service.removeAppliedPromotion('sale', 'someone-else', AUTO_ORDER.id),
    ).rejects.toMatchObject({ code: 'SALE_UPDATE_FORBIDDEN' });
    h.saleRepo.findById.mockResolvedValueOnce(null);
    await expect(
      h.service.removeAppliedPromotion('sale', 'cashier', AUTO_ORDER.id),
    ).rejects.toMatchObject({ code: 'SALE_NOT_FOUND' });
  });
});

describe('SalesService — re-applying an excluded promotion (T2, S4)', () => {
  async function excluded() {
    const h = harness();
    await h.service.removeAppliedPromotion(
      'sale',
      'cashier',
      AUTO_ORDER.id,
      ALLOWED,
    );
    h.engine.evaluate.mockClear();
    h.saleRepo.save.mockClear();
    h.savedInTransaction.length = 0;
    return h;
  }

  it('without the permission → 403, veto kept', async () => {
    const h = await excluded();
    await expect(
      h.service.restoreExcludedPromotion('sale', 'cashier', AUTO_ORDER.id, {
        canExcludeAutomatic: false,
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_PERMISSIONS' });
    expect(h.sale.vetoedPromotionIds).toEqual([AUTO_ORDER.id]);
  });

  it('removes the veto before the recompute, the promotion is back, RESTORED audit (reason optional)', async () => {
    const h = await excluded();
    const result = await h.service.restoreExcludedPromotion(
      'sale',
      'cashier',
      AUTO_ORDER.id,
      { canExcludeAutomatic: true },
    );
    expect(h.engine.evaluate.mock.calls[0][0].vetoedPromotionIds).toEqual([]);
    expect(result.appliedOrderPromotion).toMatchObject({
      promotionId: AUTO_ORDER.id,
    });
    expect(result.excludedPromotions).toEqual([]);
    expect(h.savedInTransaction).toEqual([true]);
    expect(h.audits[1]).toEqual({
      tenantId: 't1',
      saleId: 'sale',
      promotionId: AUTO_ORDER.id,
      promotionTitle: 'Regalo de bienvenida',
      scope: 'ORDER',
      action: 'RESTORED',
      actorUserId: 'cashier',
      reason: null,
      createdAt: expect.any(Date) as Date,
    });
  });

  it('stores the optional reason on the RESTORED row', async () => {
    const h = await excluded();
    await h.service.restoreExcludedPromotion('sale', 'cashier', AUTO_ORDER.id, {
      canExcludeAutomatic: true,
      reason: ' Sí aplica ',
    });
    expect(h.audits[1]).toMatchObject({ reason: 'Sí aplica' });
  });

  it('comes back only if still eligible: the engine decides', async () => {
    const h = await excluded();
    h.engine.evaluate.mockResolvedValueOnce({
      lines: [],
      order: null,
      availableManualPromotions: [],
      targetableManualPromotionIds: [],
      promotionCapacityDemands: [],
      capacityExcludedPromotionIds: [],
    } as never);
    const result = await h.service.restoreExcludedPromotion(
      'sale',
      'cashier',
      AUTO_ORDER.id,
      { canExcludeAutomatic: true },
    );
    expect(result.appliedOrderPromotion).toBeNull();
    expect(result.excludedPromotions).toEqual([]);
  });

  it('not excluded → idempotent no-op: no save, no audit', async () => {
    const h = harness();
    const result = await h.service.restoreExcludedPromotion(
      'sale',
      'cashier',
      AUTO_LINE.id,
      { canExcludeAutomatic: true },
    );
    expect(result.id).toBe('sale');
    expect(h.saleRepo.save).not.toHaveBeenCalled();
    expect(h.audits).toEqual([]);
  });

  it('a deleted promotion can still be restored (audit title/scope null)', async () => {
    const h = harness([]);
    h.sale.addVetoedPromotion('gone');
    await h.service.restoreExcludedPromotion('sale', 'cashier', 'gone', {
      canExcludeAutomatic: true,
    });
    expect(h.sale.vetoedPromotionIds).toEqual([]);
    expect(h.audits[0]).toMatchObject({
      promotionId: 'gone',
      promotionTitle: null,
      scope: null,
      action: 'RESTORED',
    });
  });
});
