/**
 * QuotationsService — audit fixes 2026-12-05 (odd/tasks/audit-fixes-backend.md
 * W2, decisions D16–D19 + findings COT-05/06/14).
 *
 *   - COT-06  applied promotion titles resolved from the promotion when the
 *             reloaded line has none (never the raw id).
 *   - COT-14  a DRAFT read re-evaluates prices / promotions and self-heals
 *             the persisted draft when an ended / rescheduled promotion (or a
 *             price change) makes it stale; SENT and other terminal statuses
 *             are a frozen price promise and are never recomputed.
 *   - COT-14  send() recomputes before rendering, so a stale discount never
 *             reaches the customer's PDF.
 *   - D16     promotions the POS applies but a quotation cannot carry yet
 *             (BUY_X_GET_Y / ADVANCED whole-line rewards and ORDER_DISCOUNT)
 *             are surfaced as `promotionNotices` with their saving.
 *   - D18     a promotion excluded because its capacity is short is surfaced
 *             as a `PROMOTION_CAPACITY_INSUFFICIENT` notice with the
 *             remaining units.
 *   - D17     a manual price lowering a line more than the sucursal threshold
 *             needs a manager approval (reason + PIN) at quoting time.
 *   - COT-05  send() answers the full quotation (+ `sentTo`).
 */
import { randomUUID } from 'node:crypto';
import { QuotationsService } from './quotations.service';
import { Quotation } from '../domain/quotation.entity';
import type { IQuotationRepository } from '../domain/quotation.repository';
import type { IPosEvaluatePromotionsUseCase } from '../../promotions/application/ports/pos-evaluate-promotions.port';
import type { ManagerApprovalPort } from '../../pos-settings/application/manager-approval.port';
import { QuotationNotDraftError } from '../domain/quotation.errors';

const SELLER = 'seller-1';
const TENANT = 'tenant-1';

const item = (overrides: Record<string, unknown> = {}) => ({
  id: 'item-1',
  quotationId: 'q-1',
  productId: 'prod-1',
  variantId: null,
  productName: 'Peine',
  variantName: null,
  quantity: 2,
  unitPriceCents: 6900,
  unitPriceCurrency: 'MXN',
  priceSource: 'PRICE_LIST',
  ...overrides,
});

const quotation = (overrides: Record<string, unknown> = {}) =>
  Quotation.fromPersistence({
    id: randomUUID(),
    sellerUserId: SELLER,
    customerId: null,
    globalPriceListId: null,
    priceListExplicitlySet: false,
    status: 'DRAFT',
    expiresAt: null,
    cancelReason: null,
    canceledAt: null,
    subtotalCents: 0,
    discountCents: 0,
    totalCents: 0,
    manuallyEnded: false,
    items: [],
    vetoedPromotionIds: [],
    optedInManualPromotionIds: [],
    folio: 'C-202612-000001',
    createdAt: new Date('2026-12-05T15:00:00.000Z'),
    updatedAt: new Date('2026-12-05T15:00:00.000Z'),
    ...overrides,
  } as never);

/** A DRAFT whose Peine line still carries a 20% promo discount (−1380/u). */
const staleDraft = () =>
  quotation({
    items: [
      item({
        unitPriceCents: 5520,
        discountType: 'percentage',
        discountValue: 20,
        discountAmountCents: 1380,
        promotionId: 'promo-20',
      }),
    ],
  });

function setup(
  options: {
    q?: Quotation;
    engineResult?: Record<string, unknown>;
    promotions?: Array<Record<string, unknown>>;
    priceCents?: number;
    managerApproval?: ManagerApprovalPort;
  } = {},
) {
  let current = options.q ?? quotation();
  const repo = {
    findById: jest.fn(async (id: string) =>
      id === current.id ? current : null,
    ),
    save: jest.fn(async (q: Quotation) => {
      current = q;
      return q;
    }),
    findAll: jest.fn(),
    delete: jest.fn(),
  } as unknown as jest.Mocked<IQuotationRepository>;
  const promotionFindMany = jest.fn(
    async (args: { where: { id: { in: string[] } } }) =>
      (options.promotions ?? []).filter((p) =>
        args.where.id.in.includes(p.id as string),
      ),
  );
  const client = {
    customer: { findUnique: jest.fn(async () => null) },
    globalPriceList: {
      findFirst: jest.fn(async () => ({ id: 'gpl-publico' })),
      findUnique: jest.fn(async () => null),
    },
    promotion: {
      findUnique: jest.fn(async () => ({ id: 'any', method: 'MANUAL' })),
      findMany: promotionFindMany,
    },
    user: { findUnique: jest.fn(async () => null) },
    sale: { findMany: jest.fn(async () => []) },
    // audit-fixes D17 (W3b2) — the quotation manual price audit table.
    quotationManualPriceAudit: { create: jest.fn(async () => ({})) },
  };
  const tenantPrisma = {
    getClient: jest.fn(() => client),
    getTenantId: jest.fn(() => TENANT),
    runInTransaction: jest.fn(async (work: () => Promise<unknown>) => work()),
  };
  const productsService = {
    getProductInfoForSale: jest.fn(async () => ({
      productId: 'prod-1',
      variantId: null,
      ivaRate: 'IVA_16',
      chargeProductTaxes: true,
    })),
    batchResolvePriceMap: jest.fn(
      async (
        inputs: Array<{
          productId: string;
          variantId: string | null;
          priceListId: string;
          quantity: number;
        }>,
      ) => {
        const map = new Map<string, Map<number, number>>();
        if (options.priceCents === undefined) return map;
        for (const input of inputs) {
          map.set(
            `${input.productId}::${input.variantId ?? ''}::${input.priceListId}`,
            new Map([[input.quantity, options.priceCents]]),
          );
        }
        return map;
      },
    ),
    resolvePriceListGlobalIds: jest.fn(async () => new Map()),
    resolveProductCategoryBrandIds: jest.fn(async () => new Map()),
  };
  const engine = {
    evaluate: jest.fn(
      async (input: { optedInManualPromotionIds: string[] }) => ({
        lines: [],
        order: null,
        availableManualPromotions: [],
        targetableManualPromotionIds: [...input.optedInManualPromotionIds],
        promotionCapacityDemands: [],
        capacityExcludedPromotionIds: [],
        ...options.engineResult,
      }),
    ),
  } as unknown as jest.Mocked<IPosEvaluatePromotionsUseCase>;
  const mailer = { send: jest.fn(async () => undefined) };
  const pdfService = {
    renderQuotationPdfToBuffer: jest.fn(async () => Buffer.from('%PDF')),
  };
  const service = new QuotationsService(
    repo,
    tenantPrisma as never,
    productsService as never,
    engine,
    mailer as never,
    pdfService as never,
    options.managerApproval,
  );
  return {
    service,
    repo,
    engine,
    pdfService,
    promotionFindMany,
    auditCreate: client.quotationManualPriceAudit.create,
    tenantPrisma,
    get current() {
      return current;
    },
  };
}

describe('QuotationsService — audit fixes (D16–D19, COT-05/06/14)', () => {
  describe('COT-06 — applied promotion titles', () => {
    it('resolves the promotion title for a reloaded line (never the raw id)', async () => {
      const sent = quotation({
        status: 'SENT',
        items: [
          item({
            unitPriceCents: 5520,
            discountType: 'percentage',
            discountValue: 20,
            discountAmountCents: 1380,
            promotionId: 'promo-20',
          }),
        ],
      });
      const { service } = setup({
        q: sent,
        promotions: [{ id: 'promo-20', title: 'Audit Promo Producto 20%' }],
      });

      const wire = await service.findOne(sent.id);

      expect(wire.appliedPromotions).toEqual([
        {
          promotionId: 'promo-20',
          title: 'Audit Promo Producto 20%',
          discountCents: 2760,
        },
      ]);
      expect(wire.items[0].discountTitle).toBe('Audit Promo Producto 20%');
      expect(wire.items[0].lineDiscountCents).toBe(2760);
    });
  });

  describe('COT-14 — a DRAFT read re-evaluates and self-heals', () => {
    it('drops a promotion that no longer applies, persists it and flags pricingRefreshed', async () => {
      const ctx = setup({ q: staleDraft() });

      const wire = await ctx.service.findOne(ctx.current.id);

      expect(ctx.engine.evaluate).toHaveBeenCalledTimes(1);
      expect(ctx.repo.save).toHaveBeenCalledTimes(1);
      expect(wire.pricingRefreshed).toBe(true);
      expect(wire.items[0]).toMatchObject({
        unitPriceCents: 6900,
        discountAmountCents: 0,
        promotionId: null,
      });
      expect(wire.appliedPromotions).toEqual([]);
      expect(wire.totalCents).toBe(13800);
    });

    it('does not write when nothing changed', async () => {
      const ctx = setup({
        q: staleDraft(),
        engineResult: {
          lines: [
            {
              itemId: 'item-1',
              promotionId: 'promo-20',
              discountType: 'percentage',
              discountValue: 20,
              discountTitle: 'Audit Promo Producto 20%',
            },
          ],
        },
      });

      const wire = await ctx.service.findOne(ctx.current.id);

      expect(ctx.repo.save).not.toHaveBeenCalled();
      expect(wire.pricingRefreshed).toBe(false);
      expect(wire.items[0].discountAmountCents).toBe(1380);
    });

    it('never recomputes a SENT quotation (frozen price promise)', async () => {
      const sent = quotation({
        status: 'SENT',
        items: staleDraft().items.map((i) => ({
          ...i.toResponse(),
          discountAmountCents: i.discountAmountCents,
        })),
      });
      const ctx = setup({ q: sent });

      const wire = await ctx.service.findOne(sent.id);

      expect(ctx.engine.evaluate).not.toHaveBeenCalled();
      expect(ctx.repo.save).not.toHaveBeenCalled();
      expect(wire.pricingRefreshed).toBe(false);
      expect(wire.items[0].discountAmountCents).toBe(1380);
    });

    it('answers the committed state when a concurrent conversion wins the self-heal save', async () => {
      const ctx = setup({ q: staleDraft() });
      (ctx.repo.save as jest.Mock).mockRejectedValueOnce(
        new QuotationNotDraftError('CONVERTED_TO_SALE'),
      );
      const converted = quotation({
        id: ctx.current.id,
        status: 'CONVERTED_TO_SALE',
        convertedSaleId: 'sale-1',
      });
      (ctx.repo.findById as jest.Mock)
        .mockResolvedValueOnce(staleDraft())
        .mockResolvedValueOnce(converted);

      const wire = await ctx.service.findOne(converted.id);

      expect(wire.status).toBe('CONVERTED_TO_SALE');
      expect(wire.pricingRefreshed).toBe(false);
    });

    it('send() recomputes before rendering: the PDF never carries an ended promotion', async () => {
      const ctx = setup({ q: staleDraft() });

      await ctx.service.send(ctx.current.id, false);

      const rendered = (
        ctx.pdfService.renderQuotationPdfToBuffer.mock.calls as unknown[][]
      )[0][0] as {
        items: Array<{ discountAmountCents: number }>;
        totalCents: number;
      };
      expect(rendered.items[0].discountAmountCents).toBe(0);
      expect(rendered.totalCents).toBe(13800);
      expect(ctx.current.status).toBe('SENT');
      expect(ctx.current.items[0].promotionId).toBeNull();
    });
  });

  describe('COT-05 — send() answers the full quotation', () => {
    it('returns the whole wire quotation plus sentTo', async () => {
      const ctx = setup({ q: staleDraft() });

      const result = await ctx.service.send(ctx.current.id, false);

      expect(result).toMatchObject({
        id: ctx.current.id,
        folio: 'C-202612-000001',
        status: 'SENT',
        effectiveStatus: 'SENT',
        sentTo: null,
        totalCents: 13800,
      });
      expect(result.items).toHaveLength(1);
      // audit-fixes COT-16 — the send instant is stamped and answered.
      expect(result.sentAt).toBeInstanceOf(Date);
      expect(ctx.current.sentAt).toEqual(result.sentAt);
    });
  });

  describe('D16 — the quotation applies ADVANCED / BUY_X_GET_Y / ORDER promotions like the POS', () => {
    it('applies the ADVANCED reward on the line and the ORDER promotion on the total; no NOT_QUOTABLE notice', async () => {
      const ctx = setup({
        q: quotation({ items: [item()] }),
        engineResult: {
          lines: [
            {
              kind: 'advanced',
              itemId: 'item-1',
              promotionId: 'promo-adv',
              discountTitle: 'Plato → Premios 50%',
              lineDiscountCents: 3950,
              perUnitRewardCents: 3950,
              discountedUnitCount: 1,
              getDiscountPercent: 50,
            },
          ],
          order: {
            promotionId: 'promo-order',
            discountType: 'amount',
            discountValue: 5000,
            discountTitle: '$50 desde $300',
            discountAmountCents: 5000,
          },
        },
      });

      const wire = await ctx.service.findOne(ctx.current.id);

      expect(wire.promotionNotices).toEqual([]);
      // 2 × 6900 = 13800 − 3950 (reward) − 5000 (order) = 4850
      expect(wire.subtotalCents).toBe(13800);
      expect(wire.discountCents).toBe(8950);
      expect(wire.totalCents).toBe(4850);
      expect(wire.items[0]).toMatchObject({
        unitPriceCents: 6900,
        discountAmountCents: 3950,
        lineDiscountCents: 3950,
        subtotalCents: 9850,
        rewardKind: 'ADVANCED',
        rewardDiscountPercent: 50,
        rewardUnitCount: 1,
        promotionId: 'promo-adv',
      });
      expect(wire.appliedOrderPromotion).toEqual({
        promotionId: 'promo-order',
        discountType: 'amount',
        discountValue: 5000,
        discountAmountCents: 5000,
        discountTitle: '$50 desde $300',
      });
      expect(wire.appliedPromotions).toEqual([
        {
          promotionId: 'promo-adv',
          title: 'Plato → Premios 50%',
          discountCents: 3950,
        },
        {
          promotionId: 'promo-order',
          title: '$50 desde $300',
          discountCents: 5000,
        },
      ]);
      // The draft changed on read (COT-14): persisted with the promotions.
      expect(wire.pricingRefreshed).toBe(true);
      expect(ctx.current.appliedOrderPromotion?.promotionId).toBe(
        'promo-order',
      );
    });

    it('drops the ORDER promotion when the engine no longer applies it', async () => {
      const q = quotation({
        items: [item()],
        appliedOrderPromotion: {
          promotionId: 'promo-order',
          discountType: 'amount',
          discountValue: 5000,
          discountAmountCents: 5000,
          discountTitle: '$50 desde $300',
        },
      });
      const ctx = setup({ q });
      const wire = await ctx.service.findOne(q.id);
      expect(wire.appliedOrderPromotion).toBeNull();
      expect(wire.totalCents).toBe(13800);
      expect(wire.pricingRefreshed).toBe(true);
    });

    it('is empty on a SENT quotation (not re-evaluated) and keeps its frozen order promotion', async () => {
      const sent = quotation({
        status: 'SENT',
        items: [item()],
        appliedOrderPromotion: {
          promotionId: 'promo-order',
          discountType: 'amount',
          discountValue: 5000,
          discountAmountCents: 5000,
          discountTitle: '$50 desde $300',
        },
      });
      const { service } = setup({ q: sent });
      const wire = await service.findOne(sent.id);
      expect(wire.promotionNotices).toEqual([]);
      expect(wire.totalCents).toBe(8800);
    });
  });

  describe('D18 — promotion capacity short', () => {
    it('applies the discount to the units left and warns (PROMOTION_CAPACITY_PARTIAL)', async () => {
      const ctx = setup({
        q: quotation({ items: [item({ quantity: 5 })] }),
        engineResult: {
          lines: [
            {
              kind: 'capped',
              itemId: 'item-1',
              promotionId: 'promo-cap',
              discountTitle: 'Audit Promo Producto 20%',
              discountType: 'percentage',
              discountValue: 20,
              perUnitDiscountCents: 1380,
              discountedUnitCount: 3,
              lineDiscountCents: 4140,
              cappedUnits: 2,
            },
          ],
          cappedPromotions: [
            {
              promotionId: 'promo-cap',
              title: 'Audit Promo Producto 20%',
              remainingUnits: 3,
              requestedUnits: 5,
              appliedUnits: 3,
            },
          ],
        },
      });

      const wire = await ctx.service.updateItemQuantity(
        ctx.current.id,
        'item-1',
        { quantity: 5 },
      );

      expect(wire.promotionNotices).toEqual([
        {
          code: 'PROMOTION_CAPACITY_PARTIAL',
          promotionId: 'promo-cap',
          title: 'Audit Promo Producto 20%',
          kind: 'PRODUCT_DISCOUNT',
          discountCents: 4140,
          remainingUnits: 3,
          requestedUnits: 5,
          appliedUnits: 3,
        },
      ]);
      expect(wire.items[0]).toMatchObject({
        unitPriceCents: 6900,
        rewardKind: 'CAPPED_DISCOUNT',
        rewardDiscountPercent: 20,
        rewardUnitCount: 3,
        cappedUnits: 2,
        lineDiscountCents: 4140,
        subtotalCents: 30360,
      });
      expect(wire.totalCents).toBe(30360);
    });

    it('reports a capacity-excluded promotion with the remaining units', async () => {
      const ctx = setup({
        q: quotation({ items: [item({ quantity: 5 })] }),
        engineResult: {
          capacityExcludedPromotionIds: ['promo-cap'],
          capacityExcludedPromotions: [
            {
              promotionId: 'promo-cap',
              title: 'Audit Promo Producto 20%',
              remainingUnits: 0,
            },
          ],
        },
      });

      const wire = await ctx.service.updateItemQuantity(
        ctx.current.id,
        'item-1',
        { quantity: 5 },
      );

      expect(wire.promotionNotices).toEqual([
        {
          code: 'PROMOTION_CAPACITY_INSUFFICIENT',
          promotionId: 'promo-cap',
          title: 'Audit Promo Producto 20%',
          kind: null,
          discountCents: null,
          remainingUnits: 0,
          requestedUnits: null,
          appliedUnits: null,
        },
      ]);
    });
  });

  describe('D17 — manual price above the sucursal threshold needs a manager approval', () => {
    const approvalPort = (threshold: number | null) =>
      ({
        thresholdPercent: jest.fn(async () => threshold),
        verify: jest.fn(async () => undefined),
      }) as unknown as jest.Mocked<ManagerApprovalPort>;

    const draftWithPelota = () =>
      quotation({
        items: [
          item({ productName: 'Pelota', quantity: 1, unitPriceCents: 16900 }),
        ],
      });

    it('rejects an 11.24% reduction over a 10% threshold with APPROVAL_REQUIRED (nothing saved)', async () => {
      const port = approvalPort(10);
      const ctx = setup({
        q: draftWithPelota(),
        priceCents: 16900,
        managerApproval: port,
      });

      await expect(
        ctx.service.overrideItemPrice(
          ctx.current.id,
          'item-1',
          { unitPriceCents: 15000 },
          'user-cashier',
        ),
      ).rejects.toMatchObject({
        code: 'APPROVAL_REQUIRED',
        details: expect.objectContaining({
          requestedReductionPercent: 11.24,
          thresholdPercent: 10,
          referencePriceCents: 16900,
          kind: 'PRICE_OVERRIDE',
          itemId: 'item-1',
          itemIds: ['item-1'],
        }),
      });
      expect(port.verify).not.toHaveBeenCalled();
      expect(ctx.repo.save).not.toHaveBeenCalled();
    });

    it('requires a reason before checking any PIN', async () => {
      const port = approvalPort(10);
      const ctx = setup({
        q: draftWithPelota(),
        priceCents: 16900,
        managerApproval: port,
      });

      await expect(
        ctx.service.overrideItemPrice(
          ctx.current.id,
          'item-1',
          {
            unitPriceCents: 15000,
            approval: { approverUserId: 'mgr-1', pin: '1234' },
          },
          'user-cashier',
        ),
      ).rejects.toMatchObject({ code: 'APPROVAL_REASON_REQUIRED' });
      expect(port.verify).not.toHaveBeenCalled();
    });

    it('verifies the approver PIN, then applies the price', async () => {
      const port = approvalPort(10);
      const ctx = setup({
        q: draftWithPelota(),
        priceCents: 16900,
        managerApproval: port,
      });

      const wire = await ctx.service.overrideItemPrice(
        ctx.current.id,
        'item-1',
        {
          unitPriceCents: 15000,
          reason: 'Cliente mayorista',
          approval: { approverUserId: 'mgr-1', pin: '1234' },
        },
        'user-cashier',
      );

      expect(port.verify).toHaveBeenCalledWith({
        tenantId: TENANT,
        approverUserId: 'mgr-1',
        pin: '1234',
      });
      expect(wire.items[0]).toMatchObject({
        unitPriceCents: 15000,
        priceSource: 'CUSTOM',
      });
      // W3b2 — the approval is a row of quotation_manual_price_audits,
      // written in the same transaction as the price.
      expect(ctx.auditCreate).toHaveBeenCalledTimes(1);
      expect(ctx.auditCreate).toHaveBeenCalledWith({
        data: {
          tenantId: TENANT,
          quotationId: ctx.current.id,
          quotationItemId: 'item-1',
          kind: 'PRICE_OVERRIDE',
          actorUserId: 'user-cashier',
          approverUserId: 'mgr-1',
          reason: 'Cliente mayorista',
          beforeUnitPriceCents: 16900,
          afterUnitPriceCents: 15000,
          referencePriceCents: 16900,
          reductionPercent: 11.24,
          thresholdPercent: 10,
          approvalRequired: true,
        },
      });
      expect(ctx.tenantPrisma.runInTransaction).toHaveBeenCalled();
    });

    it('audits a change within the threshold too (no approver), like the POS', async () => {
      const port = approvalPort(10);
      const ctx = setup({
        q: draftWithPelota(),
        priceCents: 16900,
        managerApproval: port,
      });

      await ctx.service.overrideItemPrice(
        ctx.current.id,
        'item-1',
        { unitPriceCents: 16000, reason: 'Redondeo' },
        'user-cashier',
      );

      expect(ctx.auditCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          quotationItemId: 'item-1',
          kind: 'PRICE_OVERRIDE',
          actorUserId: 'user-cashier',
          approverUserId: null,
          reason: 'Redondeo',
          beforeUnitPriceCents: 16900,
          afterUnitPriceCents: 16000,
          approvalRequired: false,
        }),
      });
    });

    it('propagates a wrong PIN and saves nothing', async () => {
      const port = approvalPort(10);
      port.verify.mockRejectedValueOnce(
        Object.assign(new Error('APPROVAL_PIN_INVALID'), {
          code: 'APPROVAL_PIN_INVALID',
        }),
      );
      const ctx = setup({
        q: draftWithPelota(),
        priceCents: 16900,
        managerApproval: port,
      });

      await expect(
        ctx.service.overrideItemPrice(
          ctx.current.id,
          'item-1',
          {
            unitPriceCents: 15000,
            reason: 'Cliente mayorista',
            approval: { approverUserId: 'mgr-1', pin: '0000' },
          },
          'user-cashier',
        ),
      ).rejects.toMatchObject({ code: 'APPROVAL_PIN_INVALID' });
      expect(ctx.repo.save).not.toHaveBeenCalled();
      expect(ctx.auditCreate).not.toHaveBeenCalled();
    });

    it('within the threshold (or no threshold, or a price increase) needs no approval', async () => {
      for (const [threshold, price] of [
        [10, 15300],
        [null, 1000],
        [10, 20000],
      ] as const) {
        const port = approvalPort(threshold);
        const ctx = setup({
          q: draftWithPelota(),
          priceCents: 16900,
          managerApproval: port,
        });
        const wire = await ctx.service.overrideItemPrice(
          ctx.current.id,
          'item-1',
          { unitPriceCents: price },
          'user-cashier',
        );
        expect(wire.items[0].unitPriceCents).toBe(price);
        expect(port.verify).not.toHaveBeenCalled();
      }
    });
  });

  describe('COT-04 — a date-only expiry is the end of that local day', () => {
    it('stores «2026-12-20» as 2026-12-20 23:59:59.999 America/Mexico_City', async () => {
      const ctx = setup({ q: quotation() });

      const wire = await ctx.service.setExpiry(ctx.current.id, {
        expiresAt: '2026-12-20',
      });

      expect(new Date(wire.expiresAt as Date).toISOString()).toBe(
        '2026-12-21T05:59:59.999Z',
      );
    });
  });
});
