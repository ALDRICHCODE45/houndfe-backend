import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { ClsService } from 'nestjs-cls';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { normalizeTestDatabaseUrl } from '../../../test/integration/setup/test-database-url';
import { PurchaseOrderCursor } from './po-cursor';
import { PurchaseOrderQueries } from './po-queries';

// Audit fixes (D30) against the guarded integration database.
// Random owned fixtures remain in place; no cleanup deletion.
const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb('purchase-order audit fixes PostgreSQL boundary', () => {
  let db: PrismaClient;
  beforeAll(() => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[po-audit]');
    db = new PrismaClient();
  });
  afterAll(async () => {
    await db?.$disconnect();
  });

  async function fixture() {
    const tenantId = randomUUID();
    const otherTenantId = randomUUID();
    const actorId = randomUUID();
    const roleId = randomUUID();
    for (const id of [tenantId, otherTenantId])
      await db.tenant.create({
        data: { id, name: 'Owned PO audit', slug: id },
      });
    await db.user.create({
      data: {
        id: actorId,
        email: `${actorId}@po-audit.invalid`,
        name: 'Owned reader',
        hashedPassword: 'not-a-login-hash',
      },
    });
    await db.role.create({
      data: { id: roleId, tenantId, name: randomUUID() },
    });
    const permission = await db.permission.upsert({
      where: {
        subject_action: { subject: 'ProcurementPurchaseOrder', action: 'read' },
      },
      create: { subject: 'ProcurementPurchaseOrder', action: 'read' },
      update: {},
    });
    await db.rolePermission.create({
      data: { roleId, permissionId: permission.id },
    });
    await db.tenantMembership.create({
      data: { tenantId, userId: actorId, roleId },
    });
    const cls = new ClsService<TenantClsStore>(new AsyncLocalStorage());
    const tenantDb = new TenantPrismaService(db as PrismaService, cls);
    const service = new PurchaseOrderQueries(
      tenantDb,
      cls,
      new PurchaseOrderCursor('owned-proof-only'),
    );
    const run = <T>(work: () => T): T =>
      cls.runWith({ tenantId, userId: actorId, isSuperAdmin: false }, work);
    return { tenantId, otherTenantId, service, run };
  }

  it('D30: returns the current product/variant cost ready to prefill the order line', async () => {
    const f = await fixture();
    const net = await db.product.create({
      data: {
        tenantId: f.tenantId,
        name: 'Acondicionador de Agua 250 ml',
        unit: 'UNIDAD',
        purchaseCostMode: 'NET',
        purchaseNetCostCents: 7200,
        purchaseGrossCostCents: 8352,
      },
    });
    const gross = await db.product.create({
      data: {
        tenantId: f.tenantId,
        name: 'Peine',
        unit: 'UNIDAD',
        purchaseCostMode: 'GROSS',
        purchaseNetCostCents: 2672,
        purchaseGrossCostCents: 3100,
      },
    });
    const unknown = await db.product.create({
      data: { tenantId: f.tenantId, name: 'Sin costo', unit: 'KILOGRAMO' },
    });
    const withVariants = await db.product.create({
      data: {
        tenantId: f.tenantId,
        name: 'Alimento',
        unit: 'UNIDAD',
        hasVariants: true,
        purchaseCostMode: 'NET',
        purchaseNetCostCents: 50000,
      },
    });
    const ownCost = await db.variant.create({
      data: {
        tenantId: f.tenantId,
        productId: withVariants.id,
        name: '7 kg',
        purchaseNetCostCents: 35050,
      },
    });
    const inherits = await db.variant.create({
      data: { tenantId: f.tenantId, productId: withVariants.id, name: '3 kg' },
    });
    const foreign = await db.product.create({
      data: {
        tenantId: f.otherTenantId,
        name: 'Foreign',
        purchaseNetCostCents: 100,
      },
    });

    expect(
      await f.run(() => f.service.currentCost({ productId: net.id })),
    ).toEqual({
      productId: net.id,
      variantId: null,
      currentUnitCost: {
        amount: '72.00',
        currency: 'MXN',
        unit: 'UNIDAD',
        taxBasis: 'EXCLUDES_TAX',
      },
    });
    expect(
      (await f.run(() => f.service.currentCost({ productId: gross.id })))
        .currentUnitCost,
    ).toEqual({
      amount: '31.00',
      currency: 'MXN',
      unit: 'UNIDAD',
      taxBasis: 'INCLUDES_TAX',
    });
    expect(
      await f.run(() => f.service.currentCost({ productId: unknown.id })),
    ).toEqual({
      productId: unknown.id,
      variantId: null,
      currentUnitCost: null,
    });
    expect(
      (
        await f.run(() =>
          f.service.currentCost({
            productId: withVariants.id,
            variantId: ownCost.id,
          }),
        )
      ).currentUnitCost,
    ).toEqual({
      amount: '350.50',
      currency: 'MXN',
      unit: 'UNIDAD',
      taxBasis: 'EXCLUDES_TAX',
    });
    expect(
      await f.run(() =>
        f.service.currentCost({
          productId: withVariants.id,
          variantId: inherits.id,
        }),
      ),
    ).toEqual({
      productId: withVariants.id,
      variantId: inherits.id,
      currentUnitCost: {
        amount: '500.00',
        currency: 'MXN',
        unit: 'UNIDAD',
        taxBasis: 'EXCLUDES_TAX',
      },
    });
    for (const query of [
      { productId: foreign.id },
      { productId: randomUUID() },
      { productId: net.id, variantId: ownCost.id },
    ])
      await expect(
        f.run(() => f.service.currentCost(query)),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
