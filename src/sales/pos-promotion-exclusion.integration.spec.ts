/**
 * pos-manager-approval / T2 (S4) — PostgreSQL integration of removing an
 * AUTOMATIC promotion from a POS draft and re-applying it, with the REAL
 * PrismaSaleRepository, ProductsService price resolver and promotion engine.
 *
 * - The exclusion persists actor + reason + time on `sale_promotion_vetoes`
 *   and an EXCLUDED row on `sale_promotion_exclusion_audits`.
 * - It survives recomputes and a customer change ("Sigue quitada") without
 *   rewriting the veto row.
 * - Draft reads (single + list) expose `excludedPromotions`.
 * - Restore drops the veto (RESTORED audit); the promotion is back only when
 *   still eligible.
 * - The manual opt-out keeps working without permission or reason; legacy
 *   vetoes (no actor/reason) are listed with null fields and kept on save.
 *
 * Every test owns a fresh tenant (no truncation of shared rows).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { ClsService } from 'nestjs-cls';

import type { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import { PrismaSaleRepository } from './infrastructure/prisma-sale.repository';
import { SalesService } from './sales.service';
import { ProductsService } from '../products/products.service';
import { PrismaPromotionRepository } from '../promotions/infrastructure/prisma-promotion.repository';
import { PosEvaluatePromotionsUseCase } from '../promotions/application/pos-evaluate-promotions.use-case';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

const ALLOWED = { reason: 'Cliente no aplica', canExcludeAutomatic: true };

describeDb('POS promotion exclusions on drafts (PostgreSQL)', () => {
  let db: PrismaClient;
  let cls: ClsService<TenantClsStore>;
  let sales: SalesService;
  let saleRepo: PrismaSaleRepository;
  let publicListId: string;
  const ownedTenants: string[] = [];
  const ownedUsers: string[] = [];
  const ownedGlobalLists: string[] = [];

  beforeAll(async () => {
    normalizeTestDatabaseUrl(
      process.env.DATABASE_URL,
      '[pos-promotion-exclusion]',
    );
    db = new PrismaClient();
    cls = new ClsService<TenantClsStore>(new AsyncLocalStorage());
    const prisma = db as unknown as PrismaService;
    const tenantPrisma = new TenantPrismaService(prisma, cls);
    const products = new ProductsService(
      undefined as never,
      prisma,
      undefined as never,
      tenantPrisma,
      undefined as never,
      { expiredLotQuantity: () => Promise.resolve(0) } as never,
    );
    saleRepo = new PrismaSaleRepository(tenantPrisma);
    sales = new SalesService(
      saleRepo,
      products,
      { emit: () => true } as never,
      undefined as never,
      tenantPrisma,
      undefined,
      new PosEvaluatePromotionsUseCase(
        new PrismaPromotionRepository(tenantPrisma),
      ),
      undefined as never,
      undefined as never,
    );

    const existingDefault = await db.globalPriceList.findFirst({
      where: { isDefault: true },
    });
    if (existingDefault) {
      publicListId = existingDefault.id;
    } else {
      const created = await db.globalPriceList.create({
        data: { name: `PUBLICO-exclusion-${randomUUID()}`, isDefault: true },
      });
      ownedGlobalLists.push(created.id);
      publicListId = created.id;
    }
  });

  afterAll(async () => {
    await db.tenant.deleteMany({ where: { id: { in: ownedTenants } } });
    await db.user.deleteMany({ where: { id: { in: ownedUsers } } });
    await db.globalPriceList.deleteMany({
      where: { id: { in: ownedGlobalLists } },
    });
    await db.$disconnect();
  });

  async function fixture() {
    const tenantId = randomUUID();
    ownedTenants.push(tenantId);
    await db.tenant.create({
      data: { id: tenantId, name: 'POS exclusion proof', slug: tenantId },
    });
    const cashierId = randomUUID();
    ownedUsers.push(cashierId);
    await db.user.create({
      data: {
        id: cashierId,
        name: 'Gerente Ana',
        email: `${cashierId}@pos-exclusion.invalid`,
        hashedPassword: 'not-a-login-hash',
      },
    });
    const product = async (publicCents: number) => {
      const row = await db.product.create({
        data: { tenantId, name: 'Croqueta', sellInPos: true, useStock: false },
      });
      await db.priceList.create({
        data: {
          tenantId,
          productId: row.id,
          globalPriceListId: publicListId,
          priceCents: publicCents,
        },
      });
      return row.id;
    };
    const orderPromo = (title: string, extra: Record<string, unknown> = {}) =>
      db.promotion.create({
        data: {
          tenantId,
          title,
          type: 'ORDER_DISCOUNT',
          method: 'AUTOMATIC',
          discountType: 'PERCENTAGE',
          discountValue: 5,
          ...extra,
        },
      });
    const linePromo = (productId: string, method: 'AUTOMATIC' | 'MANUAL') =>
      db.promotion.create({
        data: {
          tenantId,
          title: method === 'MANUAL' ? 'Cupón croqueta' : '10% en croquetas',
          type: 'PRODUCT_DISCOUNT',
          method,
          discountType: 'PERCENTAGE',
          discountValue: 10,
          appliesTo: 'PRODUCTS',
          targetItems: {
            create: { tenantId, targetType: 'PRODUCTS', targetId: productId },
          },
        },
      });
    const run = <T>(work: () => Promise<T>): Promise<T> =>
      cls.runWith({ tenantId, userId: cashierId, isSuperAdmin: false }, work);
    const draftWith = async (productId: string, quantity = 1) => {
      const saleId = randomUUID();
      await db.sale.create({
        data: { id: saleId, tenantId, userId: cashierId, status: 'DRAFT' },
      });
      await run(() =>
        sales.addItem(saleId, cashierId, {
          productId,
          variantId: null,
          quantity,
        } as never),
      );
      return saleId;
    };
    return {
      tenantId,
      cashierId,
      product,
      orderPromo,
      linePromo,
      run,
      draftWith,
    };
  }

  it('excludes an automatic ORDER promotion with actor + reason, audits it, and lists it on both draft reads', async () => {
    const f = await fixture();
    const croqueta = await f.product(10_000);
    const welcome = await f.orderPromo('Regalo de bienvenida');
    const saleId = await f.draftWith(croqueta);

    const before = await f.run(() => sales.getDraft(saleId, f.cashierId));
    expect(before.appliedOrderPromotion).toMatchObject({
      promotionId: welcome.id,
    });
    expect(before.excludedPromotions).toEqual([]);

    const removed = await f.run(() =>
      sales.removeAppliedPromotion(saleId, f.cashierId, welcome.id, {
        reason: '  Cliente no aplica  ',
        canExcludeAutomatic: true,
      }),
    );
    expect(removed.appliedOrderPromotion).toBeNull();
    expect(removed.totalCents).toBe(10_000);

    const veto = await db.salePromotionVeto.findUniqueOrThrow({
      where: { saleId_promotionId: { saleId, promotionId: welcome.id } },
    });
    expect(veto).toMatchObject({
      tenantId: f.tenantId,
      excludedByUserId: f.cashierId,
      reason: 'Cliente no aplica',
    });

    const expected = {
      promotionId: welcome.id,
      title: 'Regalo de bienvenida',
      scope: 'ORDER',
      excludedBy: { id: f.cashierId, name: 'Gerente Ana' },
      reason: 'Cliente no aplica',
      excludedAt: veto.createdAt,
    };
    const single = await f.run(() => sales.getDraft(saleId, f.cashierId));
    const [listed] = await f.run(() => sales.getUserDrafts(f.cashierId));
    expect(single.excludedPromotions).toEqual([expected]);
    expect(listed.excludedPromotions).toEqual([expected]);
    expect(removed.excludedPromotions).toEqual([expected]);

    const audits = await db.salePromotionExclusionAudit.findMany({
      where: { tenantId: f.tenantId, saleId },
    });
    expect(audits).toEqual([
      expect.objectContaining({
        promotionId: welcome.id,
        promotionTitle: 'Regalo de bienvenida',
        scope: 'ORDER',
        action: 'EXCLUDED',
        actorUserId: f.cashierId,
        reason: 'Cliente no aplica',
      }),
    ]);
  });

  it('stays excluded across recomputes and a customer change ("Sigue quitada"), veto row untouched', async () => {
    const f = await fixture();
    const croqueta = await f.product(10_000);
    const welcome = await f.orderPromo('Regalo de bienvenida', {
      customerScope: 'REGISTERED_ONLY',
    });
    const customer = await db.customer.create({
      data: { tenantId: f.tenantId, firstName: 'Rosa' },
    });
    const otherCustomer = await db.customer.create({
      data: { tenantId: f.tenantId, firstName: 'Luis' },
    });
    const saleId = await f.draftWith(croqueta);
    const assigned = await f.run(() =>
      sales.assignCustomer(saleId, f.cashierId, {
        customerId: customer.id,
      } as never),
    );
    expect(assigned!.appliedOrderPromotion).toMatchObject({
      promotionId: welcome.id,
    });

    await f.run(() =>
      sales.removeAppliedPromotion(saleId, f.cashierId, welcome.id, ALLOWED),
    );
    const vetoBefore = await db.salePromotionVeto.findUniqueOrThrow({
      where: { saleId_promotionId: { saleId, promotionId: welcome.id } },
    });

    // Recompute (more units) + customer change + customer clear.
    await f.run(() =>
      sales.addItem(saleId, f.cashierId, {
        productId: croqueta,
        variantId: null,
        quantity: 2,
      } as never),
    );
    const changed = await f.run(() =>
      sales.assignCustomer(saleId, f.cashierId, {
        customerId: otherCustomer.id,
      } as never),
    );
    expect(changed!.appliedOrderPromotion).toBeNull();
    await f.run(() => sales.clearCustomer(saleId, f.cashierId));
    const back = await f.run(() =>
      sales.assignCustomer(saleId, f.cashierId, {
        customerId: customer.id,
      } as never),
    );
    expect(back!.appliedOrderPromotion).toBeNull();
    expect(back!.excludedPromotions).toEqual([
      expect.objectContaining({
        promotionId: welcome.id,
        reason: 'Cliente no aplica',
      }),
    ]);

    const vetoAfter = await db.salePromotionVeto.findUniqueOrThrow({
      where: { saleId_promotionId: { saleId, promotionId: welcome.id } },
    });
    expect(vetoAfter).toEqual(vetoBefore); // same id, actor, reason, createdAt
  });

  it('excludes a LINE promotion and restores it (RESTORED audit, veto row gone)', async () => {
    const f = await fixture();
    const croqueta = await f.product(1_000);
    const promo = await f.linePromo(croqueta, 'AUTOMATIC');
    const saleId = await f.draftWith(croqueta, 2);

    const removed = await f.run(() =>
      sales.removeAppliedPromotion(saleId, f.cashierId, promo.id, ALLOWED),
    );
    expect(removed.items[0].promotionId).toBeNull();
    expect(removed.excludedPromotions).toEqual([
      expect.objectContaining({ promotionId: promo.id, scope: 'LINE' }),
    ]);

    const restored = await f.run(() =>
      sales.restoreExcludedPromotion(saleId, f.cashierId, promo.id, {
        canExcludeAutomatic: true,
        reason: 'Sí aplica',
      }),
    );
    expect(restored.items[0].promotionId).toBe(promo.id);
    expect(restored.excludedPromotions).toEqual([]);
    expect(await db.salePromotionVeto.count({ where: { saleId } })).toBe(0);
    const audits = await db.salePromotionExclusionAudit.findMany({
      where: { tenantId: f.tenantId, saleId },
      orderBy: { createdAt: 'asc' },
    });
    expect(audits.map((a) => [a.action, a.scope, a.reason])).toEqual([
      ['EXCLUDED', 'LINE', 'Cliente no aplica'],
      ['RESTORED', 'LINE', 'Sí aplica'],
    ]);
  });

  it('restore brings the promotion back only if it is still eligible', async () => {
    const f = await fixture();
    const croqueta = await f.product(10_000);
    const welcome = await f.orderPromo('Regalo de bienvenida');
    const saleId = await f.draftWith(croqueta);
    await f.run(() =>
      sales.removeAppliedPromotion(saleId, f.cashierId, welcome.id, ALLOWED),
    );
    await db.promotion.update({
      where: { id: welcome.id },
      data: { manuallyEnded: true, status: 'ENDED' },
    });

    const restored = await f.run(() =>
      sales.restoreExcludedPromotion(saleId, f.cashierId, welcome.id, {
        canExcludeAutomatic: true,
      }),
    );
    expect(restored.appliedOrderPromotion).toBeNull();
    expect(restored.excludedPromotions).toEqual([]);
    expect(await db.salePromotionVeto.count({ where: { saleId } })).toBe(0);
  });

  it('refusals (no permission / no reason) persist nothing', async () => {
    const f = await fixture();
    const croqueta = await f.product(10_000);
    const welcome = await f.orderPromo('Regalo de bienvenida');
    const saleId = await f.draftWith(croqueta);

    await expect(
      f.run(() =>
        sales.removeAppliedPromotion(saleId, f.cashierId, welcome.id, {
          reason: 'Cliente no aplica',
          canExcludeAutomatic: false,
        }),
      ),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_PERMISSIONS' });
    await expect(
      f.run(() =>
        sales.removeAppliedPromotion(saleId, f.cashierId, welcome.id, {
          canExcludeAutomatic: true,
        }),
      ),
    ).rejects.toMatchObject({ code: 'PROMOTION_EXCLUSION_REASON_REQUIRED' });

    expect(await db.salePromotionVeto.count({ where: { saleId } })).toBe(0);
    expect(
      await db.salePromotionExclusionAudit.count({ where: { saleId } }),
    ).toBe(0);
  });

  it('manual opt-out keeps working with no permission and no reason', async () => {
    const f = await fixture();
    const croqueta = await f.product(1_000);
    const manual = await f.linePromo(croqueta, 'MANUAL');
    const saleId = await f.draftWith(croqueta);
    const applied = await f.run(() =>
      sales.applyManualPromotion(saleId, f.cashierId, manual.id),
    );
    expect(applied.items[0].promotionId).toBe(manual.id);

    const removed = await f.run(() =>
      sales.removeAppliedPromotion(saleId, f.cashierId, manual.id),
    );
    expect(removed.items[0].promotionId).toBeNull();
    expect(removed.excludedPromotions).toEqual([]);
    expect(await db.salePromotionVeto.count({ where: { saleId } })).toBe(0);
    expect(
      await db.salePromotionExclusionAudit.count({ where: { saleId } }),
    ).toBe(0);
  });

  it('legacy vetoes (no actor / reason) are listed with null fields and kept on later saves', async () => {
    const f = await fixture();
    const croqueta = await f.product(10_000);
    const welcome = await f.orderPromo('Regalo de bienvenida');
    const saleId = await f.draftWith(croqueta);
    const legacy = await db.salePromotionVeto.create({
      data: { tenantId: f.tenantId, saleId, promotionId: welcome.id },
    });

    const updated = await f.run(() =>
      sales.addItem(saleId, f.cashierId, {
        productId: croqueta,
        variantId: null,
        quantity: 1,
      } as never),
    );
    expect(updated.appliedOrderPromotion).toBeNull();
    expect(updated.excludedPromotions).toEqual([
      {
        promotionId: welcome.id,
        title: 'Regalo de bienvenida',
        scope: 'ORDER',
        excludedBy: null,
        reason: null,
        excludedAt: legacy.createdAt,
      },
    ]);
    expect(
      await db.salePromotionVeto.findUniqueOrThrow({
        where: { id: legacy.id },
      }),
    ).toEqual(legacy);
    // The reload reads the same.
    const reloaded = await f.run(() => saleRepo.findById(saleId));
    expect(reloaded!.promotionExclusions).toEqual(updated.excludedPromotions);
  });
});
