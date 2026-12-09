/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- supertest bodies are untyped JSON. */
/**
 * branch-transfers / T1 — PostgreSQL + HTTP integration of branch transfers
 * (doc 71). Real controllers, `TenantContextGuard`, `PermissionsGuard`,
 * `CaslAbilityFactory`, the inventory journal writer and the low-stock edge;
 * only `JwtAuthGuard` is replaced (the caller comes from `x-test-user`).
 *
 * Every test owns fresh tenants (source, destination, a third sucursal),
 * users and products. Transfer rows are FK-restricted to the tenants, so
 * fixtures are left in place like the receiving integration spec does.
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
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { StockJournalWriter } from '../inventory/infrastructure/stock-journal.writer';
import { OutboxWriterService } from '../shared/outbox/outbox-writer.service';
import { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { LowStockCrossing } from '../stock-alerts/infrastructure/low-stock-crossing.service';
import { PrismaStockAlertStateRepository } from '../stock-alerts/infrastructure/prisma-stock-alert-state.repository';
import { FilesService } from '../files/files.service';
import { PRODUCT_REPOSITORY } from '../products/domain/product.repository';
import { PrismaProductRepository } from '../products/infrastructure/prisma-product.repository';
import { ProductStockJournal } from '../products/infrastructure/product-stock-journal';
import { ProductsService } from '../products/products.service';
import { SAT_KEY_REPOSITORY } from '../sat-catalog/domain/sat-key.repository';
import { PrismaSatKeyRepository } from '../sat-catalog/infrastructure/prisma-sat-key.repository';
import { SatCatalogService } from '../sat-catalog/sat-catalog.service';
import { STOCK_ALERT_STATE_REPOSITORY } from '../stock-alerts/domain/stock-alert-state.repository';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import { BranchesController } from './branches.controller';
import { TransferCommands } from './transfer-commands';
import { TransferQueries } from './transfer-queries';
import { TransferReceiver } from './transfer-receive';
import { TransferSettingsController } from './transfer-settings.controller';
import { TransfersController } from './transfers.controller';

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
  ['read', 'BranchTransfer'],
  ['create', 'BranchTransfer'],
  ['send', 'BranchTransfer'],
  ['receive', 'BranchTransfer'],
  ['cancel', 'BranchTransfer'],
  ['resolve', 'BranchTransfer'],
  ['read', 'BranchTransferSettings'],
  ['update', 'BranchTransferSettings'],
];

describeDb('branch transfers (PostgreSQL + HTTP)', () => {
  let db: PrismaClient;
  let app: INestApplication;
  let writer: StockJournalWriter;
  let cls: ClsService<TenantClsStore>;
  let tenantDb: TenantPrismaService;
  const server = () => app.getHttpServer() as SupertestApp;

  beforeAll(async () => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[branch-transfers]');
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
        TransfersController,
        BranchesController,
        TransferSettingsController,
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
          useFactory: (scoped: TenantPrismaService) =>
            new LowStockCrossing(
              scoped,
              new OutboxWriterService(),
              new PrismaStockAlertStateRepository(),
            ),
        },
        TransferCommands,
        TransferQueries,
        // T2 — the copy goes through the real product create use case.
        TransferReceiver,
        ProductsService,
        ProductStockJournal,
        SatCatalogService,
        { provide: SAT_KEY_REPOSITORY, useClass: PrismaSatKeyRepository },
        { provide: PRODUCT_REPOSITORY, useClass: PrismaProductRepository },
        {
          provide: STOCK_ALERT_STATE_REPOSITORY,
          useClass: PrismaStockAlertStateRepository,
        },
        { provide: FilesService, useValue: {} },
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
  });

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
  });

  /** One sucursal with one user holding `grants` there. */
  async function branch(name: string, grants: Grant[] = ALL_GRANTS) {
    const tenantId = randomUUID();
    const actorId = randomUUID();
    const roleId = randomUUID();
    await db.$transaction(async (tx) => {
      await tx.tenant.create({
        data: { id: tenantId, name, slug: `bt-${tenantId}` },
      });
      await tx.user.create({
        data: {
          id: actorId,
          email: `${actorId}@transfers.invalid`,
          name: `Usuario ${name}`,
          hashedPassword: 'not-a-login-hash',
        },
      });
      await tx.role.create({
        data: { id: roleId, tenantId, name: `Transfers ${roleId}` },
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
    const user: AuthenticatedUser = {
      userId: actorId,
      email: `${actorId}@transfers.invalid`,
      tenantId,
      tenantSlug: `bt-${tenantId}`,
      isSuperAdmin: false,
    };
    let keys = 0;
    const call = (
      method: 'get' | 'post' | 'put' | 'delete',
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
    const lot = (
      productId: string,
      lotNumber: string,
      quantity: number,
      expirationDate: string,
    ) =>
      db.lot.create({
        data: {
          tenantId,
          productId,
          lotNumber,
          quantity,
          expirationDate: new Date(`${expirationDate}T00:00:00.000Z`),
        },
      });
    return { tenantId, actorId, name, call, product, lot };
  }
  type Branch = Awaited<ReturnType<typeof branch>>;

  async function trio() {
    const source = await branch('CEDIS');
    const dest = await branch('IKAAN PETS');
    const third = await branch('Otra sucursal');
    return { source, dest, third };
  }

  const line = (productId: string, quantity: number, extra: Json = {}) => ({
    productId,
    variantId: null,
    quantity,
    ...extra,
  });
  const draft = (dest: Branch, lines: Json[], extra: Json = {}) => ({
    destTenantId: dest.tenantId,
    notes: null,
    lines,
    ...extra,
  });

  /** Stock + kardex + transfer rows a rejected request must leave untouched. */
  async function evidence(tenantId: string) {
    const where = { tenantId };
    return Promise.all([
      db.product.findMany({ where, orderBy: { id: 'asc' } }),
      db.variant.findMany({ where, orderBy: { id: 'asc' } }),
      db.lot.findMany({ where, orderBy: { id: 'asc' } }),
      db.stockMovement.count({ where }),
      db.branchTransfer.findMany({
        where: { sourceTenantId: tenantId },
        orderBy: { id: 'asc' },
        include: { lines: { orderBy: { position: 'asc' } } },
      }),
      db.branchTransferCommand.count({ where }),
    ]);
  }

  const inTenant = <T>(b: Branch, work: () => Promise<T>) =>
    cls.runWith(
      { tenantId: b.tenantId, userId: b.actorId, isSuperAdmin: false },
      () => tenantDb.runInTransaction(work),
    );

  it('S2 — draft CRUD: create, read, replace, version conflict, delete; no stock moves', async () => {
    const { source, dest } = await trio();
    const p = await source.product({ quantity: 10, sku: 'CRO-15' });
    const q = await source.product({ quantity: 4 });
    const before = await db.stockMovement.count({
      where: { tenantId: source.tenantId },
    });

    const created = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(p.id, 3)], { notes: 'Para el fin de semana' }),
    );
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      folio: 'T1',
      status: 'DRAFT',
      version: 1,
      direction: 'OUTGOING',
      source: { tenantId: source.tenantId, name: 'CEDIS' },
      destination: { tenantId: dest.tenantId, name: 'IKAAN PETS' },
      notes: 'Para el fin de semana',
      stale: false,
      totalQuantity: 3,
      sentAt: null,
      sentBy: null,
      cancelledAt: null,
      receivedAt: null,
      createdBy: { displayName: 'Usuario CEDIS' },
      lines: [
        {
          position: 0,
          sourceProductId: p.id,
          sourceVariantId: null,
          productName: p.name,
          variantName: null,
          sku: 'CRO-15',
          unit: 'UNIDAD',
          quantity: 3,
          requestedLots: null,
          sentLots: null,
        },
      ],
    });
    const id = created.body.id as string;

    const detail = await source.call('get', `/inventory/transfers/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toEqual(created.body);

    const replaced = await source.call(
      'put',
      `/inventory/transfers/${id}/draft`,
      {
        ...draft(dest, [line(q.id, 2), line(p.id, 1)]),
        expectedVersion: 1,
      },
    );
    expect(replaced.status).toBe(200);
    expect(replaced.body).toMatchObject({ version: 2, totalQuantity: 3 });
    expect(
      replaced.body.lines.map((l: Json) => [l.sourceProductId, l.quantity]),
    ).toEqual([
      [q.id, 2],
      [p.id, 1],
    ]);

    const stale = await source.call('put', `/inventory/transfers/${id}/draft`, {
      ...draft(dest, [line(q.id, 1)]),
      expectedVersion: 1,
    });
    expect([stale.status, stale.body.error]).toEqual([409, 'VERSION_CONFLICT']);

    const removed = await source.call('delete', `/inventory/transfers/${id}`, {
      expectedVersion: 2,
    });
    expect(removed.status).toBe(204);
    const gone = await source.call('get', `/inventory/transfers/${id}`);
    expect([gone.status, gone.body.error]).toEqual([404, 'NOT_FOUND']);

    expect(
      await db.stockMovement.count({ where: { tenantId: source.tenantId } }),
    ).toBe(before);
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: p.id } })).quantity,
    ).toBe(10);
  });

  it('S1/S2 — rejects invalid destinations, duplicate lines and non-stock products without writing', async () => {
    const { source, dest } = await trio();
    const p = await source.product({ quantity: 5 });
    const service = await source.product({ type: 'SERVICE', useStock: false });
    const withVariants = await source.product({ hasVariants: true });
    const inactive = await branch('Cerrada');
    await db.tenant.update({
      where: { id: inactive.tenantId },
      data: { isActive: false },
    });
    const foreign = await dest.product({ quantity: 5 });
    const before = await evidence(source.tenantId);
    const cases: Array<[Json, number, string]> = [
      [
        { ...draft(dest, [line(p.id, 1)]), destTenantId: source.tenantId },
        400,
        'TRANSFER_DESTINATION_INVALID',
      ],
      [
        { ...draft(dest, [line(p.id, 1)]), destTenantId: randomUUID() },
        400,
        'TRANSFER_DESTINATION_INVALID',
      ],
      [
        {
          ...draft(dest, [line(p.id, 1)]),
          destTenantId: inactive.tenantId,
        },
        400,
        'TRANSFER_DESTINATION_INVALID',
      ],
      [
        draft(dest, [line(p.id, 1), line(p.id, 2)]),
        400,
        'TRANSFER_LINE_DUPLICATE',
      ],
      [draft(dest, [line(service.id, 1)]), 400, 'TRANSFER_PRODUCT_NOT_STOCKED'],
      [
        draft(dest, [line(withVariants.id, 1)]),
        400,
        'TRANSFER_VARIANT_REQUIRED',
      ],
      [draft(dest, [line(foreign.id, 1)]), 404, 'NOT_FOUND'],
      [draft(dest, [line(p.id, 0)]), 400, 'TRANSFER_QUANTITY_INVALID'],
      [
        draft(dest, [line(p.id, 1.5)]),
        400,
        'TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED',
      ],
      [draft(dest, []), 400, 'MALFORMED'],
    ];
    for (const [body, status, error] of cases) {
      const res = await source.call('post', '/inventory/transfers', body);
      expect([res.status, res.body.error]).toEqual([status, error]);
    }
    expect(await evidence(source.tenantId)).toEqual(before);
  });

  it('S2 — send takes FEFO from non-expired lots then untracked, writes TRANSFER_OUT and freezes the snapshot', async () => {
    const { source, dest } = await trio();
    const lotted = await source.product({
      useLotsAndExpirations: true,
      quantity: 14,
      sku: 'LOT-1',
      barcode: `75${Date.now()}`.slice(0, 13),
      purchaseNetCostCents: 12345,
    });
    const expired = await source.lot(lotted.id, 'VENCIDO', 5, '2020-01-31');
    const early = await source.lot(lotted.id, 'L-ENE', 2, '2099-01-31');
    const later = await source.lot(lotted.id, 'L-JUN', 4, '2099-06-30');
    const withVariants = await source.product({ hasVariants: true });
    const red = await db.variant.create({
      data: {
        tenantId: source.tenantId,
        productId: withVariants.id,
        name: 'Rojo',
        quantity: 6,
        sku: 'VAR-R',
      },
    });

    const created = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [
        line(lotted.id, 7),
        line(withVariants.id, 2, { variantId: red.id }),
      ]),
    );
    expect(created.status).toBe(201);
    const sent = await source.call(
      'post',
      `/inventory/transfers/${created.body.id}/send`,
      { expectedVersion: 1 },
    );
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({
      status: 'SENT',
      version: 2,
      sentBy: { displayName: 'Usuario CEDIS' },
    });
    expect(typeof sent.body.sentAt).toBe('string');
    expect(sent.body.lines[0].sentLots).toEqual([
      {
        lotId: early.id,
        lotNumber: 'L-ENE',
        expirationDate: '2099-01-31',
        quantity: 2,
        quantityDisplay: '2',
      },
      {
        lotId: later.id,
        lotNumber: 'L-JUN',
        expirationDate: '2099-06-30',
        quantity: 4,
        quantityDisplay: '4',
      },
    ]);
    expect(sent.body.lines[0].untrackedQuantity).toBe(1);
    expect(sent.body.lines[1]).toMatchObject({
      sourceVariantId: red.id,
      variantName: 'Rojo',
      sentLots: [],
      // Variant units count as "not from a lot" (doc 71 §4.2).
      untrackedQuantity: 2,
    });

    const [p, lots, v] = await Promise.all([
      db.product.findUniqueOrThrow({ where: { id: lotted.id } }),
      db.lot.findMany({ where: { productId: lotted.id } }),
      db.variant.findUniqueOrThrow({ where: { id: red.id } }),
    ]);
    expect(p.quantity).toBe(7);
    const byId = new Map(lots.map((l) => [l.id, l.quantity]));
    expect(byId.get(expired.id)).toBe(5);
    expect(byId.get(early.id)).toBe(0);
    expect(byId.get(later.id)).toBe(0);
    expect(v.quantity).toBe(4);

    const kardex = await db.stockMovement.findMany({
      where: { tenantId: source.tenantId, groupId: created.body.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(
      kardex.map((m) => [m.type, m.groupType, m.bucketKind, m.delta, m.note]),
    ).toEqual([
      ['TRANSFER_OUT', 'TRANSFER', 'LOT', -2, 'T1'],
      ['TRANSFER_OUT', 'TRANSFER', 'LOT', -4, 'T1'],
      ['TRANSFER_OUT', 'TRANSFER', 'PRODUCT_UNTRACKED', -1, 'T1'],
      ['TRANSFER_OUT', 'TRANSFER', 'VARIANT', -2, 'T1'],
    ]);
    // Nothing is written in the destination on send (S1).
    expect(
      await db.stockMovement.count({ where: { tenantId: dest.tenantId } }),
    ).toBe(0);

    const stored = await db.branchTransferLine.findFirstOrThrow({
      where: { transferId: created.body.id, position: 0 },
    });
    expect(stored.snapshot).toMatchObject({
      product: {
        name: lotted.name,
        sku: 'LOT-1',
        barcode: lotted.barcode,
        unit: 'UNIDAD',
        useLotsAndExpirations: true,
        purchaseNetCostCents: 12345,
      },
      variant: null,
      netCostCents: 12345,
      lots: [
        { lotNumber: 'L-ENE', expirationDate: '2099-01-31', quantity: 2 },
        { lotNumber: 'L-JUN', expirationDate: '2099-06-30', quantity: 4 },
      ],
      untrackedQuantity: 1,
    });

    // A SENT transfer is no longer editable nor sendable.
    const edit = await source.call(
      'put',
      `/inventory/transfers/${created.body.id}/draft`,
      { ...draft(dest, [line(lotted.id, 1)]), expectedVersion: 2 },
    );
    expect([edit.status, edit.body.error]).toEqual([
      409,
      'TRANSFER_STATE_CONFLICT',
    ]);
    const again = await source.call(
      'post',
      `/inventory/transfers/${created.body.id}/send`,
      { expectedVersion: 2 },
    );
    expect([again.status, again.body.error]).toEqual([
      409,
      'TRANSFER_STATE_CONFLICT',
    ]);
  });

  it('S2 — explicit lots are honoured unless expired; expired-only stock is insufficient (409 with shortages)', async () => {
    const { source, dest } = await trio();
    const lotted = await source.product({
      useLotsAndExpirations: true,
      quantity: 8,
    });
    const expired = await source.lot(lotted.id, 'VENCIDO', 5, '2020-01-31');
    const valid = await source.lot(lotted.id, 'L-OK', 3, '2099-01-31');

    const explicit = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [
        line(lotted.id, 2, { lots: [{ lotId: valid.id, quantity: 2 }] }),
      ]),
    );
    expect(explicit.status).toBe(201);
    expect(explicit.body.lines[0].requestedLots).toEqual([
      { lotId: valid.id, quantity: 2, quantityDisplay: '2' },
    ]);
    const mismatch = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [
        line(lotted.id, 3, { lots: [{ lotId: valid.id, quantity: 2 }] }),
      ]),
    );
    expect([mismatch.status, mismatch.body.error]).toEqual([
      400,
      'LOTS_QUANTITY_MISMATCH',
    ]);

    const fromExpired = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [
        line(lotted.id, 1, { lots: [{ lotId: expired.id, quantity: 1 }] }),
      ]),
    );
    expect(fromExpired.status).toBe(201);
    const before = await evidence(source.tenantId);
    const rejected = await source.call(
      'post',
      `/inventory/transfers/${fromExpired.body.id}/send`,
      { expectedVersion: 1 },
    );
    expect([rejected.status, rejected.body.error]).toEqual([
      409,
      'TRANSFER_LOT_EXPIRED',
    ]);

    const tooMuch = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(lotted.id, 4)]),
    );
    const beforeShort = await evidence(source.tenantId);
    const short = await source.call(
      'post',
      `/inventory/transfers/${tooMuch.body.id}/send`,
      { expectedVersion: 1 },
    );
    expect(short.status).toBe(409);
    expect(short.body).toEqual({
      statusCode: 409,
      error: 'TRANSFER_INSUFFICIENT_STOCK',
      details: {
        shortages: [
          {
            lineId: tooMuch.body.lines[0].id,
            productId: lotted.id,
            variantId: null,
            lotId: null,
            required: 4,
            available: 3,
            quantityScale: 1,
            displayUnit: null,
            requiredDisplay: '4',
            availableDisplay: '3',
          },
        ],
      },
    });
    expect(await evidence(source.tenantId)).toEqual(beforeShort);
    expect(before[3]).toBe(beforeShort[3]);

    const ok = await source.call(
      'post',
      `/inventory/transfers/${explicit.body.id}/send`,
      { expectedVersion: 1 },
    );
    expect(ok.status).toBe(200);
    expect(ok.body.lines[0].sentLots).toEqual([
      {
        lotId: valid.id,
        lotNumber: 'L-OK',
        expirationDate: '2099-01-31',
        quantity: 2,
        quantityDisplay: '2',
      },
    ]);
  });

  it('S2 — units reserved for deferred sales are not available to send', async () => {
    const { source, dest } = await trio();
    const p = await source.product({ quantity: 10 });
    await inTenant(source, () =>
      writer.charge([{ productId: p.id, quantity: 4 }], {
        saleId: randomUUID(),
        actor: { id: null, displayName: 'Caja' },
        reserve: true,
      }),
    );
    const created = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(p.id, 8)]),
    );
    const short = await source.call(
      'post',
      `/inventory/transfers/${created.body.id}/send`,
      { expectedVersion: 1 },
    );
    expect(short.status).toBe(409);
    expect(short.body.details.shortages).toEqual([
      expect.objectContaining({ productId: p.id, required: 8, available: 6 }),
    ]);
    const fixed = await source.call(
      'put',
      `/inventory/transfers/${created.body.id}/draft`,
      { ...draft(dest, [line(p.id, 6)]), expectedVersion: 1 },
    );
    expect(fixed.status).toBe(200);
    const sent = await source.call(
      'post',
      `/inventory/transfers/${created.body.id}/send`,
      { expectedVersion: 2 },
    );
    expect(sent.status).toBe(200);
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: p.id } })).quantity,
    ).toBe(0);
  });

  it('S2 — cancel: DRAFT without stock; SENT returns exactly the sent buckets and lots (TRANSFER_OUT_REVERSAL)', async () => {
    const { source, dest } = await trio();
    const lotted = await source.product({
      useLotsAndExpirations: true,
      quantity: 9,
    });
    const early = await source.lot(lotted.id, 'L-1', 2, '2099-01-31');
    const later = await source.lot(lotted.id, 'L-2', 4, '2099-06-30');

    const drafted = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(lotted.id, 1)]),
    );
    const noReason = await source.call(
      'post',
      `/inventory/transfers/${drafted.body.id}/cancel`,
      { expectedVersion: 1 },
    );
    expect(noReason.status).toBe(200);
    expect(noReason.body).toMatchObject({
      status: 'CANCELLED',
      version: 2,
      cancelledBy: { displayName: 'Usuario CEDIS' },
      cancelReason: null,
      sentAt: null,
    });
    expect(
      await db.stockMovement.count({
        where: { tenantId: source.tenantId, groupId: drafted.body.id },
      }),
    ).toBe(0);

    const created = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(lotted.id, 7)]),
    );
    await source.call('post', `/inventory/transfers/${created.body.id}/send`, {
      expectedVersion: 1,
    });
    const afterSend = await db.product.findUniqueOrThrow({
      where: { id: lotted.id },
    });
    expect(afterSend.quantity).toBe(2);

    const byDest = await dest.call(
      'post',
      `/inventory/transfers/${created.body.id}/cancel`,
      { expectedVersion: 2, reason: 'No lo quiero' },
    );
    expect([byDest.status, byDest.body.error]).toEqual([
      403,
      'TRANSFER_NOT_SOURCE',
    ]);
    const missingReason = await source.call(
      'post',
      `/inventory/transfers/${created.body.id}/cancel`,
      { expectedVersion: 2 },
    );
    expect([missingReason.status, missingReason.body.error]).toEqual([
      400,
      'TRANSFER_CANCEL_REASON_REQUIRED',
    ]);

    const recalled = await source.call(
      'post',
      `/inventory/transfers/${created.body.id}/cancel`,
      { expectedVersion: 2, reason: 'Se equivocó de sucursal' },
    );
    expect(recalled.status).toBe(200);
    expect(recalled.body).toMatchObject({
      status: 'CANCELLED',
      version: 3,
      cancelReason: 'Se equivocó de sucursal',
    });
    expect(typeof recalled.body.sentAt).toBe('string');

    const [p, lots] = await Promise.all([
      db.product.findUniqueOrThrow({ where: { id: lotted.id } }),
      db.lot.findMany({ where: { productId: lotted.id } }),
    ]);
    expect(p.quantity).toBe(9);
    const byId = new Map(lots.map((l) => [l.id, l.quantity]));
    expect(byId.get(early.id)).toBe(2);
    expect(byId.get(later.id)).toBe(4);
    const kardex = await db.stockMovement.findMany({
      where: { tenantId: source.tenantId, groupId: created.body.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(kardex.map((m) => [m.type, m.lotId, m.delta])).toEqual([
      ['TRANSFER_OUT', early.id, -2],
      ['TRANSFER_OUT', later.id, -4],
      ['TRANSFER_OUT', null, -1],
      ['TRANSFER_OUT_REVERSAL', early.id, 2],
      ['TRANSFER_OUT_REVERSAL', later.id, 4],
      ['TRANSFER_OUT_REVERSAL', null, 1],
    ]);

    const twice = await source.call(
      'post',
      `/inventory/transfers/${created.body.id}/cancel`,
      { expectedVersion: 3, reason: 'otra vez' },
    );
    expect([twice.status, twice.body.error]).toEqual([
      409,
      'TRANSFER_STATE_CONFLICT',
    ]);
  });

  it('S2 — a received transfer can no longer be cancelled', async () => {
    const { source, dest } = await trio();
    const p = await source.product({ quantity: 3 });
    const created = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(p.id, 1)]),
    );
    await source.call('post', `/inventory/transfers/${created.body.id}/send`, {
      expectedVersion: 1,
    });
    // T2 owns the receive command; simulate its outcome on the row.
    await db.branchTransfer.update({
      where: { id: created.body.id },
      data: {
        status: 'RECEIVED',
        receivedAt: new Date(),
        receivedByActorId: dest.actorId,
        receivedByDisplayName: 'Usuario IKAAN PETS',
        version: 3,
      },
    });
    const res = await source.call(
      'post',
      `/inventory/transfers/${created.body.id}/cancel`,
      { expectedVersion: 3, reason: 'tarde' },
    );
    expect([res.status, res.body.error]).toEqual([
      409,
      'TRANSFER_ALREADY_RECEIVED',
    ]);
  });

  it('S1 — isolation: the destination sees it only once sent; a third sucursal never sees nor acts on it', async () => {
    const { source, dest, third } = await trio();
    const p = await source.product({ quantity: 5 });
    const created = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(p.id, 2)]),
    );
    const id = created.body.id as string;

    const draftForDest = await dest.call('get', `/inventory/transfers/${id}`);
    expect([draftForDest.status, draftForDest.body.error]).toEqual([
      404,
      'NOT_FOUND',
    ]);
    const incomingEarly = await dest.call(
      'get',
      '/inventory/transfers?role=incoming',
    );
    expect(incomingEarly.body.items).toEqual([]);

    await source.call('post', `/inventory/transfers/${id}/send`, {
      expectedVersion: 1,
    });
    const forDest = await dest.call('get', `/inventory/transfers/${id}`);
    expect(forDest.status).toBe(200);
    expect(forDest.body).toMatchObject({
      direction: 'INCOMING',
      status: 'SENT',
      source: { tenantId: source.tenantId, name: 'CEDIS' },
    });
    const incoming = await dest.call(
      'get',
      '/inventory/transfers?role=incoming',
    );
    expect(incoming.body.items.map((t: Json) => t.id)).toEqual([id]);
    const sentByDest = await dest.call('get', '/inventory/transfers?role=sent');
    expect(sentByDest.body.items).toEqual([]);
    const outgoing = await source.call('get', '/inventory/transfers?role=sent');
    expect(outgoing.body.items.map((t: Json) => t.id)).toEqual([id]);

    const before = await evidence(source.tenantId);
    const attempts = [
      third.call('get', `/inventory/transfers/${id}`),
      third.call('post', `/inventory/transfers/${id}/send`, {
        expectedVersion: 2,
      }),
      third.call('post', `/inventory/transfers/${id}/cancel`, {
        expectedVersion: 2,
        reason: 'ajeno',
      }),
      third.call('put', `/inventory/transfers/${id}/draft`, {
        ...draft(dest, [line(p.id, 1)]),
        expectedVersion: 2,
      }),
      third.call('delete', `/inventory/transfers/${id}`, {
        expectedVersion: 2,
      }),
    ];
    for (const res of await Promise.all(attempts))
      expect([res.status, res.body.error ?? null]).toEqual([404, 'NOT_FOUND']);
    const thirdList = await third.call('get', '/inventory/transfers');
    expect(thirdList.body).toMatchObject({ items: [], total: 0 });
    expect(await evidence(source.tenantId)).toEqual(before);
  });

  it('S8 — folio sequence per source branch, configurable prefix and next number', async () => {
    const { source, dest } = await trio();
    const other = await branch('Otra fuente');
    const p = await source.product({ quantity: 5 });
    const o = await other.product({ quantity: 5 });

    const defaults = await source.call('get', '/inventory/transfer-settings');
    expect(defaults.status).toBe(200);
    expect(defaults.body).toEqual({
      folioPrefix: 'T',
      nextFolioNumber: 1,
      staleDays: 3,
      copyPolicy: 'ASK',
      copyPrices: true,
      costPolicy: 'LAST_COST',
      version: 1,
    });

    const first = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(p.id, 1)]),
    );
    const second = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(p.id, 1)]),
    );
    const otherFirst = await other.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(o.id, 1)]),
    );
    expect([
      first.body.folio,
      second.body.folio,
      otherFirst.body.folio,
    ]).toEqual(['T1', 'T2', 'T1']);

    const settings = await source.call('get', '/inventory/transfer-settings');
    expect(settings.body).toMatchObject({ nextFolioNumber: 3, version: 1 });
    const clash = await source.call('put', '/inventory/transfer-settings', {
      ...settings.body,
      version: undefined,
      nextFolioNumber: 2,
      expectedVersion: 1,
    });
    expect([clash.status, clash.body.error]).toEqual([
      409,
      'FOLIO_NUMBER_IN_USE',
    ]);
    const badPrefix = await source.call('put', '/inventory/transfer-settings', {
      folioPrefix: 'TR9',
      nextFolioNumber: 10,
      staleDays: 5,
      copyPolicy: 'AUTO',
      copyPrices: false,
      costPolicy: 'WEIGHTED_AVERAGE',
      expectedVersion: 1,
    });
    expect([badPrefix.status, badPrefix.body.error]).toEqual([
      400,
      'MALFORMED',
    ]);
    const updated = await source.call('put', '/inventory/transfer-settings', {
      folioPrefix: 'TR',
      nextFolioNumber: 10,
      staleDays: 5,
      copyPolicy: 'AUTO',
      copyPrices: false,
      costPolicy: 'WEIGHTED_AVERAGE',
      expectedVersion: 1,
    });
    expect(updated.status).toBe(200);
    expect(updated.body).toEqual({
      folioPrefix: 'TR',
      nextFolioNumber: 10,
      staleDays: 5,
      copyPolicy: 'AUTO',
      copyPrices: false,
      costPolicy: 'WEIGHTED_AVERAGE',
      version: 2,
    });
    const third = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(p.id, 1)]),
    );
    expect(third.body.folio).toBe('TR10');
  });

  it('S10 (list) — stale flag: SENT longer than the viewer branch staleDays', async () => {
    const { source, dest } = await trio();
    const p = await source.product({ quantity: 5 });
    const made: string[] = [];
    for (let i = 0; i < 2; i++) {
      const created = await source.call(
        'post',
        '/inventory/transfers',
        draft(dest, [line(p.id, 1)]),
      );
      await source.call(
        'post',
        `/inventory/transfers/${created.body.id}/send`,
        { expectedVersion: 1 },
      );
      made.push(created.body.id as string);
    }
    await db.branchTransfer.update({
      where: { id: made[0] },
      data: { sentAt: new Date(Date.now() - 4 * 24 * 3600 * 1000) },
    });
    const all = await dest.call('get', '/inventory/transfers?role=incoming');
    expect(all.body.items.map((t: Json) => [t.id, t.stale]).sort()).toEqual(
      [
        [made[0], true],
        [made[1], false],
      ].sort(),
    );
    const staleOnly = await dest.call(
      'get',
      '/inventory/transfers?role=incoming&stale=true',
    );
    expect(staleOnly.body.items.map((t: Json) => t.id)).toEqual([made[0]]);
    const bySent = await source.call(
      'get',
      '/inventory/transfers?status=SENT&stale=false',
    );
    expect(bySent.body.items.map((t: Json) => t.id)).toEqual([made[1]]);
    const malformed = await source.call(
      'get',
      '/inventory/transfers?role=everything',
    );
    expect([malformed.status, malformed.body.error]).toEqual([
      400,
      'MALFORMED',
    ]);
  });

  it('S9 — branch directory: other active branches of the install, never the active one', async () => {
    const { source, dest, third } = await trio();
    const closed = await branch('Cerrada');
    await db.tenant.update({
      where: { id: closed.tenantId },
      data: { isActive: false },
    });
    const res = await source.call('get', '/inventory/branches');
    expect(res.status).toBe(200);
    const ids = res.body.items.map((b: Json) => b.id);
    expect(ids).toContain(dest.tenantId);
    expect(ids).toContain(third.tenantId);
    expect(ids).not.toContain(source.tenantId);
    expect(ids).not.toContain(closed.tenantId);
    expect(res.body.items.find((b: Json) => b.id === dest.tenantId)).toEqual({
      id: dest.tenantId,
      name: 'IKAAN PETS',
      slug: `bt-${dest.tenantId}`,
    });
  });

  it('S11 — every route checks its own grant (403)', async () => {
    const { source, dest } = await trio();
    const p = await source.product({ quantity: 5 });
    const created = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(p.id, 1)]),
    );
    const id = created.body.id as string;
    const without = async (grant: string) => {
      const b = await branch(
        'Sin permiso',
        ALL_GRANTS.filter(([a, s]) => `${a}:${s}` !== grant),
      );
      // Same tenant as the source, so only the grant differs.
      await db.tenantMembership.create({
        data: {
          tenantId: source.tenantId,
          userId: b.actorId,
          roleId: (
            await db.role.create({
              data: {
                tenantId: source.tenantId,
                name: `Sin ${grant} ${randomUUID()}`,
                permissions: {
                  create: await Promise.all(
                    ALL_GRANTS.filter(([a, s]) => `${a}:${s}` !== grant).map(
                      async ([action, subject]) => ({
                        permissionId: (
                          await db.permission.findUniqueOrThrow({
                            where: { subject_action: { subject, action } },
                          })
                        ).id,
                      }),
                    ),
                  ),
                },
              },
            })
          ).id,
        },
      });
      const user: AuthenticatedUser = {
        userId: b.actorId,
        email: `${b.actorId}@transfers.invalid`,
        tenantId: source.tenantId,
        tenantSlug: `bt-${source.tenantId}`,
        isSuperAdmin: false,
      };
      return (method: 'get' | 'post' | 'put', path: string, body?: Json) => {
        let req = request(server())
          [method](path)
          .set('x-test-user', JSON.stringify(user));
        if (method !== 'get') req = req.set('Idempotency-Key', randomUUID());
        return body === undefined ? req : req.send(body);
      };
    };
    const checks: Array<[string, (c: any) => Promise<any>]> = [
      ['read:BranchTransfer', (c) => c('get', `/inventory/transfers/${id}`)],
      ['read:BranchTransfer', (c) => c('get', '/inventory/transfers')],
      ['read:BranchTransfer', (c) => c('get', '/inventory/branches')],
      [
        'create:BranchTransfer',
        (c) => c('post', '/inventory/transfers', draft(dest, [line(p.id, 1)])),
      ],
      [
        'send:BranchTransfer',
        (c) =>
          c('post', `/inventory/transfers/${id}/send`, { expectedVersion: 1 }),
      ],
      [
        'cancel:BranchTransfer',
        (c) =>
          c('post', `/inventory/transfers/${id}/cancel`, {
            expectedVersion: 1,
          }),
      ],
      [
        'receive:BranchTransfer',
        (c) => c('get', `/inventory/transfers/${id}/receive-preview`),
      ],
      [
        'receive:BranchTransfer',
        (c) =>
          c('post', `/inventory/transfers/${id}/receive`, {
            expectedVersion: 1,
            lines: [],
          }),
      ],
      [
        'resolve:BranchTransfer',
        (c) =>
          c('post', `/inventory/transfers/${id}/resolve-shortage`, {
            expectedVersion: 1,
            lineId: id,
            action: 'WRITE_OFF',
            reason: 'x',
          }),
      ],
      [
        'read:BranchTransferSettings',
        (c) => c('get', '/inventory/transfer-settings'),
      ],
      [
        'update:BranchTransferSettings',
        (c) =>
          c('put', '/inventory/transfer-settings', {
            folioPrefix: 'T',
            nextFolioNumber: 5,
            staleDays: 3,
            copyPolicy: 'ASK',
            copyPrices: true,
            costPolicy: 'LAST_COST',
            expectedVersion: 1,
          }),
      ],
    ];
    for (const [grant, run] of checks) {
      const res = await run(await without(grant));
      expect([grant, res.status, res.body.error]).toEqual([
        grant,
        403,
        'FORBIDDEN',
      ]);
    }
    const still = await source.call('get', `/inventory/transfers/${id}`);
    expect(still.body).toMatchObject({ status: 'DRAFT', version: 1 });
  });

  it('idempotent replay: same key and body → same response once; other body → 409; send never charges twice', async () => {
    const { source, dest } = await trio();
    const p = await source.product({ quantity: 5 });
    const body = draft(dest, [line(p.id, 2)]);
    const first = await source.call(
      'post',
      '/inventory/transfers',
      body,
      'same',
    );
    const replay = await source.call(
      'post',
      '/inventory/transfers',
      body,
      'same',
    );
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect(
      await db.branchTransfer.count({
        where: { sourceTenantId: source.tenantId },
      }),
    ).toBe(1);
    const reused = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(p.id, 3)]),
      'same',
    );
    expect([reused.status, reused.body.error]).toEqual([
      409,
      'IDEMPOTENCY_KEY_REUSED',
    ]);

    const path = `/inventory/transfers/${first.body.id}/send`;
    const sent = await source.call('post', path, { expectedVersion: 1 }, 's');
    const sentAgain = await source.call(
      'post',
      path,
      { expectedVersion: 1 },
      's',
    );
    expect(sent.status).toBe(200);
    expect(sentAgain.status).toBe(200);
    expect(sentAgain.body).toEqual(sent.body);
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: p.id } })).quantity,
    ).toBe(3);
    const noKey = await source.call('post', path, { expectedVersion: 2 }, null);
    expect([noKey.status, noKey.body.error]).toEqual([400, 'MALFORMED']);
  });

  // ===========================================================================
  // T2 — receipt in the destination (doc 71 §10)
  // ===========================================================================

  /** A valid GS1 code: `base` + its mod-10 check digit. */
  const gs1 = (base: string): string => {
    let sum = 0;
    for (let i = base.length - 1, w = 3; i >= 0; i -= 1, w = 4 - w)
      sum += Number(base[i]) * w;
    return `${base}${(10 - (sum % 10)) % 10}`;
  };
  /** A fresh 11-digit UPC body, unique per call. */
  let upcSeq = 0;
  const upcBody = () =>
    `${Date.now() % 1_000_000_000}${String(++upcSeq).padStart(2, '0')}`
      .padStart(11, '0')
      .slice(-11);
  const code = () => randomUUID().slice(0, 8).toUpperCase();

  let publicListId: string;
  beforeAll(async () => {
    const existing = await db.globalPriceList.findFirst({
      where: { isDefault: true },
    });
    publicListId =
      existing?.id ??
      (
        await db.globalPriceList.create({
          data: { name: `PUBLICO-bt-${randomUUID()}`, isDefault: true },
        })
      ).id;
  });

  /** Creates, sends and returns a transfer (SENT, version 2). */
  async function sendTransfer(source: Branch, dest: Branch, lines: Json[]) {
    const created = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, lines),
    );
    expect(created.status).toBe(201);
    const sent = await source.call(
      'post',
      `/inventory/transfers/${created.body.id}/send`,
      { expectedVersion: 1 },
    );
    expect(sent.status).toBe(200);
    return sent.body as Json;
  }
  const settings = async (b: Branch, patch: Json) => {
    const current = await b.call('get', '/inventory/transfer-settings');
    const { version, ...rest } = current.body;
    const res = await b.call('put', '/inventory/transfer-settings', {
      ...rest,
      ...patch,
      expectedVersion: version,
    });
    expect(res.status).toBe(200);
  };
  const receiveLine = (
    lineId: string,
    receivedQuantity: number,
    destination?: Json,
    extra: Json = {},
  ) => ({
    lineId,
    receivedQuantity,
    ...(destination ? { destination } : {}),
    ...extra,
  });
  /** A source product with two axes and two variants, with prices. */
  async function variantProduct(source: Branch, sku: string) {
    const p = await source.product({
      hasVariants: true,
      description: 'Collar de nylon',
      purchaseNetCostCents: 5000,
    });
    const size = await db.productAxis.create({
      data: {
        tenantId: source.tenantId,
        productId: p.id,
        name: 'Tamaño',
        position: 0,
      },
    });
    const color = await db.productAxis.create({
      data: {
        tenantId: source.tenantId,
        productId: p.id,
        name: 'Color',
        position: 1,
      },
    });
    const list = await db.priceList.create({
      data: {
        tenantId: source.tenantId,
        productId: p.id,
        globalPriceListId: publicListId,
        priceCents: 9900,
      },
    });
    const variants = [];
    for (const [s, c, qty] of [
      ['Chico', 'Azul', 5],
      ['Grande', 'Rojo', 4],
    ] as const) {
      const v = await db.variant.create({
        data: {
          tenantId: source.tenantId,
          productId: p.id,
          name: `${s} / ${c}`,
          option: 'Tamaño',
          value: s,
          combinationKey: `${s.toLowerCase()}\u001f${c.toLowerCase()}`,
          quantity: qty,
          sku: `${sku}-${s[0]}`,
          purchaseNetCostCents: 6000,
          optionValues: {
            create: [
              { tenantId: source.tenantId, axisId: size.id, value: s },
              { tenantId: source.tenantId, axisId: color.id, value: c },
            ],
          },
        },
      });
      await db.variantPrice.create({
        data: {
          tenantId: source.tenantId,
          variantId: v.id,
          priceListId: list.id,
          priceCents: s === 'Chico' ? 11000 : 13000,
        },
      });
      variants.push(v);
    }
    await db.productImage.create({
      data: {
        tenantId: source.tenantId,
        productId: p.id,
        url: 'https://cdn.example.com/collar.jpg',
        isMain: true,
      },
    });
    return { product: p, chico: variants[0], grande: variants[1] };
  }

  it('T2 S3 — receive-preview proposes LINK → BARCODE (UPC/EAN twin) → SKU → NONE; destination only', async () => {
    const { source, dest, third } = await trio();
    const upc = gs1(upcBody());
    const byBarcode = await source.product({ quantity: 5, barcode: upc });
    const skuText = `SKU-${code()}`;
    const bySku = await source.product({ quantity: 5, sku: skuText });
    const linked = await source.product({ quantity: 5, sku: `L-${code()}` });
    const none = await source.product({ quantity: 5, sku: `N-${code()}` });
    const { product: withVariants, chico } = await variantProduct(
      source,
      `COL${code()}`,
    );

    // Destination catalog: the EAN-13 twin, the SKU in lower case on a
    // variant-less product, a linked product, and the variant by its SKU.
    const twin = await dest.product({ barcode: `0${upc}`, name: 'Gemelo' });
    const skuMatch = await dest.product({ sku: skuText.toLowerCase() });
    const linkTarget = await dest.product({ name: 'Vinculado' });
    const destCollar = await dest.product({ hasVariants: true });
    const destChico = await db.variant.create({
      data: {
        tenantId: dest.tenantId,
        productId: destCollar.id,
        name: 'Chico',
        sku: chico.sku,
      },
    });
    await db.branchTransferProductLink.create({
      data: {
        tenantId: dest.tenantId,
        sourceTenantId: source.tenantId,
        sourceProductId: linked.id,
        sourceVariantKey: '',
        destProductId: linkTarget.id,
      },
    });

    const sent = await sendTransfer(source, dest, [
      line(byBarcode.id, 1),
      line(bySku.id, 1),
      line(linked.id, 1),
      line(none.id, 2),
      line(withVariants.id, 1, { variantId: chico.id }),
    ]);
    const path = `/inventory/transfers/${sent.id}/receive-preview`;
    const res = await dest.call('get', path);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({
      transferId: sent.id,
      version: 2,
      copyPolicy: 'ASK',
    });
    const proposals = res.body.lines.map((l: Json) => [
      l.lineId,
      l.quantity,
      l.proposal.mode,
      l.proposal.matchedBy,
      l.proposal.productId,
      l.proposal.variantId,
    ]);
    const ids = sent.lines.map((l: Json) => l.id);
    expect(proposals).toEqual([
      [ids[0], 1, 'MATCH', 'BARCODE', twin.id, null],
      [ids[1], 1, 'MATCH', 'SKU', skuMatch.id, null],
      [ids[2], 1, 'MATCH', 'LINK', linkTarget.id, null],
      [ids[3], 2, 'COPY', 'NONE', null, null],
      [ids[4], 1, 'MATCH', 'SKU', destCollar.id, destChico.id],
    ]);
    expect(res.body.lines[0].proposal.productName).toBe('Gemelo');
    expect(res.body.lines[3].proposal.productName).toBe(none.name);

    const fromSource = await source.call('get', path);
    expect([fromSource.status, fromSource.body.error]).toEqual([
      403,
      'TRANSFER_NOT_DESTINATION',
    ]);
    const fromThird = await third.call('get', path);
    expect([fromThird.status, fromThird.body.error]).toEqual([
      404,
      'NOT_FOUND',
    ]);
  });

  it('T2 S3/S4 — ASK: MATCH, COPY (axes, variants, prices, images) and PICK; links saved and reused', async () => {
    const { source, dest } = await trio();
    const upc = gs1(upcBody());
    const matched = await source.product({ quantity: 6, barcode: upc });
    const {
      product: collar,
      chico,
      grande,
    } = await variantProduct(source, `COL${code()}`);
    const picked = await source.product({ quantity: 3 });
    const destMatch = await dest.product({ barcode: upc, quantity: 2 });
    const destPick = await dest.product({ name: 'Elegido', quantity: 1 });

    const sent = await sendTransfer(source, dest, [
      line(matched.id, 4),
      line(collar.id, 3, { variantId: chico.id }),
      line(picked.id, 2),
    ]);
    const ids: string[] = sent.lines.map((l: Json) => l.id);
    const path = `/inventory/transfers/${sent.id}/receive`;

    // ASK: every line must name its destination.
    const missing = await dest.call('post', path, {
      expectedVersion: 2,
      lines: [
        receiveLine(ids[0], 4),
        receiveLine(ids[1], 3, { mode: 'COPY' }),
        receiveLine(ids[2], 2, { mode: 'PICK', productId: destPick.id }),
      ],
    });
    expect([missing.status, missing.body.error]).toEqual([
      400,
      'TRANSFER_DESTINATION_REQUIRED',
    ]);
    // Every line of the transfer, exactly once.
    const partial = await dest.call('post', path, {
      expectedVersion: 2,
      lines: [receiveLine(ids[0], 4, { mode: 'MATCH' })],
    });
    expect([partial.status, partial.body.error]).toEqual([
      400,
      'TRANSFER_LINE_NOT_FOUND',
    ]);
    // A product of another sucursal cannot be picked.
    const foreign = await dest.call('post', path, {
      expectedVersion: 2,
      lines: [
        receiveLine(ids[0], 4, { mode: 'MATCH' }),
        receiveLine(ids[1], 3, { mode: 'COPY' }),
        receiveLine(ids[2], 2, { mode: 'PICK', productId: picked.id }),
      ],
    });
    expect([foreign.status, foreign.body.error]).toEqual([
      400,
      'TRANSFER_DESTINATION_PRODUCT_INVALID',
    ]);
    expect(await db.product.count({ where: { tenantId: dest.tenantId } })).toBe(
      2,
    );

    const received = await dest.call('post', path, {
      expectedVersion: 2,
      lines: [
        receiveLine(ids[0], 4, { mode: 'MATCH', productId: destMatch.id }),
        receiveLine(ids[1], 3, { mode: 'COPY' }),
        receiveLine(ids[2], 2, { mode: 'PICK', productId: destPick.id }),
      ],
    });
    expect(received.status).toBe(200);
    expect(received.body).toMatchObject({
      status: 'RECEIVED',
      version: 3,
      direction: 'INCOMING',
      receivedBy: { displayName: 'Usuario IKAAN PETS' },
    });
    expect(typeof received.body.receivedAt).toBe('string');
    expect(received.body.lines[0]).toMatchObject({
      receivedQuantity: 4,
      shortageQuantity: 0,
      surplusQuantity: 0,
      surplusNote: null,
      destinationProductId: destMatch.id,
      destinationVariantId: null,
      shortageResolution: null,
      warnings: [],
    });

    // The copy: same data, axes and both variants, prices, image by URL.
    const copyId = received.body.lines[1].destinationProductId as string;
    const copy = await db.product.findUniqueOrThrow({
      where: { id: copyId },
      include: {
        axes: { orderBy: { position: 'asc' } },
        variants: {
          orderBy: { name: 'asc' },
          include: { variantPrices: { include: { priceList: true } } },
        },
        priceLists: true,
        images: true,
      },
    });
    expect(copy).toMatchObject({
      tenantId: dest.tenantId,
      name: collar.name,
      description: 'Collar de nylon',
      hasVariants: true,
      useStock: true,
      sellInPos: collar.sellInPos,
      includeInOnlineCatalog: collar.includeInOnlineCatalog,
    });
    expect(copy.axes.map((a) => a.name)).toEqual(['Tamaño', 'Color']);
    expect(copy.variants.map((v) => [v.name, v.sku, v.quantity])).toEqual([
      ['Chico / Azul', chico.sku, 3],
      ['Grande / Rojo', grande.sku, 0],
    ]);
    expect(received.body.lines[1].destinationVariantId).toBe(
      copy.variants[0].id,
    );
    expect(
      copy.priceLists.find((l) => l.globalPriceListId === publicListId)
        ?.priceCents,
    ).toBe(9900);
    expect(
      copy.variants.map(
        (v) =>
          v.variantPrices.find(
            (vp) => vp.priceList.globalPriceListId === publicListId,
          )?.priceCents,
      ),
    ).toEqual([11000, 13000]);
    expect(copy.images.map((i) => [i.url, i.isMain])).toEqual([
      ['https://cdn.example.com/collar.jpg', true],
    ]);

    const [m, pk] = await Promise.all([
      db.product.findUniqueOrThrow({ where: { id: destMatch.id } }),
      db.product.findUniqueOrThrow({ where: { id: destPick.id } }),
    ]);
    expect([m.quantity, pk.quantity]).toEqual([6, 3]);
    const kardex = await db.stockMovement.findMany({
      where: { tenantId: dest.tenantId, groupId: sent.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(
      kardex.map((k) => [k.type, k.groupType, k.bucketKind, k.delta, k.note]),
    ).toEqual([
      ['TRANSFER_IN', 'TRANSFER', 'PRODUCT_UNTRACKED', 4, sent.folio],
      ['TRANSFER_IN', 'TRANSFER', 'VARIANT', 3, sent.folio],
      ['TRANSFER_IN', 'TRANSFER', 'PRODUCT_UNTRACKED', 2, sent.folio],
    ]);
    // Nothing is written in the source on receipt (S1).
    expect(
      await db.stockMovement.count({
        where: { tenantId: source.tenantId, type: 'TRANSFER_IN' },
      }),
    ).toBe(0);

    // Next transfer: every line proposes its saved link, the sibling variant
    // of the copied product included (product link + combination).
    const next = await sendTransfer(source, dest, [
      line(matched.id, 1),
      line(collar.id, 1, { variantId: grande.id }),
      line(picked.id, 1),
    ]);
    const preview = await dest.call(
      'get',
      `/inventory/transfers/${next.id}/receive-preview`,
    );
    expect(
      preview.body.lines.map((l: Json) => [
        l.proposal.matchedBy,
        l.proposal.productId,
        l.proposal.variantId,
      ]),
    ).toEqual([
      ['LINK', destMatch.id, null],
      ['LINK', copyId, copy.variants[1].id],
      ['LINK', destPick.id, null],
    ]);
  });

  it('T2 S4 — AUTO applies the proposal (NONE → COPY); copyPrices=false leaves the copy without prices', async () => {
    const { source, dest } = await trio();
    await settings(dest, { copyPolicy: 'AUTO', copyPrices: false });
    const skuText = `AUTO-${code()}`;
    const known = await source.product({ quantity: 5, sku: skuText });
    const fresh = await source.product({
      quantity: 5,
      sku: `NEW-${code()}`,
      purchaseNetCostCents: 4321,
    });
    await db.priceList.create({
      data: {
        tenantId: source.tenantId,
        productId: fresh.id,
        globalPriceListId: publicListId,
        priceCents: 15000,
      },
    });
    const destKnown = await dest.product({ sku: skuText });
    const sent = await sendTransfer(source, dest, [
      line(known.id, 2),
      line(fresh.id, 3),
    ]);
    const ids: string[] = sent.lines.map((l: Json) => l.id);
    const res = await dest.call(
      'post',
      `/inventory/transfers/${sent.id}/receive`,
      {
        expectedVersion: 2,
        lines: [receiveLine(ids[0], 2), receiveLine(ids[1], 3)],
      },
    );
    expect(res.status).toBe(200);
    expect(res.body.lines[0].destinationProductId).toBe(destKnown.id);
    const copy = await db.product.findUniqueOrThrow({
      where: { id: res.body.lines[1].destinationProductId },
      include: { priceLists: true },
    });
    expect(copy).toMatchObject({
      tenantId: dest.tenantId,
      sku: fresh.sku,
      quantity: 3,
      purchaseNetCostCents: 4321,
    });
    expect(
      copy.priceLists.find((l) => l.globalPriceListId === publicListId)
        ?.priceCents,
    ).toBe(0);
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: destKnown.id } }))
        .quantity,
    ).toBe(2);
  });

  it('T2 S3 — COPY of a product whose SKU already exists in the destination receives into the match (no 409)', async () => {
    const { source, dest } = await trio();
    const skuText = `DUP-${code()}`;
    const p = await source.product({ quantity: 4, sku: skuText });
    const existing = await dest.product({ sku: skuText });
    const sent = await sendTransfer(source, dest, [line(p.id, 4)]);
    const res = await dest.call(
      'post',
      `/inventory/transfers/${sent.id}/receive`,
      {
        expectedVersion: 2,
        lines: [receiveLine(sent.lines[0].id, 4, { mode: 'COPY' })],
      },
    );
    expect(res.status).toBe(200);
    expect(res.body.lines[0].destinationProductId).toBe(existing.id);
    expect(await db.product.count({ where: { tenantId: dest.tenantId } })).toBe(
      1,
    );
  });

  it('T2 S5 — lots add to the same lot number or are created; a destination without lots gets untracked units and a warning', async () => {
    const { source, dest } = await trio();
    const lotted = await source.product({
      useLotsAndExpirations: true,
      quantity: 5,
      sku: `LOT-${code()}`,
    });
    await source.lot(lotted.id, 'L-A', 3, '2099-01-31');
    await source.lot(lotted.id, 'L-B', 2, '2099-06-30');
    const plain = await source.product({
      useLotsAndExpirations: true,
      quantity: 2,
      sku: `LOTP-${code()}`,
    });
    await source.lot(plain.id, 'L-C', 2, '2099-03-31');

    const destLotted = await dest.product({
      useLotsAndExpirations: true,
      quantity: 1,
      sku: lotted.sku,
    });
    const destA = await dest.lot(destLotted.id, 'L-A', 1, '2099-01-31');
    const destPlain = await dest.product({ quantity: 0, sku: plain.sku });

    const sent = await sendTransfer(source, dest, [
      line(lotted.id, 5),
      line(plain.id, 2),
    ]);
    const preview = await dest.call(
      'get',
      `/inventory/transfers/${sent.id}/receive-preview`,
    );
    expect(preview.body.lines[0]).toMatchObject({
      lots: [
        { lotNumber: 'L-A', expirationDate: '2099-01-31', quantity: 3 },
        { lotNumber: 'L-B', expirationDate: '2099-06-30', quantity: 2 },
      ],
      warnings: [],
    });
    expect(preview.body.lines[1].warnings).toEqual([
      'DESTINATION_WITHOUT_LOTS',
    ]);

    const ids: string[] = sent.lines.map((l: Json) => l.id);
    const res = await dest.call(
      'post',
      `/inventory/transfers/${sent.id}/receive`,
      {
        expectedVersion: 2,
        lines: [
          receiveLine(ids[0], 5, { mode: 'MATCH' }),
          receiveLine(ids[1], 2, { mode: 'MATCH' }),
        ],
      },
    );
    expect(res.status).toBe(200);
    expect(res.body.lines[1].warnings).toEqual(['DESTINATION_WITHOUT_LOTS']);
    const lots = await db.lot.findMany({
      where: { productId: destLotted.id },
      orderBy: { lotNumber: 'asc' },
    });
    expect(
      lots.map((l) => [
        l.id === destA.id,
        l.lotNumber,
        l.quantity,
        l.expirationDate.toISOString().slice(0, 10),
      ]),
    ).toEqual([
      [true, 'L-A', 4, '2099-01-31'],
      [false, 'L-B', 2, '2099-06-30'],
    ]);
    const [pl, pp] = await Promise.all([
      db.product.findUniqueOrThrow({ where: { id: destLotted.id } }),
      db.product.findUniqueOrThrow({ where: { id: destPlain.id } }),
    ]);
    expect([pl.quantity, pp.quantity]).toEqual([6, 2]);
    expect(await db.lot.count({ where: { productId: destPlain.id } })).toBe(0);
  });

  it('T2 S7 — destination cost: LAST_COST takes the source net cost, WEIGHTED_AVERAGE averages it, KEEP keeps it', async () => {
    const { source, dest } = await trio();
    const run = async (policy: string) => {
      await settings(dest, { costPolicy: policy });
      const skuText = `COST-${code()}`;
      const p = await source.product({
        quantity: 10,
        sku: skuText,
        purchaseNetCostCents: 200,
      });
      const target = await dest.product({
        quantity: 10,
        sku: skuText,
        purchaseNetCostCents: 100,
      });
      const sent = await sendTransfer(source, dest, [line(p.id, 10)]);
      const res = await dest.call(
        'post',
        `/inventory/transfers/${sent.id}/receive`,
        {
          expectedVersion: 2,
          lines: [receiveLine(sent.lines[0].id, 10, { mode: 'MATCH' })],
        },
      );
      expect(res.status).toBe(200);
      return (await db.product.findUniqueOrThrow({ where: { id: target.id } }))
        .purchaseNetCostCents;
    };
    expect(await run('LAST_COST')).toBe(200);
    expect(await run('WEIGHTED_AVERAGE')).toBe(150);
    expect(await run('KEEP')).toBe(100);
  });

  it('T2 S6 — surplus needs a note; shortage → RECEIVED_WITH_DIFFERENCES → RETURN_TO_SOURCE and WRITE_OFF → RECEIVED; notices', async () => {
    const { source, dest } = await trio();
    const lotted = await source.product({
      useLotsAndExpirations: true,
      quantity: 5,
      sku: `SH-${code()}`,
    });
    const lotA = await source.lot(lotted.id, 'L-A', 3, '2099-01-31');
    const lotB = await source.lot(lotted.id, 'L-B', 2, '2099-06-30');
    const lost = await source.product({ quantity: 4, sku: `LOST-${code()}` });
    const extra = await source.product({ quantity: 2, sku: `EXTRA-${code()}` });
    const destLotted = await dest.product({
      useLotsAndExpirations: true,
      sku: lotted.sku,
    });
    const destLost = await dest.product({ sku: lost.sku });
    const destExtra = await dest.product({ sku: extra.sku });

    const sent = await sendTransfer(source, dest, [
      line(lotted.id, 5),
      line(lost.id, 4),
      line(extra.id, 2),
    ]);
    // S10: the destination holders of receive are notified on send.
    const sentNotices = await db.outboxEvent.findMany({
      where: { tenantId: dest.tenantId, aggregateId: sent.id },
    });
    expect(
      sentNotices.map((n) => [n.eventType, (n.payload as Json).type]),
    ).toEqual([['chatbot_request.notify', 'TRANSFER_SENT']]);
    expect(sentNotices[0].payload).toMatchObject({
      transferId: sent.id,
      folio: sent.folio,
    });

    const ids: string[] = sent.lines.map((l: Json) => l.id);
    const path = `/inventory/transfers/${sent.id}/receive`;
    const body = (note: string | null) => ({
      expectedVersion: 2,
      lines: [
        receiveLine(ids[0], 4, { mode: 'MATCH' }),
        receiveLine(ids[1], 1, { mode: 'MATCH' }),
        receiveLine(ids[2], 3, { mode: 'MATCH' }, { surplusNote: note }),
      ],
    });
    const noNote = await dest.call('post', path, body(null));
    expect([noNote.status, noNote.body.error]).toEqual([
      400,
      'TRANSFER_SURPLUS_NOTE_REQUIRED',
    ]);
    const received = await dest.call('post', path, body('Vino uno de más'));
    expect(received.status).toBe(200);
    expect(received.body.status).toBe('RECEIVED_WITH_DIFFERENCES');
    expect(
      received.body.lines.map((l: Json) => [
        l.receivedQuantity,
        l.shortageQuantity,
        l.surplusQuantity,
        l.surplusNote,
      ]),
    ).toEqual([
      [4, 1, 0, null],
      [1, 3, 0, null],
      [3, 0, 1, 'Vino uno de más'],
    ]);
    // Received units fill the sent lots in order (L-A 3, then L-B 1).
    const destLots = await db.lot.findMany({
      where: { productId: destLotted.id },
      orderBy: { lotNumber: 'asc' },
    });
    expect(destLots.map((l) => [l.lotNumber, l.quantity])).toEqual([
      ['L-A', 3],
      ['L-B', 1],
    ]);
    const [dl, de] = await Promise.all([
      db.product.findUniqueOrThrow({ where: { id: destLost.id } }),
      db.product.findUniqueOrThrow({ where: { id: destExtra.id } }),
    ]);
    expect([dl.quantity, de.quantity]).toEqual([1, 3]);
    // S10: the source holders of send are notified of the differences.
    const diffNotices = await db.outboxEvent.findMany({
      where: { tenantId: source.tenantId, aggregateId: sent.id },
    });
    expect(diffNotices.map((n) => (n.payload as Json).type)).toEqual([
      'TRANSFER_RECEIVED_WITH_DIFFERENCES',
    ]);

    const resolve = (b: Branch, extraBody: Json, version: number) =>
      b.call('post', `/inventory/transfers/${sent.id}/resolve-shortage`, {
        expectedVersion: version,
        reason: 'Se quedó en el camión',
        ...extraBody,
      });
    const byDest = await resolve(
      dest,
      { lineId: ids[0], action: 'RETURN_TO_SOURCE' },
      3,
    );
    expect([byDest.status, byDest.body.error]).toEqual([
      403,
      'TRANSFER_NOT_SOURCE',
    ]);
    const noShortage = await resolve(
      source,
      { lineId: ids[2], action: 'WRITE_OFF' },
      3,
    );
    expect([noShortage.status, noShortage.body.error]).toEqual([
      409,
      'TRANSFER_NO_SHORTAGE',
    ]);

    const returned = await resolve(
      source,
      { lineId: ids[0], action: 'RETURN_TO_SOURCE' },
      3,
    );
    expect(returned.status).toBe(200);
    expect(returned.body).toMatchObject({
      status: 'RECEIVED_WITH_DIFFERENCES',
      version: 4,
    });
    expect(returned.body.lines[0].shortageResolution).toMatchObject({
      action: 'RETURN_TO_SOURCE',
      reason: 'Se quedó en el camión',
      resolvedBy: { displayName: 'Usuario CEDIS' },
    });
    // The missing unit returns to the lot it left from (L-B).
    const [a, b, p] = await Promise.all([
      db.lot.findUniqueOrThrow({ where: { id: lotA.id } }),
      db.lot.findUniqueOrThrow({ where: { id: lotB.id } }),
      db.product.findUniqueOrThrow({ where: { id: lotted.id } }),
    ]);
    expect([a.quantity, b.quantity, p.quantity]).toEqual([0, 1, 1]);
    const back = await db.stockMovement.findMany({
      where: { tenantId: source.tenantId, type: 'TRANSFER_SHORTAGE_RETURN' },
    });
    expect(
      back.map((m) => [m.bucketKind, m.lotId, m.delta, m.groupId]),
    ).toEqual([['LOT', lotB.id, 1, sent.id]]);

    const lostBefore = await evidence(source.tenantId);
    const written = await resolve(
      source,
      { lineId: ids[1], action: 'WRITE_OFF' },
      4,
    );
    expect(written.status).toBe(200);
    expect(written.body.status).toBe('RECEIVED');
    expect(written.body.lines[1].shortageResolution).toMatchObject({
      action: 'WRITE_OFF',
      reason: 'Se quedó en el camión',
    });
    const lostAfter = await evidence(source.tenantId);
    // No stock change in the source (the units already left at send).
    expect(lostAfter.slice(0, 4)).toEqual(lostBefore.slice(0, 4));

    const again = await resolve(
      source,
      { lineId: ids[1], action: 'WRITE_OFF' },
      5,
    );
    expect([again.status, again.body.error]).toEqual([
      409,
      'TRANSFER_STATE_CONFLICT',
    ]);
    const detail = await dest.call('get', `/inventory/transfers/${sent.id}`);
    expect(detail.body).toMatchObject({ status: 'RECEIVED', version: 5 });
  });

  it('T2 S6 — nothing arrived (0) and the sent lot was deleted: RETURN_TO_SOURCE puts the units in untracked stock', async () => {
    const { source, dest } = await trio();
    const lotted = await source.product({
      useLotsAndExpirations: true,
      quantity: 2,
      sku: `DEL-${code()}`,
    });
    const lot = await source.lot(lotted.id, 'L-X', 2, '2099-02-28');
    const target = await dest.product({ sku: lotted.sku });
    const sent = await sendTransfer(source, dest, [line(lotted.id, 2)]);
    await db.lot.delete({ where: { id: lot.id } });
    const received = await dest.call(
      'post',
      `/inventory/transfers/${sent.id}/receive`,
      {
        expectedVersion: 2,
        lines: [receiveLine(sent.lines[0].id, 0, { mode: 'MATCH' })],
      },
    );
    expect(received.status).toBe(200);
    expect(received.body).toMatchObject({
      status: 'RECEIVED_WITH_DIFFERENCES',
    });
    // Zero-receive fix: the MATCH sent for a 0 line is ignored.
    expect(received.body.lines[0]).toMatchObject({
      receivedQuantity: 0,
      shortageQuantity: 2,
      destinationProductId: null,
      warnings: ['NOT_RECEIVED'],
    });
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: target.id } }))
        .quantity,
    ).toBe(0);
    expect(
      await db.branchTransferProductLink.count({
        where: { tenantId: dest.tenantId },
      }),
    ).toBe(0);
    expect(
      await db.stockMovement.count({ where: { tenantId: dest.tenantId } }),
    ).toBe(0);
    const res = await source.call(
      'post',
      `/inventory/transfers/${sent.id}/resolve-shortage`,
      {
        expectedVersion: 3,
        lineId: sent.lines[0].id,
        action: 'RETURN_TO_SOURCE',
        reason: 'No salió del almacén',
      },
    );
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('RECEIVED');
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: lotted.id } }))
        .quantity,
    ).toBe(2);
    const back = await db.stockMovement.findMany({
      where: { tenantId: source.tenantId, type: 'TRANSFER_SHORTAGE_RETURN' },
    });
    expect(back.map((m) => [m.bucketKind, m.delta])).toEqual([
      ['PRODUCT_UNTRACKED', 2],
    ]);
  });

  it('S6 zero receive — ASK: a 0 line needs no destination and any sent one is ignored (no copy, link, kardex or cost); the whole quantity is the shortage', async () => {
    const { source, dest } = await trio();
    // «Alimento en hojuelas»: no match in the destination, nothing arrived.
    const flakes = await source.product({
      name: 'Alimento en hojuelas',
      quantity: 3,
      sku: `FLK-${code()}`,
      purchaseNetCostCents: 5000,
    });
    const copyZero = await source.product({
      quantity: 2,
      sku: `CZ-${code()}`,
    });
    const arrived = await source.product({
      quantity: 4,
      sku: `ARR-${code()}`,
    });
    const picked = await source.product({
      quantity: 2,
      sku: `PK-${code()}`,
    });
    const matched = await source.product({
      quantity: 5,
      sku: `MT-${code()}`,
      purchaseNetCostCents: 7000,
    });
    const destMatched = await dest.product({
      sku: matched.sku,
      purchaseNetCostCents: 100,
    });
    const sent = await sendTransfer(source, dest, [
      line(flakes.id, 3),
      line(copyZero.id, 2),
      line(arrived.id, 4),
      line(picked.id, 2),
      line(matched.id, 5),
    ]);
    const ids: string[] = sent.lines.map((l: Json) => l.id);
    const res = await dest.call(
      'post',
      `/inventory/transfers/${sent.id}/receive`,
      {
        expectedVersion: 2,
        lines: [
          receiveLine(ids[0], 0),
          receiveLine(ids[1], 0, { mode: 'COPY' }),
          receiveLine(ids[2], 4, { mode: 'COPY' }),
          // A PICK of a product that does not exist here: ignored, no 400.
          receiveLine(ids[3], '0' as unknown as number, {
            mode: 'PICK',
            productId: randomUUID(),
          }),
          receiveLine(ids[4], 0, { mode: 'MATCH' }),
        ],
      },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'RECEIVED_WITH_DIFFERENCES',
      version: 3,
    });
    const copyId = res.body.lines[2].destinationProductId;
    expect(copyId).toEqual(expect.any(String));
    expect(
      res.body.lines.map((l: Json) => [
        l.receivedQuantity,
        l.shortageQuantity,
        l.destinationProductId,
        l.destinationVariantId,
        l.destinationProductName,
        l.warnings,
      ]),
    ).toEqual([
      [0, 3, null, null, null, ['NOT_RECEIVED']],
      [0, 2, null, null, null, ['NOT_RECEIVED']],
      [4, 0, copyId, null, arrived.name, []],
      [0, 2, null, null, null, ['NOT_RECEIVED']],
      [0, 5, null, null, null, ['NOT_RECEIVED']],
    ]);
    // Only the line that arrived created a copy, a link and kardex rows.
    const destProducts = await db.product.findMany({
      where: { tenantId: dest.tenantId },
      orderBy: { createdAt: 'asc' },
    });
    expect(destProducts.map((p) => p.id).sort()).toEqual(
      [destMatched.id, copyId].sort(),
    );
    expect(
      destProducts.find((p) => p.id === destMatched.id)!.purchaseNetCostCents,
    ).toBe(100);
    const links = await db.branchTransferProductLink.findMany({
      where: { tenantId: dest.tenantId },
    });
    expect(links.map((l) => [l.sourceProductId, l.destProductId])).toEqual([
      [arrived.id, copyId],
    ]);
    const moves = await db.stockMovement.findMany({
      where: { tenantId: dest.tenantId },
    });
    expect(moves.map((m) => [m.type, m.productId, m.delta])).toEqual([
      ['TRANSFER_IN', copyId, 4],
    ]);
    const stored = await db.branchTransferLine.findMany({
      where: { transferId: sent.id },
      orderBy: { position: 'asc' },
    });
    expect(
      stored.map((l) => [l.receivedQuantity, l.destinationProductId]),
    ).toEqual([
      [0, null],
      [0, null],
      [4, copyId],
      [0, null],
      [0, null],
    ]);

    // The source resolves those shortages as any other (§10.3).
    const resolve = (lineId: string, action: string, version: number) =>
      source.call('post', `/inventory/transfers/${sent.id}/resolve-shortage`, {
        expectedVersion: version,
        lineId,
        action,
        reason: 'No llegó',
      });
    expect((await resolve(ids[0], 'RETURN_TO_SOURCE', 3)).status).toBe(200);
    expect((await resolve(ids[1], 'WRITE_OFF', 4)).status).toBe(200);
    expect((await resolve(ids[3], 'RETURN_TO_SOURCE', 5)).status).toBe(200);
    const last = await resolve(ids[4], 'RETURN_TO_SOURCE', 6);
    expect(last.status).toBe(200);
    expect(last.body.status).toBe('RECEIVED');
    const back = await db.product.findMany({
      where: { id: { in: [flakes.id, copyZero.id, picked.id, matched.id] } },
    });
    const qty = new Map(back.map((p) => [p.id, p.quantity]));
    expect([
      qty.get(flakes.id),
      qty.get(copyZero.id),
      qty.get(picked.id),
      qty.get(matched.id),
    ]).toEqual([3, 0, 2, 5]);
  });

  it('S6 zero receive — AUTO: a 0 line without destination creates no copy; all-zero receipt writes nothing in the destination', async () => {
    const { source, dest } = await trio();
    await settings(dest, { copyPolicy: 'AUTO' });
    const fresh = await source.product({ quantity: 3, sku: `AZ-${code()}` });
    const sent = await sendTransfer(source, dest, [line(fresh.id, 3)]);
    const res = await dest.call(
      'post',
      `/inventory/transfers/${sent.id}/receive`,
      { expectedVersion: 2, lines: [receiveLine(sent.lines[0].id, 0)] },
    );
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('RECEIVED_WITH_DIFFERENCES');
    expect(res.body.lines[0]).toMatchObject({
      receivedQuantity: 0,
      shortageQuantity: 3,
      destinationProductId: null,
      destinationProductName: null,
      warnings: ['NOT_RECEIVED'],
    });
    const [products, links, moves] = await Promise.all([
      db.product.count({ where: { tenantId: dest.tenantId } }),
      db.branchTransferProductLink.count({
        where: { tenantId: dest.tenantId },
      }),
      db.stockMovement.count({ where: { tenantId: dest.tenantId } }),
    ]);
    expect([products, links, moves]).toEqual([0, 0, 0]);
  });

  it('T2 S1 — only the destination receives (source 403, third 404), once, from SENT; idempotent replay', async () => {
    const { source, dest, third } = await trio();
    const p = await source.product({ quantity: 5, sku: `ONE-${code()}` });
    const target = await dest.product({ sku: p.sku });
    const sent = await sendTransfer(source, dest, [line(p.id, 2)]);
    const path = `/inventory/transfers/${sent.id}/receive`;
    const body = {
      expectedVersion: 2,
      lines: [receiveLine(sent.lines[0].id, 2, { mode: 'MATCH' })],
    };
    const bySource = await source.call('post', path, body);
    expect([bySource.status, bySource.body.error]).toEqual([
      403,
      'TRANSFER_NOT_DESTINATION',
    ]);
    const byThird = await third.call('post', path, body);
    expect([byThird.status, byThird.body.error]).toEqual([404, 'NOT_FOUND']);
    const stale = await dest.call('post', path, {
      ...body,
      expectedVersion: 1,
    });
    expect([stale.status, stale.body.error]).toEqual([409, 'VERSION_CONFLICT']);

    const first = await dest.call('post', path, body, 'r');
    const replay = await dest.call('post', path, body, 'r');
    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: target.id } }))
        .quantity,
    ).toBe(2);
    const twice = await dest.call('post', path, {
      ...body,
      expectedVersion: 3,
    });
    expect([twice.status, twice.body.error]).toEqual([
      409,
      'TRANSFER_STATE_CONFLICT',
    ]);
    // A received transfer cannot be recalled by the source.
    const recall = await source.call(
      'post',
      `/inventory/transfers/${sent.id}/cancel`,
      { expectedVersion: 3, reason: 'tarde' },
    );
    expect([recall.status, recall.body.error]).toEqual([
      409,
      'TRANSFER_ALREADY_RECEIVED',
    ]);
    // A draft is never receivable (the destination cannot even see it).
    const draftOnly = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(p.id, 1)]),
    );
    const hidden = await dest.call(
      'get',
      `/inventory/transfers/${draftOnly.body.id}/receive-preview`,
    );
    expect([hidden.status, hidden.body.error]).toEqual([404, 'NOT_FOUND']);
  });
  // ---------------------------------------------------------------------------
  // bulk-selling / T3 (S7) — bulk («granel») lines: kg in, grams inside
  // ---------------------------------------------------------------------------

  it('S7 bulk — 0.5 kg: draft in grams, send, receive as COPY keeps bulk + presentations; integer lines unchanged', async () => {
    const { source, dest } = await trio();
    const croqueta = await source.product({
      unit: 'KILOGRAMO',
      soldInBulk: true,
      quantityScale: 1000,
      quantity: 2000,
      minQuantity: 500,
      sku: `CROQ-${code()}`,
      purchaseNetCostCents: 6000,
      purchaseGrossCostCents: 6000,
    });
    await db.bulkPresentation.create({
      data: {
        tenantId: source.tenantId,
        productId: croqueta.id,
        name: 'Bolsa 400 g',
        baseQuantity: 400,
        fixedPriceCents: 3500,
        sku: `CROQ400-${code()}`,
        position: 0,
      },
    });
    await db.bulkPresentation.create({
      data: {
        tenantId: source.tenantId,
        productId: croqueta.id,
        name: 'Archivada',
        baseQuantity: 1000,
        position: 1,
        archivedAt: new Date(),
      },
    });
    const plain = await source.product({ quantity: 5, sku: `PL-${code()}` });

    // Non-bulk fractions stay refused (draft and receive).
    const before = await evidence(source.tenantId);
    const bad = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(plain.id, 1.5)]),
    );
    expect([bad.status, bad.body.error]).toEqual([
      400,
      'TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED',
    ]);
    expect(await evidence(source.tenantId)).toEqual(before);

    const created = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(croqueta.id, 0.5), line(plain.id, 2)]),
    );
    expect(created.status).toBe(201);
    expect(created.body.lines[0]).toMatchObject({
      quantity: 500,
      quantityScale: 1000,
      displayUnit: 'kg',
      quantityDisplay: '0.500',
    });
    expect(created.body.lines[1]).toMatchObject({
      quantity: 2,
      quantityScale: 1,
      displayUnit: null,
      quantityDisplay: '2',
    });
    const sent = await source.call(
      'post',
      `/inventory/transfers/${created.body.id}/send`,
      { expectedVersion: 1 },
    );
    expect(sent.status).toBe(200);
    expect(sent.body.lines[0]).toMatchObject({
      untrackedQuantity: 500,
      untrackedQuantityDisplay: '0.500',
    });
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: croqueta.id } }))
        .quantity,
    ).toBe(1500);
    const out = await db.stockMovement.findMany({
      where: { tenantId: source.tenantId, groupId: created.body.id },
      orderBy: { productId: 'asc' },
    });
    expect(
      out.map((m) => [m.productId === croqueta.id, m.delta, m.quantityScale]),
    ).toEqual(
      expect.arrayContaining([
        [true, -500, 1000],
        [false, -2, 1],
      ]),
    );

    const preview = await dest.call(
      'get',
      `/inventory/transfers/${created.body.id}/receive-preview`,
    );
    expect(preview.status).toBe(200);
    expect(preview.body.lines[0]).toMatchObject({
      quantity: 500,
      quantityScale: 1000,
      displayUnit: 'kg',
      quantityDisplay: '0.500',
    });

    const plainBad = await dest.call(
      'post',
      `/inventory/transfers/${created.body.id}/receive`,
      {
        expectedVersion: 2,
        lines: [
          receiveLine(sent.body.lines[0].id, 0.5, { mode: 'COPY' }),
          receiveLine(sent.body.lines[1].id, 1.5, { mode: 'COPY' }),
        ],
      },
    );
    expect([plainBad.status, plainBad.body.error]).toEqual([
      400,
      'TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED',
    ]);

    const received = await dest.call(
      'post',
      `/inventory/transfers/${created.body.id}/receive`,
      {
        expectedVersion: 2,
        lines: [
          receiveLine(sent.body.lines[0].id, '0.5', { mode: 'COPY' }),
          receiveLine(sent.body.lines[1].id, 2, { mode: 'COPY' }),
        ],
      },
    );
    expect(received.status).toBe(200);
    expect(received.body.status).toBe('RECEIVED');
    expect(received.body.lines[0]).toMatchObject({
      receivedQuantity: 500,
      receivedQuantityDisplay: '0.500',
    });
    const copyId = received.body.lines[0].destinationProductId as string;
    const copy = await db.product.findUniqueOrThrow({
      where: { id: copyId },
      include: { bulkPresentations: { orderBy: { position: 'asc' } } },
    });
    expect(copy).toMatchObject({
      unit: 'KILOGRAMO',
      soldInBulk: true,
      quantityScale: 1000,
      quantity: 500,
      minQuantity: 500,
      purchaseNetCostCents: 6000,
    });
    // Only the active presentations travel (archived ones stay behind).
    expect(
      copy.bulkPresentations.map((pr) => [
        pr.tenantId,
        pr.name,
        pr.baseQuantity,
        pr.fixedPriceCents,
        pr.archivedAt,
      ]),
    ).toEqual([[dest.tenantId, 'Bolsa 400 g', 400, 3500, null]]);
    const inMoves = await db.stockMovement.findMany({
      where: { tenantId: dest.tenantId, productId: copyId },
    });
    expect(inMoves.map((m) => [m.delta, m.quantityScale])).toEqual([
      [500, 1000],
    ]);
    const plainCopy = await db.product.findUniqueOrThrow({
      where: { id: received.body.lines[1].destinationProductId },
    });
    expect(plainCopy).toMatchObject({
      soldInBulk: false,
      quantityScale: 1,
      quantity: 2,
    });
  });

  it('S7 bulk — shortage of 0.2 kg returns 200 g; recall of a SENT bulk transfer returns the grams', async () => {
    const { source, dest } = await trio();
    const bulk = (data: Json = {}) =>
      source.product({
        unit: 'KILOGRAMO',
        soldInBulk: true,
        quantityScale: 1000,
        quantity: 1000,
        sku: `BK-${code()}`,
        ...data,
      });
    const a = await bulk();
    await dest.product({
      unit: 'KILOGRAMO',
      soldInBulk: true,
      quantityScale: 1000,
      sku: a.sku,
    });
    const sent = await sendTransfer(source, dest, [line(a.id, '0.5')]);
    const received = await dest.call(
      'post',
      `/inventory/transfers/${sent.id}/receive`,
      {
        expectedVersion: 2,
        lines: [receiveLine(sent.lines[0].id, 0.3, { mode: 'MATCH' })],
      },
    );
    expect(received.status).toBe(200);
    expect(received.body.status).toBe('RECEIVED_WITH_DIFFERENCES');
    expect(received.body.lines[0]).toMatchObject({
      receivedQuantity: 300,
      shortageQuantity: 200,
      shortageQuantityDisplay: '0.200',
    });
    const resolved = await source.call(
      'post',
      `/inventory/transfers/${sent.id}/resolve-shortage`,
      {
        expectedVersion: 3,
        lineId: sent.lines[0].id,
        action: 'RETURN_TO_SOURCE',
        reason: 'Se quedó en el camión',
      },
    );
    expect(resolved.status).toBe(200);
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: a.id } })).quantity,
    ).toBe(700);

    const b = await bulk();
    const recall = await sendTransfer(source, dest, [line(b.id, 0.25)]);
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: b.id } })).quantity,
    ).toBe(750);
    const cancelled = await source.call(
      'post',
      `/inventory/transfers/${recall.id}/cancel`,
      { expectedVersion: 2, reason: 'Ya no' },
    );
    expect(cancelled.status).toBe(200);
    expect(
      (await db.product.findUniqueOrThrow({ where: { id: b.id } })).quantity,
    ).toBe(1000);
  });

  it('S7 bulk — a destination product in another scale is refused with 409 TRANSFER_SCALE_MISMATCH naming every offending line', async () => {
    const { source, dest } = await trio();
    const a = await source.product({
      unit: 'KILOGRAMO',
      soldInBulk: true,
      quantityScale: 1000,
      quantity: 1000,
      sku: `MM-${code()}`,
    });
    const b = await source.product({
      unit: 'KILOGRAMO',
      soldInBulk: true,
      quantityScale: 1000,
      quantity: 1000,
      sku: `MC-${code()}`,
    });
    // Same SKUs in the destination, sold by whole kg (scale 1).
    const destA = await dest.product({ unit: 'KILOGRAMO', sku: a.sku });
    const destB = await dest.product({ unit: 'KILOGRAMO', sku: b.sku });
    const sent = await sendTransfer(source, dest, [
      line(a.id, 1),
      line(b.id, 0.5),
    ]);
    const preview = await dest.call(
      'get',
      `/inventory/transfers/${sent.id}/receive-preview`,
    );
    expect(preview.body.lines[0].warnings).toContain(
      'DESTINATION_SCALE_MISMATCH',
    );
    const before = await evidence(dest.tenantId);
    // Line 1 by MATCH, line 2 by COPY whose code already exists here.
    const res = await dest.call(
      'post',
      `/inventory/transfers/${sent.id}/receive`,
      {
        expectedVersion: 2,
        lines: [
          receiveLine(sent.lines[0].id, 1, { mode: 'MATCH' }),
          receiveLine(sent.lines[1].id, 0.5, { mode: 'COPY' }),
        ],
      },
    );
    expect(res.body).toEqual({
      statusCode: 409,
      error: 'TRANSFER_SCALE_MISMATCH',
      details: {
        mismatches: [
          {
            lineId: sent.lines[0].id,
            productId: a.id,
            variantId: null,
            destinationProductId: destA.id,
            quantityScale: 1000,
            productQuantityScale: 1,
          },
          {
            lineId: sent.lines[1].id,
            productId: b.id,
            variantId: null,
            destinationProductId: destB.id,
            quantityScale: 1000,
            productQuantityScale: 1,
          },
        ],
      },
    });
    expect(await evidence(dest.tenantId)).toEqual(before);
  });

  it('S7 bulk — send refuses a line whose source product changed scale since the draft (409 TRANSFER_SCALE_MISMATCH with lineId)', async () => {
    const { source, dest } = await trio();
    const a = await source.product({
      unit: 'KILOGRAMO',
      soldInBulk: true,
      quantityScale: 1000,
      quantity: 1000,
    });
    const plain = await source.product({ quantity: 5 });
    const created = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(plain.id, 1), line(a.id, 0.5)]),
    );
    expect(created.status).toBe(201);
    // Bypasses the conversion guard (§3.4) on purpose.
    await db.product.update({
      where: { id: a.id },
      data: { soldInBulk: false, quantityScale: 1, quantity: 1 },
    });
    const before = await evidence(source.tenantId);
    const res = await source.call(
      'post',
      `/inventory/transfers/${created.body.id}/send`,
      { expectedVersion: 1 },
    );
    expect(res.body).toEqual({
      statusCode: 409,
      error: 'TRANSFER_SCALE_MISMATCH',
      details: {
        mismatches: [
          {
            lineId: created.body.lines[1].id,
            productId: a.id,
            variantId: null,
            destinationProductId: null,
            quantityScale: 1000,
            productQuantityScale: 1,
          },
        ],
      },
    });
    expect(await evidence(source.tenantId)).toEqual(before);
  });

  it('S7 bulk — TRANSFER_INSUFFICIENT_STOCK and requestedLots carry kg / l display fields', async () => {
    const { source, dest } = await trio();
    const lotted = await source.product({
      unit: 'KILOGRAMO',
      soldInBulk: true,
      quantityScale: 1000,
      useLotsAndExpirations: true,
      quantity: 600,
    });
    const lotA = await source.lot(lotted.id, 'G-A', 600, '2099-01-31');
    const loose = await source.product({
      unit: 'LITRO',
      soldInBulk: true,
      quantityScale: 1000,
      quantity: 300,
    });
    const created = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [
        line(lotted.id, 0.8, { lots: [{ lotId: lotA.id, quantity: 0.8 }] }),
        line(loose.id, 0.5),
      ]),
    );
    expect(created.status).toBe(201);
    expect(created.body.lines[0].requestedLots).toEqual([
      { lotId: lotA.id, quantity: 800, quantityDisplay: '0.800' },
    ]);
    const before = await evidence(source.tenantId);
    const res = await source.call(
      'post',
      `/inventory/transfers/${created.body.id}/send`,
      { expectedVersion: 1 },
    );
    expect([res.status, res.body.error]).toEqual([
      409,
      'TRANSFER_INSUFFICIENT_STOCK',
    ]);
    expect(res.body.details.shortages).toEqual([
      {
        lineId: created.body.lines[0].id,
        productId: lotted.id,
        variantId: null,
        lotId: lotA.id,
        required: 800,
        available: 600,
        quantityScale: 1000,
        displayUnit: 'kg',
        requiredDisplay: '0.800',
        availableDisplay: '0.600',
      },
      {
        lineId: created.body.lines[1].id,
        productId: loose.id,
        variantId: null,
        lotId: null,
        required: 500,
        available: 300,
        quantityScale: 1000,
        displayUnit: 'l',
        requiredDisplay: '0.500',
        availableDisplay: '0.300',
      },
    ]);
    expect(await evidence(source.tenantId)).toEqual(before);
  });

  // ===========================================================================
  // Read gaps (doc 71 §3.4, §4.2, §10.1): linkedFromFolio, destination names,
  // availableAtSource, staleDays and role counts.
  // ===========================================================================

  it('S3 links — LINK proposals name the transfer that saved / refreshed the link (linkedFromFolio); never a transfer the viewer cannot see', async () => {
    const { source, dest, third } = await trio();
    const picked = await source.product({ quantity: 9 });
    const legacy = await source.product({ quantity: 9 });
    const foreign = await source.product({ quantity: 9 });
    const fresh = await source.product({ quantity: 9, sku: `F-${code()}` });
    const destPick = await dest.product({ name: 'Elegido' });
    const legacyTarget = await dest.product({ name: 'Viejo' });
    const foreignTarget = await dest.product({ name: 'Ajeno' });
    // A link saved before linkedFromTransferId existed, and one pointing at a
    // transfer between source and the third sucursal (invisible to dest).
    const hidden = await sendTransfer(source, third, [line(foreign.id, 1)]);
    await db.branchTransferProductLink.createMany({
      data: [
        {
          tenantId: dest.tenantId,
          sourceTenantId: source.tenantId,
          sourceProductId: legacy.id,
          sourceVariantKey: '',
          destProductId: legacyTarget.id,
        },
        {
          tenantId: dest.tenantId,
          sourceTenantId: source.tenantId,
          sourceProductId: foreign.id,
          sourceVariantKey: '',
          destProductId: foreignTarget.id,
          linkedFromTransferId: hidden.id,
        },
      ],
    });

    const first = await sendTransfer(source, dest, [line(picked.id, 1)]);
    const received = await dest.call(
      'post',
      `/inventory/transfers/${first.id}/receive`,
      {
        expectedVersion: 2,
        lines: [
          receiveLine(first.lines[0].id, 1, {
            mode: 'PICK',
            productId: destPick.id,
          }),
        ],
      },
    );
    expect(received.status).toBe(200);
    const link = await db.branchTransferProductLink.findFirstOrThrow({
      where: { tenantId: dest.tenantId, sourceProductId: picked.id },
    });
    expect(link.linkedFromTransferId).toBe(first.id);

    const second = await sendTransfer(source, dest, [
      line(picked.id, 1),
      line(legacy.id, 1),
      line(foreign.id, 1),
      line(fresh.id, 1),
    ]);
    const preview = await dest.call(
      'get',
      `/inventory/transfers/${second.id}/receive-preview`,
    );
    expect(preview.status).toBe(200);
    expect(
      preview.body.lines.map((l: Json) => [
        l.proposal.matchedBy,
        l.proposal.linkedFromFolio,
      ]),
    ).toEqual([
      ['LINK', first.folio],
      ['LINK', null],
      ['LINK', null],
      ['NONE', null],
    ]);

    // Receiving again refreshes the link: the next proposal names `second`.
    const again = await dest.call(
      'post',
      `/inventory/transfers/${second.id}/receive`,
      {
        expectedVersion: 2,
        lines: second.lines.map((l: Json) =>
          receiveLine(l.id, 1, { mode: l.position === 3 ? 'COPY' : 'MATCH' }),
        ),
      },
    );
    expect(again.status).toBe(200);
    const thirdTransfer = await sendTransfer(source, dest, [
      line(picked.id, 1),
      line(legacy.id, 1),
    ]);
    const refreshed = await dest.call(
      'get',
      `/inventory/transfers/${thirdTransfer.id}/receive-preview`,
    );
    expect(
      refreshed.body.lines.map((l: Json) => l.proposal.linkedFromFolio),
    ).toEqual([second.folio, second.folio]);
  });

  it('S3 links — received lines freeze the destination product / variant names (null before the receipt)', async () => {
    const { source, dest } = await trio();
    const picked = await source.product({ quantity: 3 });
    const { product: collar, chico } = await variantProduct(
      source,
      `COL${code()}`,
    );
    const destPick = await dest.product({ name: 'Croqueta destino' });
    const sent = await sendTransfer(source, dest, [
      line(picked.id, 2),
      line(collar.id, 1, { variantId: chico.id }),
    ]);
    for (const l of sent.lines)
      expect([l.destinationProductName, l.destinationVariantName]).toEqual([
        null,
        null,
      ]);
    const received = await dest.call(
      'post',
      `/inventory/transfers/${sent.id}/receive`,
      {
        expectedVersion: 2,
        lines: [
          receiveLine(sent.lines[0].id, 2, {
            mode: 'PICK',
            productId: destPick.id,
          }),
          receiveLine(sent.lines[1].id, 1, { mode: 'COPY' }),
        ],
      },
    );
    expect(received.status).toBe(200);
    const names = (body: Json) =>
      body.lines.map((l: Json) => [
        l.destinationProductName,
        l.destinationVariantName,
      ]);
    expect(names(received.body)).toEqual([
      ['Croqueta destino', null],
      [collar.name, 'Chico / Azul'],
    ]);
    // Frozen: renaming the destination product later does not change them,
    // and both sides read the same names.
    await db.product.update({
      where: { id: destPick.id },
      data: { name: 'Renombrado' },
    });
    const forSource = await source.call(
      'get',
      `/inventory/transfers/${sent.id}`,
    );
    const forDest = await dest.call('get', `/inventory/transfers/${sent.id}`);
    expect(names(forSource.body)).toEqual(names(received.body));
    expect(names(forDest.body)).toEqual(names(received.body));
  });

  it('availableAtSource — live per DRAFT line for the source only (lots, variants, bulk); null after send and for the destination', async () => {
    const { source, dest, third } = await trio();
    const lotted = await source.product({
      useLotsAndExpirations: true,
      quantity: 14,
    });
    await source.lot(lotted.id, 'VENCIDO', 5, '2020-01-31');
    await source.lot(lotted.id, 'L-OK', 4, '2099-01-31');
    const { product: collar, chico } = await variantProduct(
      source,
      `COL${code()}`,
    );
    const bulk = await source.product({
      unit: 'KILOGRAMO',
      soldInBulk: true,
      quantityScale: 1000,
      quantity: 1500,
    });
    const created = await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [
        line(lotted.id, 2),
        line(collar.id, 1, { variantId: chico.id }),
        line(bulk.id, 0.5),
      ]),
    );
    expect(created.status).toBe(201);
    const expected = [
      // 14 on hand − 5 in an expired lot = 4 (valid lot) + 5 untracked.
      {
        quantity: 9,
        quantityScale: 1,
        displayUnit: null,
        quantityDisplay: '9',
      },
      {
        quantity: 5,
        quantityScale: 1,
        displayUnit: null,
        quantityDisplay: '5',
      },
      {
        quantity: 1500,
        quantityScale: 1000,
        displayUnit: 'kg',
        quantityDisplay: '1.500',
      },
    ];
    expect(created.body.lines.map((l: Json) => l.availableAtSource)).toEqual(
      expected,
    );
    const id = created.body.id as string;
    const detail = await source.call('get', `/inventory/transfers/${id}`);
    expect(detail.body.lines.map((l: Json) => l.availableAtSource)).toEqual(
      expected,
    );
    // Read live: a stock change shows on the next read.
    await db.variant.update({
      where: { id: chico.id },
      data: { quantity: 2 },
    });
    const list = await source.call('get', '/inventory/transfers?role=sent');
    expect(
      list.body.items[0].lines.map(
        (l: Json) => l.availableAtSource?.quantity ?? null,
      ),
    ).toEqual([9, 2, 1500]);

    const sent = await source.call('post', `/inventory/transfers/${id}/send`, {
      expectedVersion: 1,
    });
    expect(sent.status).toBe(200);
    const nulls = (body: Json) =>
      body.lines.map((l: Json) => l.availableAtSource);
    expect(nulls(sent.body)).toEqual([null, null, null]);
    const sourceAfter = await source.call('get', `/inventory/transfers/${id}`);
    expect(nulls(sourceAfter.body)).toEqual([null, null, null]);
    const forDest = await dest.call('get', `/inventory/transfers/${id}`);
    expect(forDest.status).toBe(200);
    expect(nulls(forDest.body)).toEqual([null, null, null]);
    const destList = await dest.call('get', '/inventory/transfers');
    expect(nulls(destList.body.items[0])).toEqual([null, null, null]);
    const forThird = await third.call('get', `/inventory/transfers/${id}`);
    expect([forThird.status, forThird.body.error]).toEqual([404, 'NOT_FOUND']);
  });

  it('S10 — staleDays of the viewer on list and detail without read:BranchTransferSettings; counts {sent, incoming, stale} per role; third sucursal isolated', async () => {
    const reader: Grant[] = [
      ['read', 'BranchTransfer'],
      ['create', 'BranchTransfer'],
      ['send', 'BranchTransfer'],
    ];
    const source = await branch('CEDIS', reader);
    const dest = await branch('IKAAN PETS', reader);
    const third = await branch('Otra sucursal', reader);
    await db.branchTransferSettings.create({
      data: { tenantId: source.tenantId, staleDays: 5 },
    });
    const noSettings = await source.call('get', '/inventory/transfer-settings');
    expect([noSettings.status, noSettings.body.error]).toEqual([
      403,
      'FORBIDDEN',
    ]);

    const p = await source.product({ quantity: 10 });
    const q = await dest.product({ quantity: 10 });
    const days = (n: number) => new Date(Date.now() - n * 24 * 3600 * 1000);
    // source → dest: one draft, one SENT 6 days ago, one SENT now.
    await source.call(
      'post',
      '/inventory/transfers',
      draft(dest, [line(p.id, 1)]),
    );
    const old = await sendTransfer(source, dest, [line(p.id, 1)]);
    const recent = await sendTransfer(source, dest, [line(p.id, 1)]);
    // dest → source: one SENT 4 days ago, plus a dest draft.
    const back = await sendTransfer(dest, source, [line(q.id, 1)]);
    await dest.call(
      'post',
      '/inventory/transfers',
      draft(source, [line(q.id, 1)]),
    );
    await db.branchTransfer.update({
      where: { id: old.id },
      data: { sentAt: days(6) },
    });
    await db.branchTransfer.update({
      where: { id: back.id },
      data: { sentAt: days(4) },
    });

    const sourceList = await source.call('get', '/inventory/transfers');
    expect(sourceList.status).toBe(200);
    expect(sourceList.body).toMatchObject({
      total: 4,
      staleDays: 5,
      // stale (staleDays 5): only `old`; `back` is 4 days old.
      counts: { sent: 3, incoming: 1, stale: 1 },
    });
    const destList = await dest.call('get', '/inventory/transfers');
    expect(destList.body).toMatchObject({
      total: 4,
      staleDays: 3,
      // stale (staleDays 3): `old` (incoming) and `back` (sent).
      // incoming = `old` + `recent`, both SENT pending receipt (L3).
      counts: { sent: 2, incoming: 2, stale: 2 },
    });
    // Counts ignore the page filters.
    const filtered = await source.call(
      'get',
      '/inventory/transfers?role=incoming&status=SENT&stale=true&limit=1',
    );
    expect(filtered.body).toMatchObject({
      items: [],
      total: 0,
      staleDays: 5,
      counts: { sent: 3, incoming: 1, stale: 1 },
    });
    const staleTab = await dest.call('get', '/inventory/transfers?stale=true');
    expect(staleTab.body.total).toBe(destList.body.counts.stale);

    const detail = await source.call('get', `/inventory/transfers/${old.id}`);
    expect(detail.body).toMatchObject({ staleDays: 5, stale: true });
    const destDetail = await dest.call('get', `/inventory/transfers/${old.id}`);
    expect(destDetail.body).toMatchObject({ staleDays: 3, stale: true });
    const backForSource = await source.call(
      'get',
      `/inventory/transfers/${back.id}`,
    );
    expect(backForSource.body).toMatchObject({ staleDays: 5, stale: false });
    expect(recent.staleDays).toBe(5);

    const thirdList = await third.call('get', '/inventory/transfers');
    expect(thirdList.body).toEqual({
      items: [],
      total: 0,
      page: 1,
      limit: 25,
      staleDays: 3,
      counts: { sent: 0, incoming: 0, stale: 0 },
    });
    for (const id of [old.id, back.id]) {
      const res = await third.call('get', `/inventory/transfers/${id}`);
      expect([res.status, res.body.error]).toEqual([404, 'NOT_FOUND']);
    }
  });

  it('S10 (L3) — counts.incoming counts only SENT pending receipt: RECEIVED, RECEIVED_WITH_DIFFERENCES and CANCELLED to the viewer do not count', async () => {
    const source = await branch('CEDIS');
    const dest = await branch('IKAAN PETS');
    const p = await source.product({ quantity: 10, sku: `L3-${code()}` });
    await dest.product({ sku: p.sku });
    const receive = async (t: Json, quantity: number) => {
      const res = await dest.call(
        'post',
        `/inventory/transfers/${t.id}/receive`,
        {
          expectedVersion: 2,
          lines: [receiveLine(t.lines[0].id, quantity, { mode: 'MATCH' })],
        },
      );
      expect(res.status).toBe(200);
      return res.body.status as string;
    };

    const pending = await sendTransfer(source, dest, [line(p.id, 1)]);
    const full = await sendTransfer(source, dest, [line(p.id, 2)]);
    const short = await sendTransfer(source, dest, [line(p.id, 2)]);
    const recalled = await sendTransfer(source, dest, [line(p.id, 1)]);
    expect(await receive(full, 2)).toBe('RECEIVED');
    expect(await receive(short, 1)).toBe('RECEIVED_WITH_DIFFERENCES');
    const cancelled = await source.call(
      'post',
      `/inventory/transfers/${recalled.id}/cancel`,
      { expectedVersion: 2, reason: 'ya no' },
    );
    expect([cancelled.status, cancelled.body.status]).toEqual([
      200,
      'CANCELLED',
    ]);

    const destList = await dest.call('get', '/inventory/transfers');
    expect(destList.status).toBe(200);
    // The four still appear under role=incoming; only `pending` is counted.
    const incomingTab = await dest.call(
      'get',
      '/inventory/transfers?role=incoming',
    );
    expect(incomingTab.body.total).toBe(4);
    expect(destList.body.counts).toEqual({ sent: 0, incoming: 1, stale: 0 });
    const pendingTab = await dest.call(
      'get',
      '/inventory/transfers?role=incoming&status=SENT',
    );
    expect(pendingTab.body.items.map((t: Json) => t.id)).toEqual([pending.id]);
    expect(pendingTab.body.total).toBe(destList.body.counts.incoming);
    // The source side is unchanged: `sent` still counts every state.
    const sourceList = await source.call('get', '/inventory/transfers');
    expect(sourceList.body.counts).toEqual({ sent: 4, incoming: 0, stale: 0 });
  });
});
