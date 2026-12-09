/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- supertest bodies are untyped JSON. */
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
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import { BranchesController } from './branches.controller';
import { TransferCommands } from './transfer-commands';
import { TransferQueries } from './transfer-queries';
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
      },
      {
        lotId: later.id,
        lotNumber: 'L-JUN',
        expirationDate: '2099-06-30',
        quantity: 4,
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
      { lotId: valid.id, quantity: 2 },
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
});
