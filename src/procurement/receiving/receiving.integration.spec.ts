/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- supertest bodies are untyped JSON. */
/**
 * po-receiving / T1 — PostgreSQL + HTTP integration of purchase receiving
 * (doc 69). Real controllers, `TenantContextGuard`, `PermissionsGuard`,
 * `CaslAbilityFactory`, the inventory journal writer and the low-stock edge;
 * only `JwtAuthGuard` is replaced (the caller comes from `x-test-user`).
 *
 * Every test owns fresh tenants, users, suppliers and products. Procurement
 * rows are FK-restricted to the tenant, so fixtures are left in place like
 * the purchase-order integration specs do.
 */
import { randomUUID } from 'node:crypto';
import type {
  CanActivate,
  ExecutionContext,
  INestApplication,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { ClsModule, ClsService } from 'nestjs-cls';
import request from 'supertest';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { StockJournalWriter } from '../../inventory/infrastructure/stock-journal.writer';
import { OutboxWriterService } from '../../shared/outbox/outbox-writer.service';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { LowStockCrossing } from '../../stock-alerts/infrastructure/low-stock-crossing.service';
import { PrismaStockAlertStateRepository } from '../../stock-alerts/infrastructure/prisma-stock-alert-state.repository';
import { normalizeTestDatabaseUrl } from '../../../test/integration/setup/test-database-url';
import { PurchaseOrderCommands } from '../purchase-orders/po-commands';
import { PurchaseOrderCursor } from '../purchase-orders/po-cursor';
import { PurchaseOrderDocuments } from '../purchase-orders/po-documents';
import { PurchaseOrderQueries } from '../purchase-orders/po-queries';
import { PurchaseOrdersController } from '../purchase-orders/purchase-orders.controller';
import { SupplierCommands } from '../suppliers/supplier-commands';
import { GoodsReceiptsController } from './goods-receipts.controller';
import { PurchaseOrderClosureController } from './purchase-order-closure.controller';
import { ReceivingCommands } from './receiving-commands';
import { ReceivingQueries } from './receiving-queries';
import { ReceivingSettingsController } from './receiving-settings.controller';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

class HeaderUserGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | undefined>;
      user?: AuthenticatedUser;
    }>();
    const raw = req.headers['x-test-user'];
    if (!raw) return false;
    req.user = JSON.parse(raw) as AuthenticatedUser;
    return true;
  }
}

type SupertestApp = Parameters<typeof request>[0];
type Grant = [action: string, subject: string];
type Json = Record<string, any>;

const ALL_GRANTS: Grant[] = [
  ...(['create', 'read', 'update', 'delete'] as const).flatMap(
    (action): Grant[] => [
      [action, 'ProcurementPurchaseOrder'],
      [action, 'ProcurementSupplier'],
    ],
  ),
  ['read', 'Product'],
  ['create', 'ProcurementOrderConfirmation'],
  ['create', 'ProcurementOrderCancellation'],
  ['read', 'ProcurementGoodsReceipt'],
  ['create', 'ProcurementGoodsReceipt'],
  ['update', 'ProcurementGoodsReceipt'],
  ['create', 'ProcurementOrderClosure'],
  ['create', 'ProcurementGoodsReceiptReversal'],
  ['read', 'ProcurementReceivingSettings'],
  ['update', 'ProcurementReceivingSettings'],
];

describeDb('purchase receiving (PostgreSQL + HTTP)', () => {
  let db: PrismaClient;
  let app: INestApplication;
  let writer: StockJournalWriter;
  let suppliers: SupplierCommands;
  let cls: ClsService;
  let tenantDb: TenantPrismaService;
  const increases: Array<{ productId: string; variantId: string | null }> = [];
  const server = () => app.getHttpServer() as SupertestApp;

  beforeAll(async () => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[po-receiving]');
    db = new PrismaClient();
    const config = {
      get: (_key: string, fallback?: unknown) => fallback,
      getOrThrow: () => 'integration-secret',
    };
    const moduleRef = await Test.createTestingModule({
      imports: [
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
      ],
      controllers: [
        PurchaseOrdersController,
        PurchaseOrderClosureController,
        GoodsReceiptsController,
        ReceivingSettingsController,
      ],
      providers: [
        { provide: PrismaService, useValue: db },
        { provide: ConfigService, useValue: config },
        TenantPrismaService,
        CaslAbilityFactory,
        TenantContextGuard,
        StockJournalWriter,
        {
          provide: LowStockCrossing,
          inject: [TenantPrismaService],
          useFactory: (tenantDb: TenantPrismaService) =>
            new LowStockCrossing(
              tenantDb,
              new OutboxWriterService(),
              new PrismaStockAlertStateRepository(),
            ),
        },
        PurchaseOrderCommands,
        PurchaseOrderQueries,
        { provide: PurchaseOrderDocuments, useValue: {} },
        {
          provide: PurchaseOrderCursor,
          useValue: new PurchaseOrderCursor('integration-secret'),
        },
        ReceivingCommands,
        ReceivingQueries,
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(HeaderUserGuard)
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    writer = moduleRef.get(StockJournalWriter);
    cls = moduleRef.get(ClsService);
    tenantDb = moduleRef.get(TenantPrismaService);
    suppliers = new SupplierCommands(tenantDb, cls);
    // S10: the backorder allocator observes increases through this hook;
    // recording them proves receipts run it in the same transaction.
    writer.registerStockIncreaseListener({
      onStockIncreased: (targets) => {
        increases.push(...targets);
        return Promise.resolve([]);
      },
    });
  });

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
  });

  async function seed(grants: Grant[] = ALL_GRANTS) {
    const tenantId = randomUUID();
    const actorId = randomUUID();
    const roleId = randomUUID();
    await db.$transaction(async (tx) => {
      await tx.tenant.create({
        data: { id: tenantId, name: 'Receiving IT', slug: tenantId },
      });
      await tx.user.create({
        data: {
          id: actorId,
          email: `${actorId}@receiving.invalid`,
          name: 'Rita Recibe',
          hashedPassword: 'not-a-login-hash',
        },
      });
      await tx.role.create({
        data: { id: roleId, tenantId, name: `Receiving ${roleId}` },
      });
      for (const [action, subject] of grants) {
        const permission = await tx.permission.upsert({
          where: { subject_action: { subject, action } },
          create: { subject, action },
          update: {},
        });
        await tx.rolePermission.create({
          data: { roleId, permissionId: permission.id },
        });
      }
      await tx.tenantMembership.create({
        data: { tenantId, userId: actorId, roleId },
      });
    });
    const supplier = await db.procurementSupplier.create({
      data: { tenantId, displayName: 'VARIOS', status: 'ACTIVE' },
    });
    const user: AuthenticatedUser = {
      userId: actorId,
      email: `${actorId}@receiving.invalid`,
      tenantId,
      tenantSlug: tenantId,
      isSuperAdmin: false,
    };
    let keys = 0;
    const call = (
      method: 'get' | 'post' | 'put' | 'patch',
      path: string,
      body?: unknown,
      key: string | null = `k-${++keys}`,
    ) => {
      let req = request(server())
        [method](path)
        .set('x-test-user', JSON.stringify(user));
      if (method !== 'get' && key !== null)
        req = req.set('Idempotency-Key', key);
      return body === undefined ? req : req.send(body as object);
    };
    const product = (data: Json = {}) =>
      db.product.create({
        data: {
          tenantId,
          name: `Producto ${randomUUID().slice(0, 6)}`,
          type: 'PRODUCT',
          unit: 'UNIDAD',
          useStock: true,
          quantity: 0,
          ...data,
        },
      });
    return {
      tenantId,
      actorId,
      roleId,
      supplierId: supplier.id,
      call,
      product,
    };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  /** Creates and confirms a PO through the real PO endpoints. */
  async function confirmedOrder(
    f: Fixture,
    lines: Array<{
      productId: string;
      variantId?: string | null;
      quantity: string;
      amount?: string;
      unit?: string;
      taxBasis?: 'INCLUDES_TAX' | 'EXCLUDES_TAX';
    }>,
  ) {
    const created = await f.call('post', '/procurement/purchase-orders', {
      supplierId: f.supplierId,
      note: null,
      location: { detail: null },
      lines: lines.map((line) => ({
        lineId: randomUUID(),
        productId: line.productId,
        variantId: line.variantId ?? null,
        orderedQuantity: line.quantity,
        informedUnitCost: {
          amount: line.amount ?? '120.00',
          currency: 'MXN',
          unit: line.unit ?? 'UNIDAD',
          taxBasis: line.taxBasis ?? 'EXCLUDES_TAX',
        },
      })),
    });
    expect(created.status).toBe(201);
    const confirmed = await f.call(
      'post',
      `/procurement/purchase-orders/${created.body.id}/confirm`,
      {
        expectedVersion: created.body.version,
        expectedSupplierVersion: created.body.supplierCurrentVersion,
        expectedReferenceToken: created.body.referenceToken,
      },
    );
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.status).toBe('CONFIRMED');
    return confirmed.body as Json;
  }

  const receiptBody = (f: Fixture, lines: Json[], extra: Json = {}): Json => ({
    orderId: null,
    supplierId: f.supplierId,
    supplierInvoiceNumber: 'FAC-1234',
    receivedAt: '2026-12-09T10:00:00-06:00',
    note: null,
    payment: { status: 'PAID' },
    lines,
    ...extra,
  });
  const line = (productId: string, quantity: number, extra: Json = {}) => ({
    orderLineId: null,
    productId,
    variantId: null,
    quantity,
    unitCost: { amount: '120.00', taxBasis: 'EXCLUDES_TAX' },
    ...extra,
  });

  /** Everything a rejected request must leave untouched. */
  async function evidence(tenantId: string) {
    const where = { tenantId };
    return Promise.all([
      db.product.findMany({ where, orderBy: { id: 'asc' } }),
      db.variant.findMany({ where, orderBy: { id: 'asc' } }),
      db.lot.findMany({ where, orderBy: { id: 'asc' } }),
      db.stockMovement.count({ where }),
      db.procurementPurchaseOrder.findMany({ where, orderBy: { id: 'asc' } }),
      db.procurementPurchaseOrderLine.findMany({
        where,
        orderBy: [{ orderId: 'asc' }, { position: 'asc' }],
      }),
      db.procurementPurchaseOrderAudit.count({ where }),
      db.procurementGoodsReceipt.findMany({ where, orderBy: { id: 'asc' } }),
      db.procurementGoodsReceiptLine.count({ where }),
      db.procurementReceivingCommand.count({ where }),
      db.procurementReceivingSettings.findMany({ where }),
    ]);
  }

  it('keeps PO create/confirm/cancel without receipts as before, with line progress on the detail', async () => {
    const f = await seed();
    const p = await f.product();
    const order = await confirmedOrder(f, [{ productId: p.id, quantity: '4' }]);
    expect(order.lines[0]).toMatchObject({
      orderedQuantity: '4',
      receivedQuantity: '0',
      pendingQuantity: '4',
      closedQuantity: '0',
      useLotsAndExpirations: false,
    });
    expect(order).toMatchObject({
      closedAt: null,
      closedBy: null,
      closeReason: null,
    });
    const cancelled = await f.call(
      'post',
      `/procurement/purchase-orders/${order.id}/cancel`,
      { expectedVersion: order.version },
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('CANCELLED');
    const late = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [
        line(p.id, 1, { orderLineId: order.lines[0].lineId }),
      ]),
      orderId: order.id,
    });
    expect(late.status).toBe(409);
    expect(late.body).toEqual({
      statusCode: 409,
      error: 'ORDER_NOT_RECEIVABLE',
    });
  });

  it('S1/S10 — receives in part then the rest: statuses, progress, stock, cost and kardex', async () => {
    const f = await seed();
    const p = await f.product({
      quantity: 10,
      purchaseNetCostCents: 10000,
      purchaseGrossCostCents: 11600,
    });
    const order = await confirmedOrder(f, [
      { productId: p.id, quantity: '5', amount: '120.00' },
    ]);
    const orderLineId = order.lines[0].lineId as string;
    increases.length = 0;

    const first = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [line(p.id, 2, { orderLineId })]),
      orderId: order.id,
    });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      folio: 'C1',
      status: 'ACTIVE',
      version: 1,
      orderId: order.id,
      supplierId: f.supplierId,
      supplierDisplaySnapshot: 'VARIOS',
      supplierInvoiceNumber: 'FAC-1234',
      totals: { subtotalCents: 24000, taxCents: 3840, totalCents: 27840 },
      payment: { status: 'PAID', dueDate: null, amountCents: 27840 },
      lines: [
        {
          orderLineId,
          outsideOrder: false,
          productId: p.id,
          productName: p.name,
          variantName: null,
          receivedQuantity: 2,
          unitCostNetCents: 12000,
          costPolicyApplied: 'LAST_COST',
          previousCostNetCents: 10000,
          newCostNetCents: 12000,
          stockApplied: true,
          lots: [],
        },
      ],
    });
    expect(increases).toEqual([{ productId: p.id, variantId: null }]);

    const partial = await f.call(
      'get',
      `/procurement/purchase-orders/${order.id}`,
    );
    expect(partial.body.status).toBe('PARTIALLY_RECEIVED');
    expect(partial.body.version).toBe(order.version + 1);
    expect(partial.body.lines[0]).toMatchObject({
      receivedQuantity: '2',
      pendingQuantity: '3',
      closedQuantity: '0',
    });

    const second = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [line(p.id, 3, { orderLineId })]),
      orderId: order.id,
    });
    expect(second.status).toBe(201);
    expect(second.body.folio).toBe('C2');
    const done = await f.call(
      'get',
      `/procurement/purchase-orders/${order.id}`,
    );
    expect(done.body.status).toBe('RECEIVED');
    expect(done.body.lines[0]).toMatchObject({
      receivedQuantity: '5',
      pendingQuantity: '0',
    });

    const stored = await db.product.findUniqueOrThrow({ where: { id: p.id } });
    expect(stored).toMatchObject({
      quantity: 15,
      purchaseNetCostCents: 12000,
      purchaseGrossCostCents: 13920,
    });
    const kardex = await db.stockMovement.findMany({
      where: { tenantId: f.tenantId, groupType: 'PURCHASE_RECEIPT' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(
      kardex.map((m) => [m.type, m.groupId, m.delta, m.balanceAfter]),
    ).toEqual([
      ['PURCHASE_RECEIPT', first.body.id, 2, 12],
      ['PURCHASE_RECEIPT', second.body.id, 3, 15],
    ]);
    expect(kardex[0].actorDisplayName).toBe('Rita Recibe');

    const detail = await f.call(
      'get',
      `/procurement/goods-receipts/${first.body.id}`,
    );
    expect(detail.status).toBe(200);
    expect(detail.body).toEqual(first.body);

    const audits = await db.procurementPurchaseOrderAudit.findMany({
      where: { tenantId: f.tenantId, orderId: order.id },
      orderBy: { orderVersion: 'asc' },
    });
    expect(audits.map((a) => a.operation)).toEqual([
      'CREATE',
      'CONFIRM',
      'RECEIVE',
      'RECEIVE',
    ]);
  });

  it('S2/S6 — direct purchase: weighted average with INCLUDES_TAX, variant last cost, KEEP and services', async () => {
    const f = await seed();
    const plain = await f.product({
      quantity: 10,
      ivaRate: 'IVA_16',
      purchaseNetCostCents: 10000,
      purchaseGrossCostCents: 11600,
    });
    const withVariants = await f.product({
      hasVariants: true,
      purchaseNetCostCents: 5000,
      purchaseGrossCostCents: 5800,
    });
    const variant = await db.variant.create({
      data: {
        tenantId: f.tenantId,
        productId: withVariants.id,
        name: 'Rojo',
        quantity: 4,
      },
    });
    const gross = await f.product({
      quantity: 1,
      purchaseCostMode: 'GROSS',
      ivaRate: 'IVA_16',
      iepsRate: 'IEPS_8',
      purchaseNetCostCents: 1000,
      purchaseGrossCostCents: 1240,
    });
    const service = await f.product({
      type: 'SERVICE',
      useStock: false,
      purchaseNetCostCents: 0,
    });

    const res = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(
        f,
        [
          line(plain.id, 10, {
            unitCost: { amount: '139.20', taxBasis: 'INCLUDES_TAX' },
            costPolicy: 'WEIGHTED_AVERAGE',
          }),
          line(withVariants.id, 4, {
            variantId: variant.id,
            unitCost: { amount: '70.00', taxBasis: 'EXCLUDES_TAX' },
          }),
          line(gross.id, 2, {
            unitCost: { amount: '20.00', taxBasis: 'EXCLUDES_TAX' },
            costPolicy: 'KEEP',
          }),
          line(service.id, 1, {
            unitCost: { amount: '50.00', taxBasis: 'EXCLUDES_TAX' },
          }),
        ],
        { payment: { status: 'OWED', dueDate: '2026-12-24' } },
      ),
    );
    expect(res.status).toBe(201);
    expect(res.body.orderId).toBeNull();
    expect(res.body.payment).toEqual({
      status: 'OWED',
      dueDate: '2026-12-24',
      amountCents: res.body.totals.totalCents,
    });
    expect(
      res.body.lines.map((l: Json) => [
        l.outsideOrder,
        l.unitCostNetCents,
        l.costPolicyApplied,
        l.previousCostNetCents,
        l.newCostNetCents,
        l.stockApplied,
      ]),
    ).toEqual([
      [true, 12000, 'WEIGHTED_AVERAGE', 10000, 11000, true],
      [true, 7000, 'LAST_COST', 5000, 7000, true],
      [true, 2000, 'KEEP', 1000, 1000, true],
      [true, 5000, 'LAST_COST', 0, 5000, false],
    ]);
    // INCLUDES_TAX: 139.20 × 10 is the gross; tax = gross - net.
    expect(res.body.lines[0]).toMatchObject({
      subtotalCents: 120000,
      taxCents: 19200,
    });

    const [p1, p2, v, p3, s] = await Promise.all([
      db.product.findUniqueOrThrow({ where: { id: plain.id } }),
      db.product.findUniqueOrThrow({ where: { id: withVariants.id } }),
      db.variant.findUniqueOrThrow({ where: { id: variant.id } }),
      db.product.findUniqueOrThrow({ where: { id: gross.id } }),
      db.product.findUniqueOrThrow({ where: { id: service.id } }),
    ]);
    expect(p1).toMatchObject({
      quantity: 20,
      purchaseNetCostCents: 11000,
      purchaseGrossCostCents: 12760,
    });
    // Variant line: only the variant cost moves; the product keeps its own.
    expect(v).toMatchObject({ quantity: 8, purchaseNetCostCents: 7000 });
    expect(p2.purchaseNetCostCents).toBe(5000);
    expect(p3).toMatchObject({
      quantity: 3,
      purchaseNetCostCents: 1000,
      purchaseGrossCostCents: 1240,
    });
    expect(s).toMatchObject({ quantity: 0, purchaseNetCostCents: 5000 });
    const movements = await db.stockMovement.findMany({
      where: { tenantId: f.tenantId, groupId: res.body.id },
    });
    expect(movements.map((m) => m.productId).sort()).toEqual(
      [plain.id, withVariants.id, gross.id].sort(),
    );
  });

  it('S2 — supplier is required, must match the order and must be active for a direct purchase', async () => {
    const f = await seed();
    const p = await f.product();
    const order = await confirmedOrder(f, [{ productId: p.id, quantity: '2' }]);
    const other = await db.procurementSupplier.create({
      data: { tenantId: f.tenantId, displayName: 'Otro', status: 'ACTIVE' },
    });
    const before = await evidence(f.tenantId);
    const withoutSupplier = receiptBody(f, [line(p.id, 1)]);
    delete withoutSupplier.supplierId;
    const missing = await f.call(
      'post',
      '/procurement/goods-receipts',
      withoutSupplier,
    );
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('MALFORMED');
    const mismatch = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [
        line(p.id, 1, { orderLineId: order.lines[0].lineId }),
      ]),
      orderId: order.id,
      supplierId: other.id,
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error).toBe('ORDER_SUPPLIER_MISMATCH');
    await db.procurementSupplier.update({
      where: { id: other.id },
      data: { status: 'ARCHIVED' },
    });
    const archived = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [line(p.id, 1)]),
      supplierId: other.id,
    });
    expect(archived.status).toBe(409);
    expect(archived.body.error).toBe('SUPPLIER_ARCHIVED');
    expect(await evidence(f.tenantId)).toEqual(before);
  });

  it('rejects decimal and non-positive quantities, foreign order lines and product mismatches without writing', async () => {
    const f = await seed();
    const p = await f.product();
    const q = await f.product();
    const kilo = await f.product({ unit: 'KILOGRAMO' });
    const order = await confirmedOrder(f, [
      { productId: p.id, quantity: '2' },
      { productId: kilo.id, quantity: '2.5', unit: 'KILOGRAMO' },
    ]);
    const before = await evidence(f.tenantId);
    const post = (lines: Json[], orderId: string | null = order.id) =>
      f.call('post', '/procurement/goods-receipts', {
        ...receiptBody(f, lines),
        orderId,
      });
    const cases: Array<[Json[], string | null, number, string]> = [
      [[line(p.id, 1.5)], null, 400, 'RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED'],
      [[line(p.id, 0)], null, 400, 'RECEIPT_QUANTITY_INVALID'],
      [
        [line(kilo.id, 2, { orderLineId: order.lines[1].lineId })],
        order.id,
        400,
        'RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED',
      ],
      [
        [line(p.id, 1, { orderLineId: randomUUID() })],
        order.id,
        400,
        'ORDER_LINE_NOT_FOUND',
      ],
      [
        [line(q.id, 1, { orderLineId: order.lines[0].lineId })],
        order.id,
        400,
        'RECEIPT_LINE_PRODUCT_MISMATCH',
      ],
    ];
    for (const [lines, orderId, status, error] of cases) {
      const res = await post(lines, orderId);
      expect([res.status, res.body.error]).toEqual([status, error]);
    }
    expect(await evidence(f.tenantId)).toEqual(before);
  });

  it('S7 — lots: required, quantity match, not enabled, created, added and expiry mismatch', async () => {
    const f = await seed();
    const lotted = await f.product({
      useLotsAndExpirations: true,
      quantity: 3,
    });
    const existing = await db.lot.create({
      data: {
        tenantId: f.tenantId,
        productId: lotted.id,
        lotNumber: 'L-2026-11',
        quantity: 3,
        expirationDate: new Date('2027-06-30T00:00:00.000Z'),
      },
    });
    const plain = await f.product();
    const before = await evidence(f.tenantId);
    const post = (lines: Json[]) =>
      f.call('post', '/procurement/goods-receipts', receiptBody(f, lines));
    const lot = (
      lotNumber: string,
      expirationDate: string,
      quantity: number,
    ) => ({
      lotNumber,
      expirationDate,
      quantity,
    });
    const rejected: Array<[Json[], number, string]> = [
      [[line(lotted.id, 6)], 400, 'LOTS_REQUIRED'],
      [
        [line(lotted.id, 6, { lots: [lot('X', '2027-01-01', 5)] })],
        400,
        'LOTS_QUANTITY_MISMATCH',
      ],
      [
        [line(plain.id, 1, { lots: [lot('X', '2027-01-01', 1)] })],
        400,
        'LOTS_NOT_ENABLED',
      ],
      [
        [line(lotted.id, 1, { lots: [lot('L-2026-11', '2027-07-01', 1)] })],
        409,
        'LOT_EXPIRATION_MISMATCH',
      ],
    ];
    for (const [lines, status, error] of rejected) {
      const res = await post(lines);
      expect([res.status, res.body.error]).toEqual([status, error]);
    }
    expect(await evidence(f.tenantId)).toEqual(before);

    const res = await post([
      line(lotted.id, 6, {
        lots: [
          {
            lotNumber: 'L-2026-11',
            expirationDate: '2027-06-30',
            manufactureDate: '2026-11-01',
            quantity: 4,
          },
          lot(' L-2026-12 ', '2027-08-31', 2),
        ],
      }),
    ]);
    expect(res.status).toBe(201);
    expect(res.body.lines[0].lots).toEqual([
      expect.objectContaining({
        lotId: existing.id,
        lotNumber: 'L-2026-11',
        expirationDate: '2027-06-30',
        quantity: 4,
        lotCreated: false,
      }),
      expect.objectContaining({
        lotNumber: 'L-2026-12',
        expirationDate: '2027-08-31',
        manufactureDate: null,
        quantity: 2,
        lotCreated: true,
      }),
    ]);
    const lots = await db.lot.findMany({
      where: { productId: lotted.id },
      orderBy: { lotNumber: 'asc' },
    });
    expect(lots.map((l) => [l.lotNumber, l.quantity])).toEqual([
      ['L-2026-11', 7],
      ['L-2026-12', 2],
    ]);
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: lotted.id } }))
        .quantity,
    ).toBe(9);
    const kardex = await db.stockMovement.findMany({
      where: { tenantId: f.tenantId, groupId: res.body.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(
      kardex.map((m) => [m.type, m.bucketKind, m.lotNumber, m.delta]),
    ).toEqual([
      ['PURCHASE_RECEIPT', 'LOT', 'L-2026-11', 4],
      ['PURCHASE_RECEIPT', 'LOT', 'L-2026-12', 2],
    ]);
  });

  it('S3 — folio sequence per sucursal, FOLIO_NUMBER_IN_USE, settings CAS and the default cost policy', async () => {
    const f = await seed();
    const p = await f.product({ purchaseNetCostCents: 100 });
    const defaults = await f.call('get', '/procurement/receiving-settings');
    expect(defaults.status).toBe(200);
    expect(defaults.body).toEqual({
      folioPrefix: 'C',
      nextFolioNumber: 1,
      overReceiptPolicy: 'ALLOW_WITH_NOTE',
      overReceiptTolerancePercent: 0,
      defaultCostPolicy: 'LAST_COST',
      version: 1,
    });
    const settings = (changes: Json) => ({
      folioPrefix: 'C',
      nextFolioNumber: 3036,
      overReceiptPolicy: 'ALLOW_WITH_NOTE',
      overReceiptTolerancePercent: 0,
      defaultCostPolicy: 'KEEP',
      expectedVersion: 1,
      ...changes,
    });
    const put = await f.call(
      'put',
      '/procurement/receiving-settings',
      settings({}),
    );
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ nextFolioNumber: 3036, version: 2 });

    const receipt = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(p.id, 1)]),
    );
    expect(receipt.status).toBe(201);
    expect(receipt.body.folio).toBe('C3036');
    // defaultCostPolicy KEEP applies when neither header nor line choose.
    expect(receipt.body.lines[0].costPolicyApplied).toBe('KEEP');
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: p.id } }))
        .purchaseNetCostCents,
    ).toBe(100);
    const after = await f.call('get', '/procurement/receiving-settings');
    expect(after.body).toMatchObject({ nextFolioNumber: 3037, version: 2 });

    const inUse = await f.call(
      'put',
      '/procurement/receiving-settings',
      settings({ expectedVersion: 2 }),
    );
    expect([inUse.status, inUse.body.error]).toEqual([
      409,
      'FOLIO_NUMBER_IN_USE',
    ]);
    const stale = await f.call(
      'put',
      '/procurement/receiving-settings',
      settings({ nextFolioNumber: 5000 }),
    );
    expect([stale.status, stale.body.error]).toEqual([409, 'VERSION_CONFLICT']);
    const prefix = await f.call(
      'put',
      '/procurement/receiving-settings',
      settings({ folioPrefix: 'D', nextFolioNumber: 1, expectedVersion: 2 }),
    );
    expect(prefix.status).toBe(200);
    const next = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(p.id, 1)], { costPolicy: 'LAST_COST' }),
    );
    expect(next.body.folio).toBe('D1');
    expect(next.body.lines[0].costPolicyApplied).toBe('LAST_COST');
  });

  it('S3 — folios never collide across prefixes: no trailing-digit prefix, the composed sequence is checked, P2002 → 409', async () => {
    const f = await seed();
    const p = await f.product({ quantity: 5 });
    const settings = async (changes: Json) => {
      const current = await f.call('get', '/procurement/receiving-settings');
      return f.call('put', '/procurement/receiving-settings', {
        folioPrefix: 'C',
        nextFolioNumber: 1,
        overReceiptPolicy: 'ALLOW_WITH_NOTE',
        overReceiptTolerancePercent: 0,
        defaultCostPolicy: 'LAST_COST',
        expectedVersion: current.body.version,
        ...changes,
      });
    };
    // "C3" + 1 = "C31" = "C" + 31: a prefix may not end in a digit.
    const digit = await settings({ folioPrefix: 'C3' });
    expect([digit.status, digit.body.error]).toEqual([400, 'MALFORMED']);

    // A stored legacy prefix ending in a digit still issues its folio.
    await db.procurementReceivingSettings.upsert({
      where: { tenantId: f.tenantId },
      create: { tenantId: f.tenantId, folioPrefix: 'C3', nextFolioNumber: 1 },
      update: { folioPrefix: 'C3', nextFolioNumber: 1 },
    });
    const legacy = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(p.id, 1)]),
    );
    expect([legacy.status, legacy.body.folio]).toEqual([201, 'C31']);

    // "C" from 31 (or from any number whose sequence reaches 31) would
    // re-issue "C31", although no receipt uses prefix "C".
    for (const nextFolioNumber of [31, 2]) {
      const clash = await settings({ nextFolioNumber });
      expect([clash.status, clash.body.error]).toEqual([
        409,
        'FOLIO_NUMBER_IN_USE',
      ]);
    }
    const free = await settings({ nextFolioNumber: 32 });
    expect(free.status).toBe(200);

    // If a stored setting still points at a used folio, the unique index
    // answers 409 FOLIO_NUMBER_IN_USE (not 500) and nothing is written.
    await db.procurementReceivingSettings.update({
      where: { tenantId: f.tenantId },
      data: { nextFolioNumber: 31 },
    });
    const before = await evidence(f.tenantId);
    const collided = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(p.id, 1)]),
    );
    expect([collided.status, collided.body.error]).toEqual([
      409,
      'FOLIO_NUMBER_IN_USE',
    ]);
    expect(await evidence(f.tenantId)).toEqual(before);
  });

  it('S6 — line totals use the exact unit cost × quantity, rounded once per line', async () => {
    const f = await seed();
    const plain = await f.product({ ivaRate: 'IVA_16' });
    const other = await f.product({ ivaRate: 'IVA_16' });
    const res = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [
        line(plain.id, 100, {
          unitCost: { amount: '0.125', taxBasis: 'EXCLUDES_TAX' },
        }),
        line(other.id, 100, {
          unitCost: { amount: '0.01', taxBasis: 'INCLUDES_TAX' },
        }),
      ]),
    );
    expect(res.status).toBe(201);
    expect(
      res.body.lines.map((l: Json) => [
        l.unitCostNetCents,
        l.subtotalCents,
        l.taxCents,
      ]),
    ).toEqual([
      [13, 1250, 200],
      [1, 86, 14],
    ]);
    expect(res.body.totals).toEqual({
      subtotalCents: 1336,
      taxCents: 214,
      totalCents: 1550,
    });
    // The product cost keeps the per-unit net cost rounded to cents.
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: plain.id } }))
        .purchaseNetCostCents,
    ).toBe(13);
  });

  it('S4 (T1 minimum) — over-receipt: note required by default, BLOCK and tolerance', async () => {
    const f = await seed();
    const p = await f.product();
    const order = await confirmedOrder(f, [
      { productId: p.id, quantity: '10' },
    ]);
    const orderLineId = order.lines[0].lineId as string;
    const post = (orderId: string, lines: Json[]) =>
      f.call('post', '/procurement/goods-receipts', {
        ...receiptBody(f, lines),
        orderId,
      });
    const before = await evidence(f.tenantId);
    const noNote = await post(order.id, [line(p.id, 12, { orderLineId })]);
    expect([noNote.status, noNote.body.error]).toEqual([
      400,
      'OVER_RECEIPT_NOTE_REQUIRED',
    ]);
    expect(await evidence(f.tenantId)).toEqual(before);
    const noted = await post(order.id, [
      line(p.id, 12, { orderLineId, overReceiptNote: 'llegaron 2 de más' }),
    ]);
    expect(noted.status).toBe(201);
    expect(noted.body.lines[0]).toMatchObject({
      overReceiptQuantity: 2,
      overReceiptNote: 'llegaron 2 de más',
    });
    const received = await f.call(
      'get',
      `/procurement/purchase-orders/${order.id}`,
    );
    expect(received.body.status).toBe('RECEIVED');
    expect(received.body.lines[0]).toMatchObject({
      receivedQuantity: '12',
      pendingQuantity: '0',
    });

    const settings = (policy: string, tolerance: number, version: number) =>
      f.call('put', '/procurement/receiving-settings', {
        folioPrefix: 'C',
        nextFolioNumber: 100,
        overReceiptPolicy: policy,
        overReceiptTolerancePercent: tolerance,
        defaultCostPolicy: 'LAST_COST',
        expectedVersion: version,
      });
    expect((await settings('BLOCK', 0, 1)).status).toBe(200);
    const blockedOrder = await confirmedOrder(f, [
      { productId: p.id, quantity: '10' },
    ]);
    const blocked = await post(blockedOrder.id, [
      line(p.id, 11, {
        orderLineId: blockedOrder.lines[0].lineId,
        overReceiptNote: 'nota',
      }),
    ]);
    expect([blocked.status, blocked.body.error]).toEqual([
      409,
      'OVER_RECEIPT_BLOCKED',
    ]);
    expect((await settings('ALLOW_WITH_TOLERANCE', 10, 2)).status).toBe(200);
    const exceeded = await post(blockedOrder.id, [
      line(p.id, 12, { orderLineId: blockedOrder.lines[0].lineId }),
    ]);
    expect([exceeded.status, exceeded.body.error]).toEqual([
      409,
      'OVER_RECEIPT_TOLERANCE_EXCEEDED',
    ]);
    const within = await post(blockedOrder.id, [
      line(p.id, 11, { orderLineId: blockedOrder.lines[0].lineId }),
    ]);
    expect(within.status).toBe(201);
    expect(within.body.lines[0].overReceiptQuantity).toBe(1);
  });

  it('S5 — closes a line and then the order short; a closed order receives nothing more', async () => {
    const f = await seed();
    const p = await f.product();
    const q = await f.product();
    const order = await confirmedOrder(f, [
      { productId: p.id, quantity: '5' },
      { productId: q.id, quantity: '3' },
    ]);
    const [l1, l2] = order.lines.map((l: Json) => l.lineId as string);
    const receipt = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [line(p.id, 2, { orderLineId: l1 })]),
      orderId: order.id,
    });
    expect(receipt.status).toBe(201);
    const v1 = (await f.call('get', `/procurement/purchase-orders/${order.id}`))
      .body as Json;

    const lineClose = await f.call(
      'post',
      `/procurement/purchase-orders/${order.id}/close`,
      { expectedVersion: v1.version, reason: 'Ya no lo surten', lineIds: [l2] },
    );
    expect(lineClose.status).toBe(200);
    expect(lineClose.body.status).toBe('PARTIALLY_RECEIVED');
    expect(lineClose.body.lines[1]).toMatchObject({
      closedQuantity: '3',
      pendingQuantity: '0',
    });

    const stale = await f.call(
      'post',
      `/procurement/purchase-orders/${order.id}/close`,
      { expectedVersion: v1.version, reason: 'otra vez' },
    );
    expect([stale.status, stale.body.error]).toEqual([409, 'VERSION_CONFLICT']);

    const closeBody = {
      expectedVersion: lineClose.body.version,
      reason: 'Cerrar con faltante',
    };
    const closed = await f.call(
      'post',
      `/procurement/purchase-orders/${order.id}/close`,
      closeBody,
      'close-all',
    );
    expect(closed.status).toBe(200);
    expect(closed.body).toMatchObject({
      status: 'CLOSED',
      closeReason: 'Cerrar con faltante',
      closedBy: { displayName: 'Rita Recibe' },
    });
    expect(closed.body.lines[0]).toMatchObject({
      receivedQuantity: '2',
      closedQuantity: '3',
      pendingQuantity: '0',
    });
    const replay = await f.call(
      'post',
      `/procurement/purchase-orders/${order.id}/close`,
      closeBody,
      'close-all',
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(closed.body);
    const again = await f.call(
      'post',
      `/procurement/purchase-orders/${order.id}/close`,
      { expectedVersion: closed.body.version, reason: 'x' },
    );
    expect([again.status, again.body.error]).toEqual([
      409,
      'ORDER_STATE_CONFLICT',
    ]);
    const late = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [line(p.id, 1, { orderLineId: l1 })]),
      orderId: order.id,
    });
    expect([late.status, late.body.error]).toEqual([
      409,
      'ORDER_NOT_RECEIVABLE',
    ]);
  });

  it('S5 — an order with receipts cannot be cancelled; drafts are not receivable', async () => {
    const f = await seed();
    const p = await f.product();
    const order = await confirmedOrder(f, [{ productId: p.id, quantity: '5' }]);
    const receipt = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [
        line(p.id, 1, { orderLineId: order.lines[0].lineId }),
      ]),
      orderId: order.id,
    });
    expect(receipt.status).toBe(201);
    const current = (
      await f.call('get', `/procurement/purchase-orders/${order.id}`)
    ).body as Json;
    const before = await evidence(f.tenantId);
    const cancel = await f.call(
      'post',
      `/procurement/purchase-orders/${order.id}/cancel`,
      { expectedVersion: current.version },
    );
    expect(cancel.status).toBe(409);
    expect(cancel.body).toEqual({
      statusCode: 409,
      error: 'ORDER_HAS_RECEIPTS',
    });
    expect(await evidence(f.tenantId)).toEqual(before);

    const draft = await f.call('post', '/procurement/purchase-orders', {
      supplierId: f.supplierId,
      note: null,
      location: { detail: null },
      lines: [],
    });
    const notReceivable = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [line(p.id, 1)]),
      orderId: draft.body.id,
    });
    expect([notReceivable.status, notReceivable.body.error]).toEqual([
      409,
      'ORDER_NOT_RECEIVABLE',
    ]);
  });

  it('S9 — payment PATCH with version CAS, replay and outside-order lines', async () => {
    const f = await seed();
    const p = await f.product();
    const extra = await f.product();
    const order = await confirmedOrder(f, [{ productId: p.id, quantity: '5' }]);
    const created = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(
        f,
        [
          line(p.id, 1, { orderLineId: order.lines[0].lineId }),
          line(extra.id, 1),
        ],
        { payment: { status: 'OWED', dueDate: '2026-12-31' } },
      ),
      orderId: order.id,
    });
    expect(created.status).toBe(201);
    expect(created.body.lines.map((l: Json) => l.outsideOrder)).toEqual([
      false,
      true,
    ]);
    const path = `/procurement/goods-receipts/${created.body.id}/payment`;
    const paid = await f.call(
      'patch',
      path,
      { expectedVersion: 1, status: 'PAID' },
      'pay-1',
    );
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({
      version: 2,
      payment: { status: 'PAID', dueDate: null },
    });
    const replay = await f.call(
      'patch',
      path,
      { expectedVersion: 1, status: 'PAID' },
      'pay-1',
    );
    expect(replay.body).toEqual(paid.body);
    const conflict = await f.call('patch', path, {
      expectedVersion: 1,
      status: 'OWED',
      dueDate: '2027-01-15',
    });
    expect([conflict.status, conflict.body.error]).toEqual([
      409,
      'VERSION_CONFLICT',
    ]);
    const owed = await f.call('patch', path, {
      expectedVersion: 2,
      status: 'OWED',
      dueDate: '2027-01-15',
    });
    expect(owed.body).toMatchObject({
      version: 3,
      payment: { status: 'OWED', dueDate: '2027-01-15' },
    });
    // dueDate omitted keeps the current value; null clears it.
    const kept = await f.call('patch', path, {
      expectedVersion: 3,
      status: 'OWED',
    });
    expect(kept.body.payment).toMatchObject({ dueDate: '2027-01-15' });
    const cleared = await f.call('patch', path, {
      expectedVersion: 4,
      status: 'OWED',
      dueDate: null,
    });
    expect(cleared.body).toMatchObject({
      version: 5,
      payment: { status: 'OWED', dueDate: null },
    });
    const missing = await f.call(
      'patch',
      `/procurement/goods-receipts/${randomUUID()}/payment`,
      { expectedVersion: 1, status: 'PAID' },
    );
    expect(missing.status).toBe(404);
  });

  it('replays the same key once and rejects key reuse with another body', async () => {
    const f = await seed();
    const p = await f.product();
    const body = receiptBody(f, [line(p.id, 3)]);
    const first = await f.call(
      'post',
      '/procurement/goods-receipts',
      body,
      'r1',
    );
    expect(first.status).toBe(201);
    const replay = await f.call(
      'post',
      '/procurement/goods-receipts',
      body,
      'r1',
    );
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    const before = await evidence(f.tenantId);
    const reused = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(p.id, 4)]),
      'r1',
    );
    expect([reused.status, reused.body.error]).toEqual([
      409,
      'IDEMPOTENCY_KEY_REUSED',
    ]);
    const noKey = await f.call(
      'post',
      '/procurement/goods-receipts',
      body,
      null,
    );
    expect([noKey.status, noKey.body.error]).toEqual([400, 'MALFORMED']);
    expect(await evidence(f.tenantId)).toEqual(before);
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: p.id } })).quantity,
    ).toBe(3);
    expect(
      await db.procurementGoodsReceipt.count({
        where: { tenantId: f.tenantId },
      }),
    ).toBe(1);
  });

  it('PO lines always carry useLotsAndExpirations, read live (doc 69 §2)', async () => {
    const f = await seed();
    const lotted = await f.product({ useLotsAndExpirations: true });
    const plain = await f.product();
    // bulk-procurement-read-gaps: bulk flags read live from the product.
    const bulk = await f.product({
      unit: 'LITRO',
      soldInBulk: true,
      quantityScale: 1000,
    });
    const order = await confirmedOrder(f, [
      { productId: lotted.id, quantity: '2' },
      { productId: plain.id, quantity: '2' },
      { productId: bulk.id, quantity: '1.5', unit: 'LITRO' },
    ]);
    const bulkFields = (l: Json) => [
      l.useLotsAndExpirations,
      l.soldInBulk,
      l.quantityScale,
      l.displayUnit,
    ];
    const expected = [
      [true, false, 1, null],
      [false, false, 1, null],
      [false, true, 1000, 'l'],
    ];
    expect(order.lines.map(bulkFields)).toEqual(expected);
    const detail = await f.call(
      'get',
      `/procurement/purchase-orders/${order.id}`,
    );
    expect(detail.body.lines.map(bulkFields)).toEqual(expected);
    const list = await f.call('get', '/procurement/purchase-orders');
    expect(list.status).toBe(200);
  });

  it('lists receipts as { items, total, page, limit } with filters', async () => {
    const f = await seed();
    const p = await f.product();
    const other = await db.procurementSupplier.create({
      data: { tenantId: f.tenantId, displayName: 'Otro', status: 'ACTIVE' },
    });
    const post = (extra: Json) =>
      f.call('post', '/procurement/goods-receipts', {
        ...receiptBody(f, [line(p.id, 1)]),
        ...extra,
      });
    const a = await post({ receivedAt: '2026-12-01T10:00:00-06:00' });
    const b = await post({
      receivedAt: '2026-12-02T23:30:00-06:00',
      payment: { status: 'OWED' },
    });
    const c = await post({
      supplierId: other.id,
      receivedAt: '2026-12-03T10:00:00-06:00',
    });
    expect([a.status, b.status, c.status]).toEqual([201, 201, 201]);
    const all = await f.call('get', '/procurement/goods-receipts');
    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({ total: 3, page: 1, limit: 25 });
    expect(all.body.items.map((item: Json) => item.id)).toEqual([
      c.body.id,
      b.body.id,
      a.body.id,
    ]);
    expect(all.body.items[0]).toEqual(c.body);
    const paged = await f.call(
      'get',
      '/procurement/goods-receipts?page=2&limit=2',
    );
    expect(paged.body).toMatchObject({ total: 3, page: 2, limit: 2 });
    expect(paged.body.items.map((item: Json) => item.id)).toEqual([a.body.id]);
    const owed = await f.call(
      'get',
      '/procurement/goods-receipts?paymentStatus=OWED',
    );
    expect(owed.body.items.map((item: Json) => item.id)).toEqual([b.body.id]);
    const bySupplier = await f.call(
      'get',
      `/procurement/goods-receipts?supplierId=${other.id}&status=ACTIVE`,
    );
    expect(bySupplier.body.total).toBe(1);
    // 23:30 Mexico City on Dec 2 is Dec 3 UTC: business days filter locally.
    const range = await f.call(
      'get',
      '/procurement/goods-receipts?from=2026-12-02&to=2026-12-02',
    );
    expect(range.body.items.map((item: Json) => item.id)).toEqual([b.body.id]);
    const bad = await f.call('get', '/procurement/goods-receipts?limit=0');
    expect([bad.status, bad.body.error]).toEqual([400, 'MALFORMED']);
  });

  it('serializes concurrent receipts on the same order line: never over-receives under BLOCK', async () => {
    const f = await seed();
    const p = await f.product({ quantity: 0 });
    const put = await f.call('put', '/procurement/receiving-settings', {
      folioPrefix: 'C',
      nextFolioNumber: 1,
      overReceiptPolicy: 'BLOCK',
      overReceiptTolerancePercent: 0,
      defaultCostPolicy: 'LAST_COST',
      expectedVersion: 1,
    });
    expect(put.status).toBe(200);
    const order = await confirmedOrder(f, [{ productId: p.id, quantity: '5' }]);
    const body = {
      ...receiptBody(f, [
        line(p.id, 5, { orderLineId: order.lines[0].lineId }),
      ]),
      orderId: order.id,
    };
    const results = await Promise.all([
      f.call('post', '/procurement/goods-receipts', body, 'race-a'),
      f.call('post', '/procurement/goods-receipts', body, 'race-b'),
    ]);
    expect(results.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(results.find((res) => res.status === 409)?.body.error).toBe(
      'OVER_RECEIPT_BLOCKED',
    );
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: p.id } })).quantity,
    ).toBe(5);
    const folios = await db.procurementGoodsReceipt.findMany({
      where: { tenantId: f.tenantId },
      select: { folio: true },
    });
    expect(folios).toEqual([{ folio: 'C1' }]);
  });

  it('a supplier with purchases cannot be deleted', async () => {
    const f = await seed();
    const p = await f.product();
    const res = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(p.id, 1)]),
    );
    expect(res.status).toBe(201);
    await expect(
      cls.runWith(
        { tenantId: f.tenantId, userId: f.actorId, isSuperAdmin: false },
        () => suppliers.delete(f.supplierId, 'del', { expectedVersion: 1 }),
      ),
    ).rejects.toMatchObject({ code: 'SUPPLIER_HAS_PURCHASE_ORDERS' });
  });

  it('S11 — receive, read, payment, closure and settings are separate grants (403)', async () => {
    const owner = await seed();
    const p = await owner.product();
    const created = await owner.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(owner, [line(p.id, 1)]),
    );
    expect(created.status).toBe(201);
    // Same tenant, a reader-only member.
    const reader = await seed([['read', 'ProcurementGoodsReceipt']]);
    await db.tenantMembership.deleteMany({
      where: { userId: reader.actorId },
    });
    await db.tenantMembership.create({
      data: {
        tenantId: owner.tenantId,
        userId: reader.actorId,
        roleId: (
          await db.role.create({
            data: {
              tenantId: owner.tenantId,
              name: `Reader ${randomUUID()}`,
              permissions: {
                create: [
                  {
                    permission: {
                      connect: {
                        subject_action: {
                          subject: 'ProcurementGoodsReceipt',
                          action: 'read',
                        },
                      },
                    },
                  },
                ],
              },
            },
          })
        ).id,
      },
    });
    const asReader = (
      method: 'get' | 'post' | 'put' | 'patch',
      path: string,
      body?: unknown,
    ) => {
      let req = request(server())
        [method](path)
        .set(
          'x-test-user',
          JSON.stringify({
            userId: reader.actorId,
            email: 'r@x.invalid',
            tenantId: owner.tenantId,
            tenantSlug: owner.tenantId,
            isSuperAdmin: false,
          }),
        )
        .set('Idempotency-Key', randomUUID());
      if (body !== undefined) req = req.send(body as object);
      return req;
    };
    const before = await evidence(owner.tenantId);
    expect(
      (await asReader('get', `/procurement/goods-receipts/${created.body.id}`))
        .status,
    ).toBe(200);
    const forbidden = await Promise.all([
      asReader(
        'post',
        '/procurement/goods-receipts',
        receiptBody(owner, [line(p.id, 1)]),
      ),
      asReader(
        'patch',
        `/procurement/goods-receipts/${created.body.id}/payment`,
        {
          expectedVersion: 1,
          status: 'OWED',
        },
      ),
      asReader('post', `/procurement/purchase-orders/${randomUUID()}/close`, {
        expectedVersion: 1,
        reason: 'x',
      }),
      asReader('get', '/procurement/receiving-settings'),
      asReader('put', '/procurement/receiving-settings', {
        folioPrefix: 'C',
        nextFolioNumber: 1,
        overReceiptPolicy: 'BLOCK',
        overReceiptTolerancePercent: 0,
        defaultCostPolicy: 'LAST_COST',
        expectedVersion: 1,
      }),
    ]);
    expect(forbidden.map((res) => [res.status, res.body.error])).toEqual(
      Array(5).fill([403, 'FORBIDDEN']),
    );
    expect(await evidence(owner.tenantId)).toEqual(before);
  });

  // ---------------------------------------------------------------------------
  // T2 — S8 reversal (doc 69 §3.2)
  // ---------------------------------------------------------------------------

  const inTenant = <T>(f: Fixture, work: () => Promise<T>): Promise<T> =>
    cls.runWith(
      { tenantId: f.tenantId, userId: f.actorId, isSuperAdmin: false },
      () => tenantDb.runInTransaction(work),
    );
  const sell = (
    f: Fixture,
    items: Array<{
      productId: string;
      variantId?: string | null;
      quantity: number;
    }>,
  ) =>
    inTenant(f, () =>
      writer.charge(items, {
        saleId: randomUUID(),
        actor: { id: null, displayName: 'Caja' },
      }),
    );
  const reverse = (
    f: Fixture,
    receiptId: string,
    body: Json,
    key?: string | null,
  ) =>
    f.call(
      'post',
      `/procurement/goods-receipts/${receiptId}/reverse`,
      body,
      key,
    );
  const reversalRows = (tenantId: string, groupId: string) =>
    db.stockMovement.findMany({
      where: { tenantId, groupId, type: 'PURCHASE_RECEIPT_REVERSAL' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

  it('S8 — reverses a receipt against an order: stock, lots (kept at 0), order back to CONFIRMED, receipt REVERSED, kardex, cost kept', async () => {
    const f = await seed();
    const plain = await f.product({
      quantity: 10,
      purchaseNetCostCents: 10000,
      purchaseGrossCostCents: 11600,
    });
    const lotted = await f.product({
      useLotsAndExpirations: true,
      quantity: 3,
    });
    const existing = await db.lot.create({
      data: {
        tenantId: f.tenantId,
        productId: lotted.id,
        lotNumber: 'L-OLD',
        quantity: 3,
        expirationDate: new Date('2027-06-30T00:00:00.000Z'),
      },
    });
    const order = await confirmedOrder(f, [
      { productId: plain.id, quantity: '5' },
      { productId: lotted.id, quantity: '6' },
    ]);
    const [l1, l2] = order.lines.map((l: Json) => l.lineId as string);
    const created = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [
        line(plain.id, 5, { orderLineId: l1 }),
        line(lotted.id, 6, {
          orderLineId: l2,
          lots: [
            { lotNumber: 'L-OLD', expirationDate: '2027-06-30', quantity: 4 },
            { lotNumber: 'L-NEW', expirationDate: '2027-08-31', quantity: 2 },
          ],
        }),
      ]),
      orderId: order.id,
    });
    expect(created.status).toBe(201);
    const received = (
      await f.call('get', `/procurement/purchase-orders/${order.id}`)
    ).body as Json;
    expect(received.status).toBe('RECEIVED');
    const newLotId = created.body.lines[1].lots[1].lotId as string;

    const body = { expectedVersion: 1, reason: 'Proveedor equivocado' };
    const res = await reverse(f, created.body.id, body, 'rev-1');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: created.body.id,
      status: 'REVERSED',
      version: 2,
      reversedBy: { displayName: 'Rita Recibe' },
      reverseReason: 'Proveedor equivocado',
      costReverted: false,
      lines: [
        { previousCostNetCents: 10000, newCostNetCents: 12000 },
        expect.objectContaining({ receivedQuantity: 6 }),
      ],
    });
    expect(typeof res.body.reversedAt).toBe('string');

    // Stock back; the lot the receipt created stays at 0; cost not reverted.
    const p1 = await db.product.findUniqueOrThrow({ where: { id: plain.id } });
    expect(p1).toMatchObject({ quantity: 10, purchaseNetCostCents: 12000 });
    const p2 = await db.product.findUniqueOrThrow({ where: { id: lotted.id } });
    expect(p2.quantity).toBe(3);
    const lots = await db.lot.findMany({
      where: { productId: lotted.id },
      orderBy: { lotNumber: 'asc' },
    });
    expect(lots.map((l) => [l.id, l.lotNumber, l.quantity])).toEqual([
      [newLotId, 'L-NEW', 0],
      [existing.id, 'L-OLD', 3],
    ]);

    // Kardex: inverse rows, same group as the receipt.
    const rows = await reversalRows(f.tenantId, created.body.id);
    expect(
      rows.map((m) => [
        m.productId,
        m.bucketKind,
        m.lotNumber,
        m.delta,
        m.balanceAfter,
        m.groupType,
        m.actorDisplayName,
      ]),
    ).toEqual([
      [
        plain.id,
        'PRODUCT_UNTRACKED',
        null,
        -5,
        10,
        'PURCHASE_RECEIPT',
        'Rita Recibe',
      ],
      [lotted.id, 'LOT', 'L-OLD', -4, 3, 'PURCHASE_RECEIPT', 'Rita Recibe'],
      [lotted.id, 'LOT', 'L-NEW', -2, 0, 'PURCHASE_RECEIPT', 'Rita Recibe'],
    ]);

    // The order goes back: nothing received, everything pending, new version.
    const after = (
      await f.call('get', `/procurement/purchase-orders/${order.id}`)
    ).body as Json;
    expect(after.status).toBe('CONFIRMED');
    expect(after.version).toBe(received.version + 1);
    expect(
      after.lines.map((l: Json) => [l.receivedQuantity, l.pendingQuantity]),
    ).toEqual([
      ['0', '5'],
      ['0', '6'],
    ]);
    const audits = await db.procurementPurchaseOrderAudit.findMany({
      where: { tenantId: f.tenantId, orderId: order.id },
      orderBy: { orderVersion: 'asc' },
    });
    expect(audits.map((a) => a.operation)).toEqual([
      'CREATE',
      'CONFIRM',
      'RECEIVE',
      'RECEIPT_REVERSAL',
    ]);

    // Detail and list read the reversed receipt (no costReverted there).
    const detail = await f.call(
      'get',
      `/procurement/goods-receipts/${created.body.id}`,
    );
    expect(res.body.costReverted).toBe(false);
    expect(detail.body).toEqual({ ...res.body, costReverted: undefined });
    expect(Object.hasOwn(detail.body as Json, 'costReverted')).toBe(false);
    const reversedList = await f.call(
      'get',
      '/procurement/goods-receipts?status=REVERSED',
    );
    expect(reversedList.body.total).toBe(1);

    // Same key + body replays; same key + other body is reuse; new key is a repeat.
    const before = await evidence(f.tenantId);
    const replay = await reverse(f, created.body.id, body, 'rev-1');
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(res.body);
    const reused = await reverse(
      f,
      created.body.id,
      { expectedVersion: 1, reason: 'otro' },
      'rev-1',
    );
    expect([reused.status, reused.body.error]).toEqual([
      409,
      'IDEMPOTENCY_KEY_REUSED',
    ]);
    const again = await reverse(f, created.body.id, body);
    expect(again.status).toBe(409);
    expect(again.body).toEqual({
      statusCode: 409,
      error: 'RECEIPT_ALREADY_REVERSED',
    });
    const againFresh = await reverse(f, created.body.id, {
      expectedVersion: 2,
      reason: 'x',
    });
    expect([againFresh.status, againFresh.body.error]).toEqual([
      409,
      'RECEIPT_ALREADY_REVERSED',
    ]);
    expect(await evidence(f.tenantId)).toEqual(before);

    // With no active receipt left the order can be cancelled again.
    const cancel = await f.call(
      'post',
      `/procurement/purchase-orders/${order.id}/cancel`,
      { expectedVersion: after.version },
    );
    expect(cancel.status).toBe(200);
  });

  it('S8 — reversing the second of two receipts leaves the order PARTIALLY_RECEIVED; then the first returns it to CONFIRMED', async () => {
    const f = await seed();
    const p = await f.product();
    const extra = await f.product();
    const order = await confirmedOrder(f, [{ productId: p.id, quantity: '5' }]);
    const orderLineId = order.lines[0].lineId as string;
    const first = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [line(p.id, 2, { orderLineId })]),
      orderId: order.id,
    });
    const second = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [line(p.id, 3, { orderLineId }), line(extra.id, 1)]),
      orderId: order.id,
    });
    expect([first.status, second.status]).toEqual([201, 201]);
    const full = (
      await f.call('get', `/procurement/purchase-orders/${order.id}`)
    ).body as Json;
    expect(full.status).toBe('RECEIVED');

    const r2 = await reverse(f, second.body.id, {
      expectedVersion: 1,
      reason: 'Llegó dañado',
    });
    expect(r2.status).toBe(200);
    const partial = (
      await f.call('get', `/procurement/purchase-orders/${order.id}`)
    ).body as Json;
    expect(partial).toMatchObject({
      status: 'PARTIALLY_RECEIVED',
      version: full.version + 1,
    });
    expect(partial.lines[0]).toMatchObject({
      receivedQuantity: '2',
      pendingQuantity: '3',
    });
    const [pAfter, extraAfter] = await Promise.all([
      db.product.findUniqueOrThrow({ where: { id: p.id } }),
      db.product.findUniqueOrThrow({ where: { id: extra.id } }),
    ]);
    expect([pAfter.quantity, extraAfter.quantity]).toEqual([2, 0]);

    const r1 = await reverse(f, first.body.id, {
      expectedVersion: 1,
      reason: 'Todo mal',
    });
    expect(r1.status).toBe(200);
    const confirmed = (
      await f.call('get', `/procurement/purchase-orders/${order.id}`)
    ).body as Json;
    expect(confirmed.status).toBe('CONFIRMED');
    expect(confirmed.lines[0]).toMatchObject({
      receivedQuantity: '0',
      pendingQuantity: '5',
    });
    // The order is receivable again.
    const again = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [line(p.id, 5, { orderLineId })]),
      orderId: order.id,
    });
    expect(again.status).toBe(201);
  });

  it('S8 — a CLOSED order stays CLOSED: the reversed quantity is closed too (pending stays 0)', async () => {
    const f = await seed();
    const p = await f.product();
    const order = await confirmedOrder(f, [{ productId: p.id, quantity: '5' }]);
    const receipt = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [
        line(p.id, 2, { orderLineId: order.lines[0].lineId }),
      ]),
      orderId: order.id,
    });
    expect(receipt.status).toBe(201);
    const current = (
      await f.call('get', `/procurement/purchase-orders/${order.id}`)
    ).body as Json;
    const closed = await f.call(
      'post',
      `/procurement/purchase-orders/${order.id}/close`,
      { expectedVersion: current.version, reason: 'Ya no surten' },
    );
    expect(closed.body.status).toBe('CLOSED');

    const res = await reverse(f, receipt.body.id, {
      expectedVersion: 1,
      reason: 'Devolución',
    });
    expect(res.status).toBe(200);
    const after = (
      await f.call('get', `/procurement/purchase-orders/${order.id}`)
    ).body as Json;
    expect(after).toMatchObject({
      status: 'CLOSED',
      version: closed.body.version + 1,
      closeReason: 'Ya no surten',
    });
    expect(after.lines[0]).toMatchObject({
      receivedQuantity: '0',
      closedQuantity: '5',
      pendingQuantity: '0',
    });
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: p.id } })).quantity,
    ).toBe(0);
  });

  it('S8 — reverses a direct purchase (variant, service line) without touching any order', async () => {
    const f = await seed();
    const withVariants = await f.product({ hasVariants: true });
    const variant = await db.variant.create({
      data: {
        tenantId: f.tenantId,
        productId: withVariants.id,
        name: 'Rojo',
        quantity: 1,
      },
    });
    const service = await f.product({ type: 'SERVICE', useStock: false });
    const created = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [
        line(withVariants.id, 4, { variantId: variant.id }),
        line(service.id, 1),
      ]),
    );
    expect(created.status).toBe(201);
    const audits = await db.procurementPurchaseOrderAudit.count({
      where: { tenantId: f.tenantId },
    });
    const res = await reverse(f, created.body.id, {
      expectedVersion: 1,
      reason: 'Captura duplicada',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      orderId: null,
      status: 'REVERSED',
      costReverted: false,
    });
    expect(
      (await db.variant.findUniqueOrThrow({ where: { id: variant.id } }))
        .quantity,
    ).toBe(1);
    const rows = await reversalRows(f.tenantId, created.body.id);
    expect(rows.map((m) => [m.variantId, m.bucketKind, m.delta])).toEqual([
      [variant.id, 'VARIANT', -4],
    ]);
    expect(
      await db.procurementPurchaseOrderAudit.count({
        where: { tenantId: f.tenantId },
      }),
    ).toBe(audits);
  });

  it('S8 — consumed stock: 409 RECEIPT_STOCK_CONSUMED with every shortage and nothing changes', async () => {
    const f = await seed();
    const plain = await f.product();
    const lotted = await f.product({ useLotsAndExpirations: true });
    const withVariants = await f.product({ hasVariants: true });
    const variant = await db.variant.create({
      data: {
        tenantId: f.tenantId,
        productId: withVariants.id,
        name: 'Azul',
        quantity: 0,
      },
    });
    const created = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [
        line(plain.id, 5),
        line(lotted.id, 6, {
          lots: [
            { lotNumber: 'A', expirationDate: '2027-03-31', quantity: 4 },
            { lotNumber: 'B', expirationDate: '2027-09-30', quantity: 2 },
          ],
        }),
        line(withVariants.id, 3, { variantId: variant.id }),
      ]),
    );
    expect(created.status).toBe(201);
    const lotA = created.body.lines[1].lots[0].lotId as string;
    // Sales: plain −4, lotted −3 (FEFO from lot A), variant −3.
    await sell(f, [
      { productId: plain.id, quantity: 4 },
      { productId: lotted.id, quantity: 3 },
      { productId: withVariants.id, variantId: variant.id, quantity: 3 },
    ]);
    const before = await evidence(f.tenantId);
    const res = await reverse(f, created.body.id, {
      expectedVersion: 1,
      reason: 'Devolución',
    });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      statusCode: 409,
      error: 'RECEIPT_STOCK_CONSUMED',
      details: {
        shortages: [
          {
            productId: plain.id,
            variantId: null,
            lotId: null,
            required: 5,
            available: 1,
            quantityScale: 1,
            displayUnit: null,
            requiredDisplay: '5',
            availableDisplay: '1',
          },
          {
            productId: lotted.id,
            variantId: null,
            lotId: lotA,
            required: 4,
            available: 1,
            quantityScale: 1,
            displayUnit: null,
            requiredDisplay: '4',
            availableDisplay: '1',
          },
          {
            productId: withVariants.id,
            variantId: variant.id,
            lotId: null,
            required: 3,
            available: 0,
            quantityScale: 1,
            displayUnit: null,
            requiredDisplay: '3',
            availableDisplay: '0',
          },
        ],
      },
    });
    expect(await evidence(f.tenantId)).toEqual(before);
  });

  it('S8 — backorder reservations are not available: the reversal waits until they are released', async () => {
    const f = await seed();
    const p = await f.product();
    const created = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(p.id, 5)]),
    );
    expect(created.status).toBe(201);
    const backorderId = randomUUID();
    const actor = { id: null, displayName: 'Sistema' };
    await inTenant(f, () =>
      writer.reserveBackorder({
        backorderId,
        productId: p.id,
        variantId: null,
        quantity: 2,
        actor,
      }),
    );
    const before = await evidence(f.tenantId);
    const blocked = await reverse(f, created.body.id, {
      expectedVersion: 1,
      reason: 'Devolución',
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.details.shortages).toEqual([
      {
        productId: p.id,
        variantId: null,
        lotId: null,
        required: 5,
        available: 3,
        quantityScale: 1,
        displayUnit: null,
        requiredDisplay: '5',
        availableDisplay: '3',
      },
    ]);
    expect(await evidence(f.tenantId)).toEqual(before);

    await inTenant(f, () => writer.releaseBackorder({ backorderId, actor }));
    const ok = await reverse(f, created.body.id, {
      expectedVersion: 1,
      reason: 'Devolución',
    });
    expect(ok.status).toBe(200);
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: p.id } })).quantity,
    ).toBe(0);
  });

  it('S8 — concurrent reversals with different keys remove the stock once', async () => {
    const f = await seed();
    const p = await f.product({ quantity: 1 });
    const order = await confirmedOrder(f, [{ productId: p.id, quantity: '4' }]);
    const created = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [
        line(p.id, 4, { orderLineId: order.lines[0].lineId }),
      ]),
      orderId: order.id,
    });
    expect(created.status).toBe(201);
    const body = { expectedVersion: 1, reason: 'Devolución' };
    const results = await Promise.all([
      reverse(f, created.body.id, body, 'race-a'),
      reverse(f, created.body.id, body, 'race-b'),
    ]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(results.find((res) => res.status === 409)?.body.error).toBe(
      'RECEIPT_ALREADY_REVERSED',
    );
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: p.id } })).quantity,
    ).toBe(1);
    expect(await reversalRows(f.tenantId, created.body.id)).toHaveLength(1);
    const after = (
      await f.call('get', `/procurement/purchase-orders/${order.id}`)
    ).body as Json;
    expect(after.lines[0].receivedQuantity).toBe('0');
  });

  it('S8 — stale version, unknown receipt and malformed bodies change nothing', async () => {
    const f = await seed();
    const p = await f.product();
    const created = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(p.id, 2)]),
    );
    const paid = await f.call(
      'patch',
      `/procurement/goods-receipts/${created.body.id}/payment`,
      { expectedVersion: 1, status: 'OWED' },
    );
    expect(paid.body.version).toBe(2);
    const before = await evidence(f.tenantId);
    const stale = await reverse(f, created.body.id, {
      expectedVersion: 1,
      reason: 'x',
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ statusCode: 409, error: 'VERSION_CONFLICT' });
    const missing = await reverse(f, randomUUID(), {
      expectedVersion: 1,
      reason: 'x',
    });
    expect([missing.status, missing.body.error]).toEqual([404, 'NOT_FOUND']);
    for (const bad of [
      { expectedVersion: 2 },
      { expectedVersion: 2, reason: '   ' },
      { expectedVersion: 2, reason: 'x'.repeat(501) },
      { expectedVersion: 0, reason: 'x' },
      { expectedVersion: 2, reason: 'x', extra: true },
    ]) {
      const res = await reverse(f, created.body.id, bad);
      expect([res.status, res.body.error]).toEqual([400, 'MALFORMED']);
    }
    const noKey = await reverse(
      f,
      created.body.id,
      { expectedVersion: 2, reason: 'x' },
      null,
    );
    expect([noKey.status, noKey.body.error]).toEqual([400, 'MALFORMED']);
    expect(await evidence(f.tenantId)).toEqual(before);
  });

  it('S8/S9 — reversing voids an OWED payment (no due date, amount kept); a PAID one stays PAID with refundDue', async () => {
    const f = await seed();
    const p = await f.product();
    const owed = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(p.id, 2)], {
        payment: { status: 'OWED', dueDate: '2026-12-31' },
      }),
    );
    const paid = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(p.id, 3)]),
    );
    expect([owed.status, paid.status]).toEqual([201, 201]);
    expect([owed.body.refundDue, paid.body.refundDue]).toEqual([false, false]);

    const voided = await reverse(f, owed.body.id, {
      expectedVersion: 1,
      reason: 'Captura duplicada',
    });
    expect(voided.status).toBe(200);
    expect(voided.body).toMatchObject({
      status: 'REVERSED',
      version: 2,
      payment: {
        status: 'VOID',
        dueDate: null,
        amountCents: owed.body.totals.totalCents,
      },
      refundDue: false,
      costReverted: false,
    });
    const kept = await reverse(f, paid.body.id, {
      expectedVersion: 1,
      reason: 'Devolución al proveedor',
    });
    expect(kept.status).toBe(200);
    expect(kept.body).toMatchObject({
      status: 'REVERSED',
      payment: { status: 'PAID', dueDate: null },
      refundDue: true,
    });

    // Detail and list carry the same payment and refundDue.
    const detail = async (id: string) =>
      (await f.call('get', `/procurement/goods-receipts/${id}`)).body as Json;
    expect(await detail(owed.body.id)).toEqual({
      ...voided.body,
      costReverted: undefined,
    });
    expect((await detail(paid.body.id)).refundDue).toBe(true);
    const listed = async (status: string) =>
      (
        await f.call(
          'get',
          `/procurement/goods-receipts?paymentStatus=${status}`,
        )
      ).body.items.map((item: Json) => item.id);
    expect(await listed('VOID')).toEqual([owed.body.id]);
    expect(await listed('OWED')).toEqual([]);
    expect(await listed('PAID')).toEqual([paid.body.id]);

    // The payment of a reversed receipt is frozen: 409, nothing changes,
    // even with a stale version; VOID is never a PATCH/POST value.
    const before = await evidence(f.tenantId);
    for (const [id, body] of [
      [owed.body.id, { expectedVersion: 2, status: 'OWED' }],
      [owed.body.id, { expectedVersion: 2, status: 'PAID' }],
      [paid.body.id, { expectedVersion: 2, status: 'OWED' }],
      [paid.body.id, { expectedVersion: 1, status: 'OWED' }],
    ] as const) {
      const res = await f.call(
        'patch',
        `/procurement/goods-receipts/${id}/payment`,
        body,
      );
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        statusCode: 409,
        error: 'RECEIPT_ALREADY_REVERSED',
      });
    }
    const voidPatch = await f.call(
      'patch',
      `/procurement/goods-receipts/${paid.body.id}/payment`,
      { expectedVersion: 2, status: 'VOID' },
    );
    expect([voidPatch.status, voidPatch.body.error]).toEqual([
      400,
      'MALFORMED',
    ]);
    const voidPost = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(p.id, 1)], { payment: { status: 'VOID' } }),
    );
    expect([voidPost.status, voidPost.body.error]).toEqual([400, 'MALFORMED']);
    expect(await evidence(f.tenantId)).toEqual(before);

    // Storage invariant: a reversed receipt is never OWED, VOID is reversed only.
    await expect(
      db.$executeRaw`UPDATE "procurement_goods_receipts" SET "paymentStatus" = 'OWED' WHERE "id" = ${owed.body.id}`,
    ).rejects.toThrow(/gr_payment_check/);
    const active = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(p.id, 1)]),
    );
    await expect(
      db.$executeRaw`UPDATE "procurement_goods_receipts" SET "paymentStatus" = 'VOID' WHERE "id" = ${active.body.id}`,
    ).rejects.toThrow(/gr_payment_check/);
  });

  it('S11 — reversing needs create:ProcurementGoodsReceiptReversal (403, nothing changes)', async () => {
    const f = await seed(
      ALL_GRANTS.filter(
        ([, subject]) => subject !== 'ProcurementGoodsReceiptReversal',
      ),
    );
    const p = await f.product();
    const created = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(p.id, 2)]),
    );
    expect(created.status).toBe(201);
    const before = await evidence(f.tenantId);
    const res = await reverse(f, created.body.id, {
      expectedVersion: 1,
      reason: 'x',
    });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ statusCode: 403, error: 'FORBIDDEN' });
    expect(await evidence(f.tenantId)).toEqual(before);
  });
  // ---------------------------------------------------------------------------
  // bulk-selling / T3 (S7) — bulk («granel») products: kg / l in, grams stored
  // ---------------------------------------------------------------------------

  const bulkProduct = (f: Fixture, data: Json = {}) =>
    f.product({
      unit: 'KILOGRAMO',
      soldInBulk: true,
      quantityScale: 1000,
      ...data,
    });

  it('S7 bulk — receives 1.250 kg against a PO: 1250 g of stock, cost per kg (LAST_COST), kg on the order', async () => {
    const f = await seed();
    const croqueta = await bulkProduct(f, {
      quantity: 2000,
      purchaseNetCostCents: 6000,
      purchaseGrossCostCents: 6000,
    });
    const order = await confirmedOrder(f, [
      {
        productId: croqueta.id,
        quantity: '2.5',
        unit: 'KILOGRAMO',
        amount: '80.00',
      },
    ]);
    const res = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [
        line(croqueta.id, 1.25, {
          orderLineId: order.lines[0].lineId,
          unitCost: { amount: '80.00', taxBasis: 'EXCLUDES_TAX' },
          costPolicy: 'LAST_COST',
        }),
      ]),
      orderId: order.id,
    });
    expect(res.status).toBe(201);
    expect(res.body.lines[0]).toMatchObject({
      receivedQuantity: 1250,
      quantityScale: 1000,
      displayUnit: 'kg',
      receivedQuantityDisplay: '1.250',
      unitCostNetCents: 8000,
      previousCostNetCents: 6000,
      newCostNetCents: 8000,
      // $80.00 / kg × 1.250 kg = $100.00
      subtotalCents: 10000,
      overReceiptQuantity: 0,
      overReceiptQuantityDisplay: '0.000',
    });
    const product = await db.product.findUniqueOrThrow({
      where: { id: croqueta.id },
    });
    expect(product).toMatchObject({
      quantity: 3250,
      purchaseNetCostCents: 8000,
    });
    const movements = await db.stockMovement.findMany({
      where: { tenantId: f.tenantId, groupId: res.body.id },
    });
    expect(movements.map((m) => [m.delta, m.quantityScale])).toEqual([
      [1250, 1000],
    ]);
    const po = (await f.call('get', `/procurement/purchase-orders/${order.id}`))
      .body as Json;
    expect(po.status).toBe('PARTIALLY_RECEIVED');
    expect(po.lines[0].receivedQuantity).toBe('1.25');

    // The rest as a decimal string closes the order.
    const rest = await f.call('post', '/procurement/goods-receipts', {
      ...receiptBody(f, [
        line(croqueta.id, '1.250', { orderLineId: order.lines[0].lineId }),
      ]),
      orderId: order.id,
    });
    expect(rest.status).toBe(201);
    expect(rest.body.lines[0].receivedQuantity).toBe(1250);
    const done = (
      await f.call('get', `/procurement/purchase-orders/${order.id}`)
    ).body as Json;
    expect(done.status).toBe('RECEIVED');
  });

  it('S7 bulk — WEIGHTED_AVERAGE is per kg (grams weigh both sides) and INCLUDES_TAX works on kg', async () => {
    const f = await seed();
    // 2 kg on hand at $60.00 / kg; receive 1.250 kg at $80.00 / kg:
    // (2000 × 6000 + 1250 × 8000) / 3250 = 6769.23 → 6769 per kg.
    const croqueta = await bulkProduct(f, {
      quantity: 2000,
      ivaRate: 'IVA_16',
      purchaseNetCostCents: 6000,
      purchaseGrossCostCents: 6960,
    });
    const res = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [
        line(croqueta.id, '1.25', {
          unitCost: { amount: '92.80', taxBasis: 'INCLUDES_TAX' },
          costPolicy: 'WEIGHTED_AVERAGE',
        }),
      ]),
    );
    expect(res.status).toBe(201);
    expect(res.body.lines[0]).toMatchObject({
      receivedQuantity: 1250,
      unitCostNetCents: 8000,
      newCostNetCents: 6769,
      // gross 92.80 × 1.25 = 116.00; net 100.00; tax 16.00
      subtotalCents: 10000,
      taxCents: 1600,
    });
    expect(
      await db.product.findUniqueOrThrow({ where: { id: croqueta.id } }),
    ).toMatchObject({ quantity: 3250, purchaseNetCostCents: 6769 });
  });

  it('S7 bulk — lots in kg, more than 3 decimals refused, integer products unchanged; reversal by line scale', async () => {
    const f = await seed();
    const lotted = await bulkProduct(f, { useLotsAndExpirations: true });
    const plain = await f.product();
    const before = await evidence(f.tenantId);
    for (const [lines, error] of [
      [[line(lotted.id, '1.2345')], 'RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED'],
      [[line(plain.id, 0.5)], 'RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED'],
      [
        [
          line(lotted.id, 1, {
            lots: [
              { lotNumber: 'A', expirationDate: '2027-01-31', quantity: 0.4 },
              { lotNumber: 'B', expirationDate: '2027-02-28', quantity: 0.5 },
            ],
          }),
        ],
        'LOTS_QUANTITY_MISMATCH',
      ],
    ] as Array<[Json[], string]>) {
      const res = await f.call(
        'post',
        '/procurement/goods-receipts',
        receiptBody(f, lines),
      );
      expect([res.status, res.body.error]).toEqual([400, error]);
    }
    expect(await evidence(f.tenantId)).toEqual(before);

    const res = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [
        line(lotted.id, 0.75, {
          lots: [
            { lotNumber: 'A', expirationDate: '2027-01-31', quantity: 0.25 },
            { lotNumber: 'B', expirationDate: '2027-02-28', quantity: '0.5' },
          ],
        }),
        line(plain.id, 3),
      ]),
    );
    expect(res.status).toBe(201);
    expect(
      res.body.lines[0].lots.map((l: Json) => [l.quantity, l.quantityDisplay]),
    ).toEqual([
      [250, '0.250'],
      [500, '0.500'],
    ]);
    expect(res.body.lines[1]).toMatchObject({
      receivedQuantity: 3,
      quantityScale: 1,
      displayUnit: null,
      receivedQuantityDisplay: '3',
    });
    const lots = await db.lot.findMany({
      where: { productId: lotted.id },
      orderBy: { lotNumber: 'asc' },
    });
    expect(lots.map((l) => l.quantity)).toEqual([250, 500]);

    const reversed = await reverse(
      f,
      res.body.id,
      { expectedVersion: 1, reason: 'Error' },
      'rev-bulk',
    );
    expect(reversed.status).toBe(200);
    expect(
      (await db.lot.findMany({ where: { productId: lotted.id } })).map(
        (l) => l.quantity,
      ),
    ).toEqual([0, 0]);
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: plain.id } }))
        .quantity,
    ).toBe(0);
  });

  it('S7 bulk — RECEIPT_STOCK_CONSUMED shortages carry quantityScale, displayUnit and kg / l display strings', async () => {
    const f = await seed();
    const croqueta = await bulkProduct(f);
    const lotted = await bulkProduct(f, { useLotsAndExpirations: true });
    const created = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [
        line(croqueta.id, 1.25),
        line(lotted.id, 0.75, {
          lots: [
            { lotNumber: 'A', expirationDate: '2027-01-31', quantity: 0.5 },
            { lotNumber: 'B', expirationDate: '2027-02-28', quantity: 0.25 },
          ],
        }),
      ]),
    );
    expect(created.status).toBe(201);
    const lotA = created.body.lines[1].lots[0].lotId as string;
    // Sold 1 kg of croqueta and 0.4 kg of the lotted one (FEFO: lot A).
    await sell(f, [
      { productId: croqueta.id, quantity: 1000 },
      { productId: lotted.id, quantity: 400 },
    ]);
    const before = await evidence(f.tenantId);
    const res = await reverse(f, created.body.id, {
      expectedVersion: 1,
      reason: 'Devolución',
    });
    expect([res.status, res.body.error]).toEqual([
      409,
      'RECEIPT_STOCK_CONSUMED',
    ]);
    expect(res.body.details.shortages).toEqual([
      {
        productId: croqueta.id,
        variantId: null,
        lotId: null,
        required: 1250,
        available: 250,
        quantityScale: 1000,
        displayUnit: 'kg',
        requiredDisplay: '1.250',
        availableDisplay: '0.250',
      },
      {
        productId: lotted.id,
        variantId: null,
        lotId: lotA,
        required: 500,
        available: 100,
        quantityScale: 1000,
        displayUnit: 'kg',
        requiredDisplay: '0.500',
        availableDisplay: '0.100',
      },
    ]);
    expect(await evidence(f.tenantId)).toEqual(before);
  });

  it('S7 bulk — a receipt written before a unit conversion reverses in the new scale, or 409 RECEIPT_SCALE_MISMATCH', async () => {
    const f = await seed();
    const kilo = await f.product({ unit: 'KILOGRAMO' });
    const whole = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(kilo.id, 2)]),
    );
    expect(whole.status).toBe(201);
    expect(whole.body.lines[0].quantityScale).toBe(1);
    // Converted to bulk afterwards (2 units → 2000 g): the reversal takes 2000 g.
    await db.product.update({
      where: { id: kilo.id },
      data: { soldInBulk: true, quantityScale: 1000, quantity: 2000 },
    });
    const ok = await reverse(
      f,
      whole.body.id,
      { expectedVersion: 1, reason: 'Error' },
      'rev-scale-1',
    );
    expect(ok.status).toBe(200);
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: kilo.id } })).quantity,
    ).toBe(0);

    // A bulk receipt of 1.250 kg cannot be expressed in whole units.
    const bulk = await f.call(
      'post',
      '/procurement/goods-receipts',
      receiptBody(f, [line(kilo.id, 1.25)]),
    );
    expect(bulk.status).toBe(201);
    await db.product.update({
      where: { id: kilo.id },
      data: { soldInBulk: false, quantityScale: 1, quantity: 1 },
    });
    const before = await evidence(f.tenantId);
    const refused = await reverse(
      f,
      bulk.body.id,
      { expectedVersion: 1, reason: 'Error' },
      'rev-scale-2',
    );
    expect([refused.status, refused.body.error]).toEqual([
      409,
      'RECEIPT_SCALE_MISMATCH',
    ]);
    expect(await evidence(f.tenantId)).toEqual(before);
  });
});
