/**
 * audit-decisions-r2 T9 / S14 — unit test of the root-row mapping written by
 * `PrismaQuotationRepository.save`: the `subtotalCents` / `discountCents` /
 * `totalCents` columns carry the aggregate's `recomputeTotals()` (the same
 * numbers the API returns), on insert AND on update. Before the fix they
 * were the stale constructor defaults (always 0).
 *
 * The Prisma client is a hand-rolled double: only the calls `save` makes.
 */
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { Quotation } from '../domain/quotation.entity';
import { PrismaQuotationRepository } from './prisma-quotation.repository';

const TENANT = 'tenant-1';

function fakeTenantPrisma(existingRoot: { status: string } | null) {
  const writes = {
    create: jest.fn().mockResolvedValue(undefined),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const noop = () => jest.fn().mockResolvedValue({ count: 0 });
  const client = {
    $queryRaw: jest.fn((strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('quotation_folio_counters')) {
        return Promise.resolve([{ lastNumber: 1 }]);
      }
      return Promise.resolve(
        existingRoot ? [{ ...existingRoot, convertedSaleId: null }] : [],
      );
    }),
    quotation: {
      create: writes.create,
      updateMany: writes.updateMany,
      findFirst: jest.fn().mockResolvedValue(null),
    },
    quotationItem: { deleteMany: noop(), createMany: noop() },
    quotationPromotionVeto: { deleteMany: noop(), createMany: noop() },
    quotationPromotionOptIn: { deleteMany: noop(), createMany: noop() },
    quotationPromotionApplied: { upsert: noop(), deleteMany: noop() },
  };
  // SAFETY: the repository only uses these three TenantPrismaService methods.
  const tenantPrisma = {
    getClient: () => client,
    getTenantId: () => TENANT,
    runInTransaction: <T>(work: () => Promise<T>) => work(),
  } as unknown as TenantPrismaService;
  return { tenantPrisma, writes };
}

function pricedDraft(): Quotation {
  const q = Quotation.create({ id: 'q-1', sellerUserId: 'seller-1' });
  q.addItem({
    id: 'item-1',
    quotationId: 'q-1',
    productId: 'prod-1',
    variantId: null,
    productName: 'Croquetas',
    variantName: null,
    quantity: 3,
    unitPriceCents: 2000,
    unitPriceCurrency: 'MXN',
  });
  q.applyItemDiscount('item-1', {
    type: 'percentage',
    percent: 10,
    promotionId: 'promo-10',
  });
  q.setAppliedOrderPromotion({
    promotionId: 'promo-order',
    discountType: 'amount',
    discountValue: 400,
    discountAmountCents: 400,
    discountTitle: null,
  });
  return q;
}

describe('PrismaQuotationRepository.save — persisted root totals (T9 / S14)', () => {
  // gross 3 × 2000 = 6000; net 3 × 1800 = 5400; order −400 → 5000.
  const EXPECTED = {
    subtotalCents: 6000,
    discountCents: 1000,
    totalCents: 5000,
  };

  it('inserts the totals the API returns (recomputeTotals)', async () => {
    const { tenantPrisma, writes } = fakeTenantPrisma(null);
    const q = pricedDraft();

    await new PrismaQuotationRepository(tenantPrisma).save(q);

    expect(q.recomputeTotals()).toEqual(EXPECTED);
    expect(writes.create).toHaveBeenCalledTimes(1);
    const data = writes.create.mock.calls[0][0].data;
    expect({
      subtotalCents: data.subtotalCents,
      discountCents: data.discountCents,
      totalCents: data.totalCents,
    }).toEqual(EXPECTED);
  });

  it('updates the totals on a later save after a line edit', async () => {
    const { tenantPrisma, writes } = fakeTenantPrisma({ status: 'DRAFT' });
    const q = pricedDraft();
    q.updateItemQuantity('item-1', 5);

    await new PrismaQuotationRepository(tenantPrisma).save(q);

    expect(writes.updateMany).toHaveBeenCalledTimes(1);
    const data = writes.updateMany.mock.calls[0][0].data;
    // quantity change keeps the per-unit discount: gross 10000, net 9000, −400.
    expect({
      subtotalCents: data.subtotalCents,
      discountCents: data.discountCents,
      totalCents: data.totalCents,
    }).toEqual({ subtotalCents: 10000, discountCents: 1400, totalCents: 8600 });
    expect(data.totalCents).toBe(q.toResponse().totalCents);
  });
});
