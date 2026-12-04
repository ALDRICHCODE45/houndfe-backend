/**
 * pos-manager-approval / T1 (S2 + L4) — PostgreSQL integration of the manual
 * price gate on POS drafts with the REAL PrismaSaleRepository, the real
 * ProductsService price resolver, the real promotion engine and the real
 * ManagerApprovalService (CaslAbilityFactory + ApprovalPinService).
 *
 * - Threshold null / below threshold: unchanged behaviour, every manual
 *   change still leaves an audit row (L4).
 * - Above threshold: APPROVAL_REQUIRED, APPROVAL_REASON_REQUIRED,
 *   APPROVAL_NOT_ALLOWED, APPROVAL_PIN_INVALID (persisted counter even though
 *   the request fails), then success with the approver audited.
 * - Reference = the sale list's current price; manual line discounts and the
 *   global discount use the same threshold; the audit survives draft delete.
 *
 * Every test owns a fresh tenant (no truncation of shared rows).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { ClsService } from 'nestjs-cls';

import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import type { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import { PrismaSaleRepository } from './infrastructure/prisma-sale.repository';
import { SalesService } from './sales.service';
import { ProductsService } from '../products/products.service';
import { PrismaPromotionRepository } from '../promotions/infrastructure/prisma-promotion.repository';
import { PosEvaluatePromotionsUseCase } from '../promotions/application/pos-evaluate-promotions.use-case';
import { ApprovalPinService } from '../pos-settings/application/approval-pin.service';
import { ManagerApprovalService } from '../pos-settings/application/manager-approval.service';
import { PosSettingsService } from '../pos-settings/application/pos-settings.service';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb('POS manager approval on drafts (PostgreSQL)', () => {
  let db: PrismaClient;
  let cls: ClsService<TenantClsStore>;
  let sales: SalesService;
  let settings: PosSettingsService;
  let pins: ApprovalPinService;
  let publicListId: string;
  const ownedTenants: string[] = [];
  const ownedUsers: string[] = [];
  const ownedGlobalLists: string[] = [];
  const ownedPermissions: string[] = [];

  beforeAll(async () => {
    normalizeTestDatabaseUrl(
      process.env.DATABASE_URL,
      '[pos-manager-approval]',
    );
    db = new PrismaClient();
    cls = new ClsService<TenantClsStore>(new AsyncLocalStorage());
    const prisma = db as unknown as PrismaService;
    const tenantPrisma = new TenantPrismaService(prisma, cls);
    // SAFETY: only catalog/stock/price reads through `tenantPrisma` run.
    const products = new ProductsService(
      undefined as never,
      prisma,
      undefined as never,
      tenantPrisma,
      undefined as never,
      { expiredLotQuantity: () => Promise.resolve(0) } as never,
    );
    settings = new PosSettingsService(prisma);
    pins = new ApprovalPinService(prisma);
    const approvals = new ManagerApprovalService(
      prisma,
      new CaslAbilityFactory(prisma),
      pins,
      settings,
    );
    sales = new SalesService(
      new PrismaSaleRepository(tenantPrisma),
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
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      approvals,
    );

    const existingDefault = await db.globalPriceList.findFirst({
      where: { isDefault: true },
    });
    if (existingDefault) {
      publicListId = existingDefault.id;
    } else {
      const created = await db.globalPriceList.create({
        data: { name: `PUBLICO-approval-${randomUUID()}`, isDefault: true },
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
    await db.permission.deleteMany({ where: { id: { in: ownedPermissions } } });
    await db.$disconnect();
  });

  async function permissionId(subject: string, action: string) {
    const existing = await db.permission.findUnique({
      where: { subject_action: { subject, action } },
    });
    if (existing) return existing.id;
    const created = await db.permission.create({ data: { subject, action } });
    ownedPermissions.push(created.id);
    return created.id;
  }

  async function fixture(threshold: number | null) {
    const tenantId = randomUUID();
    ownedTenants.push(tenantId);
    await db.tenant.create({
      data: { id: tenantId, name: 'POS approval proof', slug: tenantId },
    });
    const newUser = async (name: string) => {
      const id = randomUUID();
      ownedUsers.push(id);
      await db.user.create({
        data: {
          id,
          name,
          email: `${id}@pos-approval.invalid`,
          hashedPassword: await bcrypt.hash('current-pass', 4),
        },
      });
      return id;
    };
    const grant = async (userId: string, grants: Array<[string, string]>) => {
      const role = await db.role.create({
        data: { tenantId, name: `role-${randomUUID()}` },
      });
      for (const [action, subject] of grants) {
        await db.rolePermission.create({
          data: {
            roleId: role.id,
            permissionId: await permissionId(subject, action),
          },
        });
      }
      await db.tenantMembership.create({
        data: { tenantId, userId, roleId: role.id },
      });
    };
    const cashierId = await newUser('Cajero');
    const managerId = await newUser('Gerente');
    await grant(cashierId, [['update', 'Sale']]);
    await grant(managerId, [
      ['update', 'Sale'],
      ['validate', 'PriceOverride'],
    ]);
    await pins.setPin(managerId, 'current-pass', '2468');
    await pins.setPin(cashierId, 'current-pass', '1357');
    if (threshold !== null) {
      await settings.put(tenantId, managerId, {
        manualPriceManagerApprovalPercent: threshold,
      });
    }

    const product = async (publicCents: number, mayoreo?: [string, number]) => {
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
      if (mayoreo) {
        await db.priceList.create({
          data: {
            tenantId,
            productId: row.id,
            globalPriceListId: mayoreo[0],
            priceCents: mayoreo[1],
          },
        });
      }
      return row.id;
    };
    const run = <T>(work: () => Promise<T>): Promise<T> =>
      cls.runWith({ tenantId, userId: cashierId, isSuperAdmin: false }, work);
    const draftWith = async (productId: string) => {
      const saleId = randomUUID();
      await db.sale.create({
        data: { id: saleId, tenantId, userId: cashierId, status: 'DRAFT' },
      });
      const sale = await run(() =>
        sales.addItem(saleId, cashierId, {
          productId,
          variantId: null,
          quantity: 1,
        } as never),
      );
      return { saleId, itemId: sale.items[0].id };
    };
    const audits = (saleId: string) =>
      db.saleManualPriceAudit.findMany({
        where: { tenantId, saleId },
        orderBy: [{ createdAt: 'asc' }, { saleItemId: 'asc' }],
      });
    return {
      tenantId,
      cashierId,
      managerId,
      product,
      run,
      draftWith,
      audits,
    };
  }

  it('threshold null: unchanged behaviour, the manual price is audited without approver', async () => {
    const f = await fixture(null);
    const { saleId, itemId } = await f.draftWith(await f.product(1_000));
    const sale = await f.run(() =>
      sales.overrideItemPrice(
        saleId,
        itemId,
        { customPriceCents: 300 },
        f.cashierId,
      ),
    );
    expect(sale.items[0].unitPriceCents).toBe(300);
    const [row] = await f.audits(saleId);
    expect(row).toMatchObject({
      kind: 'PRICE_OVERRIDE',
      actorUserId: f.cashierId,
      approverUserId: null,
      reason: null,
      beforeUnitPriceCents: 1_000,
      afterUnitPriceCents: 300,
      referencePriceCents: 1_000,
      thresholdPercent: null,
      approvalRequired: false,
    });
    expect(row.reductionPercent?.toString()).toBe('70');
  });

  it('below the threshold: works without reason; the reason is audited when sent', async () => {
    const f = await fixture(20);
    const { saleId, itemId } = await f.draftWith(await f.product(1_000));
    await f.run(() =>
      sales.overrideItemPrice(
        saleId,
        itemId,
        { customPriceCents: 900, reason: 'Cliente frecuente' },
        f.cashierId,
      ),
    );
    await f.run(() =>
      sales.applyItemDiscount(
        saleId,
        itemId,
        { type: 'amount', amountCents: 50 },
        f.cashierId,
      ),
    );
    const rows = await f.audits(saleId);
    expect(
      rows.map((r) => [
        r.kind,
        r.reason,
        r.afterUnitPriceCents,
        r.approvalRequired,
      ]),
    ).toEqual([
      ['PRICE_OVERRIDE', 'Cliente frecuente', 900, false],
      ['DISCOUNT', null, 850, false],
    ]);
  });

  it('above the threshold: every refusal saves nothing; a valid approval is audited with the approver', async () => {
    const f = await fixture(20);
    const { saleId, itemId } = await f.draftWith(await f.product(1_000));
    const attempt = (body: Record<string, unknown>) =>
      f.run(() =>
        sales.overrideItemPrice(
          saleId,
          itemId,
          { customPriceCents: 700, ...body },
          f.cashierId,
        ),
      );

    await expect(attempt({})).rejects.toMatchObject({
      code: 'APPROVAL_REQUIRED',
      details: {
        requestedReductionPercent: 30,
        thresholdPercent: 20,
        referencePriceCents: 1_000,
        kind: 'PRICE_OVERRIDE',
        itemId,
      },
    });
    await expect(
      attempt({ approval: { approverUserId: f.managerId, pin: '2468' } }),
    ).rejects.toMatchObject({ code: 'APPROVAL_REASON_REQUIRED' });
    await expect(
      attempt({
        reason: 'Merma',
        approval: { approverUserId: f.cashierId, pin: '1357' },
      }),
    ).rejects.toMatchObject({ code: 'APPROVAL_NOT_ALLOWED' });
    await expect(
      attempt({
        reason: 'Merma',
        approval: { approverUserId: f.managerId, pin: '0000' },
      }),
    ).rejects.toMatchObject({
      code: 'APPROVAL_PIN_INVALID',
      details: { remainingAttempts: 4 },
    });
    // The failed attempt is persisted although the request failed.
    const pin = await db.userApprovalPin.findUniqueOrThrow({
      where: { userId: f.managerId },
    });
    expect(pin.failedAttempts).toBe(1);

    const line = await db.saleItem.findUniqueOrThrow({ where: { id: itemId } });
    expect(line.unitPriceCents).toBe(1_000);
    expect(await f.audits(saleId)).toEqual([]);

    const sale = await attempt({
      reason: '  Merma  ',
      approval: { approverUserId: f.managerId, pin: '2468' },
    });
    expect(sale.items[0].unitPriceCents).toBe(700);
    const [row] = await f.audits(saleId);
    expect(row).toMatchObject({
      approverUserId: f.managerId,
      reason: 'Merma',
      approvalRequired: true,
      thresholdPercent: 20,
      referencePriceCents: 1_000,
      afterUnitPriceCents: 700,
    });
    expect(row.reductionPercent?.toString()).toBe('30');
    // The right PIN cleared the streak.
    const after = await db.userApprovalPin.findUniqueOrThrow({
      where: { userId: f.managerId },
    });
    expect(after.failedAttempts).toBe(0);
  });

  it('self-approval works only for an actor holding validate:PriceOverride', async () => {
    const f = await fixture(10);
    const { saleId, itemId } = await f.draftWith(await f.product(1_000));
    await expect(
      f.run(() =>
        sales.applyItemDiscount(
          saleId,
          itemId,
          {
            type: 'percentage',
            percent: 50,
            reason: 'Yo mismo',
            approval: { approverUserId: f.cashierId, pin: '1357' },
          },
          f.cashierId,
        ),
      ),
    ).rejects.toMatchObject({ code: 'APPROVAL_NOT_ALLOWED' });

    // The manager's own draft: they approve themselves with their PIN.
    const saleId2 = randomUUID();
    await db.sale.create({
      data: {
        id: saleId2,
        tenantId: f.tenantId,
        userId: f.managerId,
        status: 'DRAFT',
      },
    });
    const productId = await f.product(2_000);
    const asManager = <T>(work: () => Promise<T>) =>
      cls.runWith(
        { tenantId: f.tenantId, userId: f.managerId, isSuperAdmin: false },
        work,
      );
    const draft = await asManager(() =>
      sales.addItem(saleId2, f.managerId, {
        productId,
        variantId: null,
        quantity: 1,
      } as never),
    );
    await asManager(() =>
      sales.applyItemDiscount(
        saleId2,
        draft.items[0].id,
        {
          type: 'percentage',
          percent: 50,
          reason: 'Autorizo yo',
          approval: { approverUserId: f.managerId, pin: '2468' },
        },
        f.managerId,
      ),
    );
    const [row] = await f.audits(saleId2);
    expect(row).toMatchObject({
      kind: 'DISCOUNT',
      actorUserId: f.managerId,
      approverUserId: f.managerId,
      approvalRequired: true,
    });
  });

  it("the reference is the sale list's current price (Mayoreo), with PUBLICO fallback", async () => {
    const f = await fixture(20);
    const mayoreo = await db.globalPriceList.create({
      data: { name: `Mayoreo ${randomUUID()}` },
    });
    ownedGlobalLists.push(mayoreo.id);
    const withMayoreo = await f.product(1_000, [mayoreo.id, 800]);
    const publicOnly = await f.product(1_000);
    const saleId = randomUUID();
    await db.sale.create({
      data: {
        id: saleId,
        tenantId: f.tenantId,
        userId: f.cashierId,
        status: 'DRAFT',
      },
    });
    await f.run(() =>
      sales.setSalePriceList(saleId, f.cashierId, {
        globalPriceListId: mayoreo.id,
      } as never),
    );
    for (const productId of [withMayoreo, publicOnly]) {
      await f.run(() =>
        sales.addItem(saleId, f.cashierId, {
          productId,
          variantId: null,
          quantity: 1,
        } as never),
      );
    }
    const draft = await f.run(() => sales.getDraft(saleId, f.cashierId));
    const lineOf = (productId: string) =>
      draft.items.find(
        (i: { productId: string }) => i.productId === productId,
      )!;

    // 680 vs Mayoreo 800 = 15 % → no approval.
    await f.run(() =>
      sales.overrideItemPrice(
        saleId,
        lineOf(withMayoreo).id,
        { customPriceCents: 680 },
        f.cashierId,
      ),
    );
    // No Mayoreo row → PUBLICO 1000; 700 = 30 % → approval.
    await expect(
      f.run(() =>
        sales.overrideItemPrice(
          saleId,
          lineOf(publicOnly).id,
          { customPriceCents: 700 },
          f.cashierId,
        ),
      ),
    ).rejects.toMatchObject({
      code: 'APPROVAL_REQUIRED',
      details: { referencePriceCents: 1_000, requestedReductionPercent: 30 },
    });
    const [row] = await f.audits(saleId);
    expect(row).toMatchObject({ referencePriceCents: 800 });
    expect(row.reductionPercent?.toString()).toBe('15');
  });

  it('the global discount needs one approval and audits every line; the audit outlives the draft', async () => {
    const f = await fixture(20);
    const a = await f.product(1_000);
    const b = await f.product(500);
    const { saleId } = await f.draftWith(a);
    await f.run(() =>
      sales.addItem(saleId, f.cashierId, {
        productId: b,
        variantId: null,
        quantity: 1,
      } as never),
    );
    await expect(
      f.run(() =>
        sales.applyGlobalDiscount(
          saleId,
          { type: 'percentage', percent: 25 },
          f.cashierId,
        ),
      ),
    ).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
    await f.run(() =>
      sales.applyGlobalDiscount(
        saleId,
        {
          type: 'percentage',
          percent: 25,
          reason: 'Socio',
          approval: { approverUserId: f.managerId, pin: '2468' },
        },
        f.cashierId,
      ),
    );
    const rows = await f.audits(saleId);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.approverUserId === f.managerId)).toBe(true);
    expect(rows.every((r) => r.kind === 'DISCOUNT')).toBe(true);

    await f.run(() => sales.deleteDraft(saleId, f.cashierId));
    expect(await db.sale.findUnique({ where: { id: saleId } })).toBeNull();
    expect(await f.audits(saleId)).toHaveLength(2);
  });
  it('L8 — a custom price set at a wholesale tier is re-gated when the quantity drops; approval passes and is audited', async () => {
    const f = await fixture(20);
    const productId = await f.product(1_000);
    const list = await db.priceList.findFirstOrThrow({
      where: { tenantId: f.tenantId, productId },
    });
    await db.tierPrice.create({
      data: {
        tenantId: f.tenantId,
        priceListId: list.id,
        minQuantity: 10,
        priceCents: 600,
      },
    });
    const { saleId, itemId } = await f.draftWith(productId);
    await f.run(() =>
      sales.updateItemQuantity(saleId, f.cashierId, itemId, { quantity: 10 }),
    );
    // 500 vs the qty-10 tier 600 = 16.67 % → no approval.
    await f.run(() =>
      sales.overrideItemPrice(
        saleId,
        itemId,
        { customPriceCents: 500 },
        f.cashierId,
      ),
    );
    const qty = (body: Record<string, unknown>) =>
      f.run(() =>
        sales.updateItemQuantity(saleId, f.cashierId, itemId, {
          quantity: 1,
          ...body,
        }),
      );
    await expect(qty({})).rejects.toMatchObject({
      code: 'APPROVAL_REQUIRED',
      details: {
        referencePriceCents: 1_000,
        requestedReductionPercent: 50,
        kind: 'PRICE_OVERRIDE',
        itemIds: [itemId],
      },
    });
    const unchanged = await db.saleItem.findUniqueOrThrow({
      where: { id: itemId },
    });
    expect(unchanged.quantity).toBe(10);

    const sale = await qty({
      reason: 'Precio pactado',
      approval: { approverUserId: f.managerId, pin: '2468' },
    });
    expect(sale.items[0]).toMatchObject({ quantity: 1, unitPriceCents: 500 });
    const rows = await f.audits(saleId);
    expect(rows.map((r) => [r.approvalRequired, r.approverUserId])).toEqual([
      [false, null],
      [true, f.managerId],
    ]);
    expect(rows[1]).toMatchObject({
      kind: 'PRICE_OVERRIDE',
      reason: 'Precio pactado',
      beforeUnitPriceCents: 500,
      afterUnitPriceCents: 500,
      referencePriceCents: 1_000,
    });
  });
});
