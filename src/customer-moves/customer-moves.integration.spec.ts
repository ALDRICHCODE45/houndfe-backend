/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/require-await -- supertest bodies are untyped JSON; test doubles are async-shaped */
/**
 * move-user-customer / T7 (doc 80 §4; S5, S6) — PostgreSQL through the real
 * JWT → tenant → CASL chain: customer move eligibility, preview and the
 * one-transaction move (MOVE CREATE_NEW / LINK_EXISTING, USE_LINKED,
 * COPY_AND_LINK blockers), quotations with a new target folio, the origin
 * archived with movedTo, the CustomerMove trail, idempotency, token
 * conflicts, money re-checked under the lock, rollback; and the §4.4 reads
 * and refusals (detail movedTo / movedFrom, restore 409, POS search, 409
 * CUSTOMER_MOVED on assign and on charge).
 *
 * Every test owns its branches (Centro = origin, Norte = target), people,
 * customers and rows; link groups / events are removed by hand (they are
 * not tenant rows).
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { ClsService } from 'nestjs-cls';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import { CustomersModule } from '../customers/customers.module';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
} from '../delivery-zones/test-support/delivery-zone-world';
import { PrismaQuotationRepository } from '../quotations/infrastructure/prisma-quotation.repository';
import { PrismaSaleRepository } from '../sales/infrastructure/prisma-sale.repository';
import { SalesController } from '../sales/sales.controller';
import { SalesService } from '../sales/sales.service';
import { OutboxWriterService } from '../shared/outbox/outbox-writer.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { CustomerMoveService } from './application/customer-move.service';
import { CustomerMovesModule } from './customer-moves.module';
import { CustomerLinkApplyModule } from '../customer-links/apply/customer-link-apply.module';
import { CustomerMoveReader } from './infrastructure/customer-move.reader';
import { ChatbotRequestNotifyConsumer } from '../notifications/outbox/chatbot-request-notify.consumer';
import type { PrismaService } from '../shared/prisma/prisma.service';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;
const jwt = new JwtService({
  secret: TEST_JWT_SECRET,
  signOptions: { expiresIn: '1h' },
});

type Body = Record<string, any>;

describeIfDb('customer move (PostgreSQL, doc 80 §4)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const tenants: string[] = [];
  let app: INestApplication;
  const server = () => app.getHttpServer() as App;
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    app = await createZoneTestApp({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              PROMOTIONS_BUSINESS_TIMEZONE: 'America/Mexico_City',
              JWT_SECRET: TEST_JWT_SECRET,
              JWT_REFRESH_SECRET: 'customer-move-refresh',
            }),
          ],
        }),
        EventEmitterModule.forRoot(),
        CustomersModule,
        CustomerMovesModule,
        // T8 — the linked edits (doc 76 §6) of a moved customer.
        CustomerLinkApplyModule,
      ],
      controllers: [SalesController],
      providers: [
        {
          provide: SalesService,
          inject: [TenantPrismaService],
          useFactory: (tenantPrisma: TenantPrismaService) =>
            new SalesService(
              new PrismaSaleRepository(tenantPrisma),
              // SAFETY: the routes under test refuse before any catalog,
              // promotion, resolver or capacity call.
              {} as never,
              { emit: jest.fn() } as never,
              new OutboxWriterService(),
              tenantPrisma,
              { findActiveBySale: async () => [] },
              {} as never,
              {} as never,
              {} as never,
            ),
        },
      ],
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (tenants.length) {
      await prisma.customerLinkEvent.deleteMany({
        where: {
          OR: [
            { sourceTenantId: { in: tenants } },
            { targetTenantId: { in: tenants } },
          ],
        },
      });
      const members = await prisma.customerLinkMember.findMany({
        where: { tenantId: { in: tenants } },
        select: { groupId: true },
      });
      await prisma.customerLinkGroup.deleteMany({
        where: { id: { in: members.map((m) => m.groupId) } },
      });
      const pm = await prisma.productLinkMember.findMany({
        where: { tenantId: { in: tenants } },
        select: { groupId: true },
      });
      await prisma.productLinkGroup.deleteMany({
        where: { id: { in: pm.map((m) => m.groupId) } },
      });
    }
    await world.cleanup();
    tenants.length = 0;
  });

  afterAll(async () => {
    await app?.close();
    await disconnectWorldPrisma();
  });

  // ── fixtures ────────────────────────────────────────────────────────────
  async function branch(name: string) {
    const id = await world.tenant(`${name} ${randomUUID().slice(0, 6)}`);
    tenants.push(id);
    return id;
  }

  async function grant(userId: string, tenantId: string, grants: string[]) {
    const role = await prisma.role.create({
      data: { tenantId, name: `customer-move-${randomUUID()}` },
    });
    for (const g of grants) {
      const [subject, action] = g.split(':');
      const permission = await prisma.permission.upsert({
        where: { subject_action: { subject, action } },
        update: {},
        create: { subject, action, description: `${action} ${subject}` },
      });
      await prisma.rolePermission.create({
        data: { roleId: role.id, permissionId: permission.id },
      });
    }
    await prisma.tenantMembership.create({
      data: { userId, tenantId, roleId: role.id },
    });
  }

  const tokenFor = (userId: string, tenantId: string) =>
    jwt.sign({
      sub: userId,
      email: `${userId}@dz.test`,
      tenantId,
      tenantSlug: `dz-${tenantId}`,
      isSuperAdmin: false,
    });

  const ORIGIN_GRANTS = [
    'Customer:read',
    'Customer:update',
    'Customer:move',
    'Sale:read',
    'Sale:update',
  ];
  const TARGET_GRANTS = ['Customer:read', 'Customer:move'];

  async function customer(
    tenantId: string,
    data: Partial<{
      firstName: string;
      phone: string;
      email: string | null;
      archivedAt: Date;
      storeCreditBalanceCents: number;
      creditLimitCents: number;
      creditDays: number;
    }> = {},
  ) {
    return prisma.customer.create({
      data: {
        tenantId,
        firstName: data.firstName ?? 'Juan',
        lastName: 'Pérez',
        phoneCountryCode: '52',
        phone:
          data.phone ??
          `55${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
        email: data.email === undefined ? null : data.email,
        archivedAt: data.archivedAt ?? null,
        storeCreditBalanceCents: data.storeCreditBalanceCents ?? 0,
        creditLimitCents: data.creditLimitCents ?? null,
        creditDays: data.creditDays ?? null,
      },
    });
  }

  async function linkCustomers(
    members: Array<{ tenantId: string; id: string }>,
  ) {
    const g = await prisma.customerLinkGroup.create({ data: {} });
    for (const m of members)
      await prisma.customerLinkMember.create({
        data: {
          groupId: g.id,
          tenantId: m.tenantId,
          customerId: m.id,
          origin: 'LINK',
        },
      });
    return g.id;
  }

  async function linkedProduct(a: string, b: string, name: string) {
    const pa = await prisma.product.create({
      data: { tenantId: a, name, sku: `SKU-${randomUUID().slice(0, 6)}` },
    });
    const pb = await prisma.product.create({
      data: { tenantId: b, name, sku: `SKU-${randomUUID().slice(0, 6)}` },
    });
    const g = await prisma.productLinkGroup.create({ data: {} });
    for (const m of [
      { tenantId: a, productId: pa.id },
      { tenantId: b, productId: pb.id },
    ])
      await prisma.productLinkMember.create({
        data: { groupId: g.id, origin: 'COPY', ...m },
      });
    return { origin: pa.id, target: pb.id };
  }

  async function quotation(
    tenantId: string,
    sellerUserId: string,
    customerId: string,
    lines: Array<{ productId: string; name: string; cents: number }>,
    status: 'DRAFT' | 'SENT' = 'SENT',
  ) {
    const total = lines.reduce((n, l) => n + l.cents, 0);
    const q = await prisma.quotation.create({
      data: {
        tenantId,
        sellerUserId,
        customerId,
        status,
        subtotalCents: total,
        totalCents: total,
        folio: `C-202612-${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`,
      },
    });
    for (const l of lines)
      await prisma.quotationItem.create({
        data: {
          tenantId,
          quotationId: q.id,
          productId: l.productId,
          productName: l.name,
          quantity: 2,
          unitPriceCents: l.cents / 2,
        },
      });
    return q;
  }

  /** Centro (origin) / Norte (target); a mover with move:Customer in both. */
  async function world2() {
    const a = await branch('Centro');
    const b = await branch('Norte');
    const mover = await world.member(a, 'Gerente', ORIGIN_GRANTS);
    await grant(mover.userId, b, TARGET_GRANTS);
    const juan = await customer(a, { email: 'juan@example.test' });
    return { a, b, mover, juan };
  }

  const eligibility = (
    token: string,
    customerId: string,
    targetTenantId?: string,
  ) =>
    request(server())
      .get(`/customers/${customerId}/move/eligibility`)
      .query(targetTenantId ? { targetTenantId } : {})
      .set(auth(token));

  const preview = (token: string, customerId: string, targetTenantId: string) =>
    request(server())
      .post(`/customers/${customerId}/move/preview`)
      .set(auth(token))
      .send({ targetTenantId });

  const move = (
    token: string,
    customerId: string,
    body: Body,
    key: string | null = randomUUID(),
  ) => {
    const req = request(server())
      .post(`/customers/${customerId}/move`)
      .set(auth(token));
    if (key !== null) req.set('Idempotency-Key', key);
    return req.send({ reason: 'Se dio de alta en Centro por error', ...body });
  };

  async function previewAndMove(
    w: { a: string; b: string; mover: { token: string } },
    customerId: string,
    extra: Body = {},
    key = randomUUID(),
  ) {
    const p = await preview(w.mover.token, customerId, w.b);
    expect(p.status).toBe(200);
    const res = await move(
      w.mover.token,
      customerId,
      { token: p.body.token, targetTenantId: w.b, ...extra },
      key,
    );
    return { preview: p.body as Body, res };
  }

  const codes = (blockers: Array<{ code: string }>) =>
    blockers.map((b) => b.code);

  // ── §4.1 eligibility ────────────────────────────────────────────────────
  describe('eligibility (§4.1)', () => {
    it('MOVE: a clean customer, the target listed', async () => {
      const w = await world2();
      const res = await eligibility(w.mover.token, w.juan.id);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({
        mode: 'MOVE',
        canMove: true,
        money: { openDebtCents: 0, storeCreditCents: 0 },
        blockers: [],
        targets: [
          {
            tenantId: w.b,
            name: expect.stringContaining('Norte'),
            mode: 'MOVE',
            canMoveHere: true,
            blockers: [],
            linkedCustomerId: null,
          },
        ],
      });
    });

    it('USE_LINKED when already linked to a customer of the target', async () => {
      const w = await world2();
      const there = await customer(w.b);
      await linkCustomers([
        { tenantId: w.a, id: w.juan.id },
        { tenantId: w.b, id: there.id },
      ]);
      const res = await eligibility(w.mover.token, w.juan.id, w.b);
      expect(res.body.mode).toBe('USE_LINKED');
      expect(res.body.targets[0]).toEqual(
        expect.objectContaining({
          mode: 'USE_LINKED',
          canMoveHere: true,
          linkedCustomerId: there.id,
        }),
      );
    });

    it('COPY_AND_LINK with debt: CUSTOMER_HAS_OPEN_DEBT {cents}', async () => {
      const w = await world2();
      await prisma.sale.create({
        data: {
          tenantId: w.a,
          userId: w.mover.userId,
          customerId: w.juan.id,
          status: 'CONFIRMED',
          totalCents: 5000,
          debtCents: 3900,
        },
      });
      const res = await eligibility(w.mover.token, w.juan.id, w.b);
      expect(res.body.mode).toBe('COPY_AND_LINK');
      expect(res.body.canMove).toBe(false);
      expect(res.body.money).toEqual({
        openDebtCents: 3900,
        storeCreditCents: 0,
      });
      expect(res.body.blockers).toEqual([
        expect.objectContaining({
          code: 'CUSTOMER_HAS_OPEN_DEBT',
          ref: { cents: 3900 },
        }),
      ]);
    });

    it('COPY_AND_LINK with store credit: CUSTOMER_HAS_STORE_CREDIT {cents}', async () => {
      const w = await world2();
      const rich = await customer(w.a, { storeCreditBalanceCents: 1500 });
      const res = await eligibility(w.mover.token, rich.id, w.b);
      expect(res.body.mode).toBe('COPY_AND_LINK');
      expect(res.body.blockers).toEqual([
        expect.objectContaining({
          code: 'CUSTOMER_HAS_STORE_CREDIT',
          ref: { cents: 1500 },
        }),
      ]);
    });

    it('NO_PERMISSION without move:Customer in the origin', async () => {
      const w = await world2();
      const clerk = await world.member(w.a, 'Cajero', ['Customer:read']);
      const res = await eligibility(clerk.token, w.juan.id);
      expect(codes(res.body.blockers)).toEqual(['NO_PERMISSION']);
      expect(res.body.canMove).toBe(false);
      expect(res.body.targets).toEqual([]);
    });

    it('ARCHIVED for a customer archived by hand', async () => {
      const w = await world2();
      const old = await customer(w.a, { archivedAt: new Date() });
      const res = await eligibility(w.mover.token, old.id);
      expect(codes(res.body.blockers)).toEqual(['ARCHIVED']);
    });

    it('target blockers: NOT_A_MEMBER (no name), NO_PERMISSION, TARGET_INACTIVE, SAME_BRANCH', async () => {
      const w = await world2();
      const foreign = await branch('Ajena');
      const noMove = await branch('Sur');
      await grant(w.mover.userId, noMove, ['Customer:read']);
      const off = await branch('Cerrada');
      await grant(w.mover.userId, off, TARGET_GRANTS);
      await prisma.tenant.update({
        where: { id: off },
        data: { isActive: false },
      });
      const verdict = async (t: string) =>
        (await eligibility(w.mover.token, w.juan.id, t)).body.targets[0];
      expect(await verdict(foreign)).toEqual(
        expect.objectContaining({
          name: null,
          canMoveHere: false,
          blockers: [expect.objectContaining({ code: 'NOT_A_MEMBER' })],
        }),
      );
      expect(codes((await verdict(noMove)).blockers)).toEqual([
        'NO_PERMISSION',
      ]);
      expect(codes((await verdict(off)).blockers)).toEqual(['TARGET_INACTIVE']);
      expect(codes((await verdict(w.a)).blockers)).toEqual(['SAME_BRANCH']);
      // Without targetTenantId only the branches with move:Customer.
      const list = (await eligibility(w.mover.token, w.juan.id)).body.targets;
      expect(list.map((t: Body) => t.tenantId)).toEqual([w.b]);
    });

    it('404 for a customer of another branch', async () => {
      const w = await world2();
      const other = await customer(w.b);
      const res = await eligibility(w.mover.token, other.id);
      expect(res.status).toBe(404);
    });
  });

  // ── §4.2 preview ────────────────────────────────────────────────────────
  describe('preview (§4.2)', () => {
    it('copies, targetMatches, quotations (movable / PRODUCT_NOT_IN_TARGET), staysInOrigin, OPEN_DRAFTS_STAY', async () => {
      const w = await world2();
      await prisma.customerAddress.create({
        data: { tenantId: w.a, customerId: w.juan.id, street: 'Reforma 10' },
      });
      await prisma.customerPet.create({
        data: {
          tenantId: w.a,
          customerId: w.juan.id,
          name: 'Firulais',
          nameKey: 'firulais',
          species: 'DOG',
          createdVia: 'POS',
        },
      });
      const twin = await customer(w.b, {
        firstName: 'Juanito',
        phone: w.juan.phone as string,
      });
      const croq = await linkedProduct(w.a, w.b, 'Croqueta 2 kg');
      const loose = await prisma.product.create({
        data: { tenantId: w.a, name: 'Croqueta X 20 kg' },
      });
      const ok = await quotation(w.a, w.mover.userId, w.juan.id, [
        { productId: croq.origin, name: 'Croqueta 2 kg', cents: 340000 },
      ]);
      const stays = await quotation(
        w.a,
        w.mover.userId,
        w.juan.id,
        [{ productId: loose.id, name: 'Croqueta X 20 kg', cents: 90000 }],
        'DRAFT',
      );
      await prisma.sale.create({
        data: {
          tenantId: w.a,
          userId: w.mover.userId,
          customerId: w.juan.id,
          status: 'DRAFT',
        },
      });

      const res = await preview(w.mover.token, w.juan.id, w.b);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        token: expect.any(String),
        expiresAt: expect.any(String),
        mode: 'MOVE',
        linkedCustomerId: null,
        copies: {
          data: true,
          fiscal: true,
          commercial: true,
          notes: true,
          addresses: 1,
          pets: 1,
        },
        targetMatches: [
          { customerId: twin.id, name: 'Juanito Pérez', matchedBy: ['PHONE'] },
        ],
        quotations: [
          {
            id: ok.id,
            folio: ok.folio,
            status: 'SENT',
            totalCents: 340000,
            movable: true,
          },
          {
            id: stays.id,
            folio: stays.folio,
            status: 'DRAFT',
            totalCents: 90000,
            movable: false,
            reason: {
              code: 'PRODUCT_NOT_IN_TARGET',
              message: expect.stringContaining('«Croqueta X 20 kg»'),
            },
          },
        ],
        staysInOrigin: {
          sales: 0,
          drafts: 1,
          openOrders: 0,
          backorders: 0,
          chatbotRequests: 0,
        },
        warnings: [
          expect.objectContaining({
            code: 'OPEN_DRAFTS_STAY',
            message: expect.stringMatching(
              /^1 borrador de Juan Pérez se queda en Centro /,
            ),
          }),
        ],
      });
    });

    it('a target match without read:Customer there shows no customerId', async () => {
      const w = await world2();
      const blind = await world.member(w.a, 'Gerente 2', ORIGIN_GRANTS);
      await grant(blind.userId, w.b, ['Customer:move']);
      await customer(w.b, { phone: w.juan.phone as string });
      const res = await preview(blind.token, w.juan.id, w.b);
      expect(res.body.targetMatches).toEqual([
        expect.objectContaining({ customerId: null, matchedBy: ['PHONE'] }),
      ]);
    });

    it('a quotation whose linked target product is archived is not movable', async () => {
      const w = await world2();
      const croq = await linkedProduct(w.a, w.b, 'Croqueta 2 kg');
      await prisma.product.update({
        where: { id: croq.target },
        data: { archivedAt: new Date() },
      });
      await quotation(w.a, w.mover.userId, w.juan.id, [
        { productId: croq.origin, name: 'Croqueta 2 kg', cents: 1000 },
      ]);
      const res = await preview(w.mover.token, w.juan.id, w.b);
      expect(res.body.quotations[0]).toEqual(
        expect.objectContaining({
          movable: false,
          reason: expect.objectContaining({ code: 'PRODUCT_NOT_IN_TARGET' }),
        }),
      );
    });

    it('422 MOVE_BLOCKED with the blockers', async () => {
      const w = await world2();
      const rich = await customer(w.a, { storeCreditBalanceCents: 100 });
      const res = await preview(w.mover.token, rich.id, w.b);
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('MOVE_BLOCKED');
      expect(codes(res.body.blockers)).toEqual(['CUSTOMER_HAS_STORE_CREDIT']);
    });
  });

  // ── §4.3 move ───────────────────────────────────────────────────────────
  describe('move (§4.3)', () => {
    it('MOVE / CREATE_NEW: copy with addresses, pets and credit, linked; quotation moved with a new folio, the original cancelled; the other kept; origin archived with movedTo; trail + MOVED event', async () => {
      const w = await world2();
      await prisma.customer.update({
        where: { id: w.juan.id },
        data: { creditLimitCents: 500000, creditDays: 30 },
      });
      await prisma.customerAddress.create({
        data: { tenantId: w.a, customerId: w.juan.id, street: 'Reforma 10' },
      });
      await prisma.customerPet.create({
        data: {
          tenantId: w.a,
          customerId: w.juan.id,
          name: 'Firulais',
          nameKey: 'firulais',
          species: 'DOG',
          createdVia: 'POS',
        },
      });
      const croq = await linkedProduct(w.a, w.b, 'Croqueta 2 kg');
      const loose = await prisma.product.create({
        data: { tenantId: w.a, name: 'Suelto' },
      });
      const movable = await quotation(w.a, w.mover.userId, w.juan.id, [
        { productId: croq.origin, name: 'Croqueta 2 kg', cents: 340000 },
      ]);
      const kept = await quotation(
        w.a,
        w.mover.userId,
        w.juan.id,
        [{ productId: loose.id, name: 'Suelto', cents: 1000 }],
        'DRAFT',
      );

      const { res } = await previewAndMove(w, w.juan.id);
      expect(res.status).toBe(201);
      const body = res.body as Body;
      expect(body).toEqual({
        moveId: expect.any(String),
        fromCustomerId: w.juan.id,
        toCustomerId: expect.any(String),
        toTenantId: w.b,
        quotationsMoved: [
          {
            fromId: movable.id,
            toId: expect.any(String),
            toFolio: expect.stringMatching(/^C-\d{6}-000001$/),
          },
        ],
        quotationsKept: 1,
        movedAt: expect.any(String),
      });

      const copy = await prisma.customer.findUniqueOrThrow({
        where: { id: body.toCustomerId },
        include: { addresses: true, pets: true },
      });
      expect(copy).toEqual(
        expect.objectContaining({
          tenantId: w.b,
          firstName: 'Juan',
          email: 'juan@example.test',
          creditLimitCents: 500000,
          creditDays: 30,
          archivedAt: null,
        }),
      );
      expect(copy.addresses.map((x) => x.street)).toEqual(['Reforma 10']);
      expect(copy.pets.map((x) => x.name)).toEqual(['Firulais']);

      const group = await prisma.customerLinkMember.findUniqueOrThrow({
        where: {
          tenantId_customerId: { tenantId: w.a, customerId: w.juan.id },
        },
        include: { group: { include: { members: true } } },
      });
      expect(group.group.members.map((m) => m.customerId).sort()).toEqual(
        [w.juan.id, body.toCustomerId].sort(),
      );

      const origin = await prisma.customer.findUniqueOrThrow({
        where: { id: w.juan.id },
      });
      expect(origin).toEqual(
        expect.objectContaining({
          archivedAt: expect.any(Date),
          archivedBy: w.mover.userId,
          movedToTenantId: w.b,
          movedToCustomerId: body.toCustomerId,
          movedAt: expect.any(Date),
        }),
      );

      const moved = await prisma.quotation.findUniqueOrThrow({
        where: { id: body.quotationsMoved[0].toId },
        include: { items: true },
      });
      expect(moved).toEqual(
        expect.objectContaining({
          tenantId: w.b,
          customerId: body.toCustomerId,
          status: 'SENT',
          totalCents: 340000,
          folio: body.quotationsMoved[0].toFolio,
        }),
      );
      expect(moved.items).toEqual([
        expect.objectContaining({
          tenantId: w.b,
          productId: croq.target,
          productName: 'Croqueta 2 kg',
          quantity: 2,
          unitPriceCents: 170000,
        }),
      ]);
      const cancelled = await prisma.quotation.findUniqueOrThrow({
        where: { id: movable.id },
      });
      expect(cancelled).toEqual(
        expect.objectContaining({
          status: 'CANCELLED',
          cancelReason: 'OTHER',
          cancelNote: expect.stringMatching(
            new RegExp(`^Movida a Norte .* — ${moved.folio}$`),
          ),
        }),
      );
      expect(
        (await prisma.quotation.findUniqueOrThrow({ where: { id: kept.id } }))
          .status,
      ).toBe('DRAFT');

      const trail = await prisma.customerMove.findMany({
        where: { fromTenantId: w.a },
      });
      expect(trail).toEqual([
        expect.objectContaining({
          id: body.moveId,
          fromCustomerId: w.juan.id,
          toTenantId: w.b,
          toCustomerId: body.toCustomerId,
          mode: 'MOVE',
          reason: 'Se dio de alta en Centro por error',
          movedById: w.mover.userId,
        }),
      ]);
      const events = await prisma.customerLinkEvent.findMany({
        where: { sourceTenantId: w.a, op: 'MOVED' },
      });
      expect(events).toEqual([
        expect.objectContaining({
          status: 'MOVED',
          sourceCustomerId: w.juan.id,
          targetTenantId: w.b,
          targetCustomerId: body.toCustomerId,
          groupId: group.groupId,
        }),
      ]);
    });

    it('MOVE with matches: onDuplicate required (400); CREATE_NEW records DISTINCT', async () => {
      const w = await world2();
      const twin = await customer(w.b, { phone: w.juan.phone as string });
      const p = await preview(w.mover.token, w.juan.id, w.b);
      const missing = await move(w.mover.token, w.juan.id, {
        token: p.body.token,
        targetTenantId: w.b,
      });
      expect(missing.status).toBe(400);
      expect(missing.body.code).toBe('INVALID_ARGUMENT');

      const res = await move(w.mover.token, w.juan.id, {
        token: p.body.token,
        targetTenantId: w.b,
        onDuplicate: { action: 'CREATE_NEW' },
      });
      expect(res.status).toBe(201);
      expect(res.body.toCustomerId).not.toBe(twin.id);
      const decisions = await prisma.customerPairDecision.findMany({
        where: {
          OR: [{ customerAId: twin.id }, { customerBId: twin.id }],
        },
      });
      expect(decisions.map((d) => d.status)).toEqual(['DISTINCT']);
    });

    it('MOVE / LINK_EXISTING: links the match, creates nothing', async () => {
      const w = await world2();
      const twin = await customer(w.b, { phone: w.juan.phone as string });
      const before = await prisma.customer.count({ where: { tenantId: w.b } });
      const { res } = await previewAndMove(w, w.juan.id, {
        onDuplicate: { action: 'LINK_EXISTING', customerId: twin.id },
      });
      expect(res.body).toEqual(
        expect.objectContaining({ toCustomerId: twin.id }),
      );
      expect(res.status).toBe(201);
      expect(await prisma.customer.count({ where: { tenantId: w.b } })).toBe(
        before,
      );
      const there = await prisma.customerLinkMember.findUniqueOrThrow({
        where: { tenantId_customerId: { tenantId: w.b, customerId: twin.id } },
      });
      const here = await prisma.customerLinkMember.findUniqueOrThrow({
        where: {
          tenantId_customerId: { tenantId: w.a, customerId: w.juan.id },
        },
      });
      expect(there.groupId).toBe(here.groupId);
    });

    it('LINK_EXISTING of a customer that is not a match → 400', async () => {
      const w = await world2();
      await customer(w.b, { phone: w.juan.phone as string });
      const stranger = await customer(w.b);
      const { res } = await previewAndMove(w, w.juan.id, {
        onDuplicate: { action: 'LINK_EXISTING', customerId: stranger.id },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_ARGUMENT');
    });

    it('USE_LINKED: quotations go to the linked customer; nothing created; onDuplicate → 400', async () => {
      const w = await world2();
      const there = await customer(w.b);
      await linkCustomers([
        { tenantId: w.a, id: w.juan.id },
        { tenantId: w.b, id: there.id },
      ]);
      const croq = await linkedProduct(w.a, w.b, 'Croqueta 2 kg');
      await quotation(w.a, w.mover.userId, w.juan.id, [
        { productId: croq.origin, name: 'Croqueta 2 kg', cents: 1000 },
      ]);
      const p = await preview(w.mover.token, w.juan.id, w.b);
      expect(p.body).toEqual(
        expect.objectContaining({
          mode: 'USE_LINKED',
          linkedCustomerId: there.id,
          copies: {
            data: false,
            fiscal: false,
            commercial: false,
            notes: false,
            addresses: 0,
            pets: 0,
          },
          targetMatches: [],
        }),
      );
      const refused = await move(w.mover.token, w.juan.id, {
        token: p.body.token,
        targetTenantId: w.b,
        onDuplicate: { action: 'CREATE_NEW' },
      });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('INVALID_ARGUMENT');

      const before = await prisma.customer.count({ where: { tenantId: w.b } });
      const res = await move(w.mover.token, w.juan.id, {
        token: p.body.token,
        targetTenantId: w.b,
      });
      expect(res.status).toBe(201);
      expect(res.body.toCustomerId).toBe(there.id);
      expect(await prisma.customer.count({ where: { tenantId: w.b } })).toBe(
        before,
      );
      const moved = await prisma.quotation.findUniqueOrThrow({
        where: { id: res.body.quotationsMoved[0].toId },
      });
      expect(moved.customerId).toBe(there.id);
      expect(
        (
          await prisma.customerMove.findFirstOrThrow({
            where: { fromTenantId: w.a },
          })
        ).mode,
      ).toBe('USE_LINKED');
    });

    it('debt that appears between preview and move → 422 MOVE_BLOCKED (nothing written)', async () => {
      const w = await world2();
      const p = await preview(w.mover.token, w.juan.id, w.b);
      await prisma.sale.create({
        data: {
          tenantId: w.a,
          userId: w.mover.userId,
          customerId: w.juan.id,
          status: 'CONFIRMED',
          totalCents: 2000,
          debtCents: 2000,
        },
      });
      const res = await move(w.mover.token, w.juan.id, {
        token: p.body.token,
        targetTenantId: w.b,
      });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('MOVE_BLOCKED');
      expect(codes(res.body.blockers)).toEqual(['CUSTOMER_HAS_OPEN_DEBT']);
      expect(
        (await prisma.customer.findUniqueOrThrow({ where: { id: w.juan.id } }))
          .movedToTenantId,
      ).toBeNull();
    });

    it('store credit that appears between preview and move → 422 MOVE_BLOCKED', async () => {
      const w = await world2();
      const p = await preview(w.mover.token, w.juan.id, w.b);
      await prisma.customer.update({
        where: { id: w.juan.id },
        data: { storeCreditBalanceCents: 700 },
      });
      const res = await move(w.mover.token, w.juan.id, {
        token: p.body.token,
        targetTenantId: w.b,
      });
      expect(res.status).toBe(422);
      expect(codes(res.body.blockers)).toEqual(['CUSTOMER_HAS_STORE_CREDIT']);
    });

    it('a stale token → 409 CONFLICT with the changed sections', async () => {
      const w = await world2();
      const p = await preview(w.mover.token, w.juan.id, w.b);
      const croq = await linkedProduct(w.a, w.b, 'Nueva');
      await quotation(w.a, w.mover.userId, w.juan.id, [
        { productId: croq.origin, name: 'Nueva', cents: 1000 },
      ]);
      const res = await move(w.mover.token, w.juan.id, {
        token: p.body.token,
        targetTenantId: w.b,
      });
      expect(res.status).toBe(409);
      expect(res.body).toEqual(
        expect.objectContaining({ code: 'CONFLICT', changed: ['quotations'] }),
      );
    });

    it('invalid token → 400 MOVE_TOKEN_INVALID; bad reason → 400; no key → 400', async () => {
      const w = await world2();
      const bad = await move(w.mover.token, w.juan.id, {
        token: 'nope',
        targetTenantId: w.b,
      });
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe('MOVE_TOKEN_INVALID');
      const p = await preview(w.mover.token, w.juan.id, w.b);
      const reason = await move(w.mover.token, w.juan.id, {
        token: p.body.token,
        targetTenantId: w.b,
        reason: ' x ',
      });
      expect(reason.status).toBe(400);
      expect(reason.body.code).toBe('INVALID_ARGUMENT');
      const noKey = await move(
        w.mover.token,
        w.juan.id,
        { token: p.body.token, targetTenantId: w.b },
        null,
      );
      expect(noKey.status).toBe(400);
      expect(noKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    });

    it('idempotent replay: the same 201; the key with another body → 409 IDEMPOTENCY_KEY_REUSED', async () => {
      const w = await world2();
      const key = randomUUID();
      const { preview: p, res } = await previewAndMove(w, w.juan.id, {}, key);
      expect(res.status).toBe(201);
      const again = await move(
        w.mover.token,
        w.juan.id,
        { token: p.token, targetTenantId: w.b },
        key,
      );
      expect(again.status).toBe(201);
      expect(again.body).toEqual(res.body);
      expect(
        await prisma.customerMove.count({ where: { fromTenantId: w.a } }),
      ).toBe(1);
      const reused = await move(
        w.mover.token,
        w.juan.id,
        { token: p.token, targetTenantId: w.b, reason: 'Otro motivo' },
        key,
      );
      expect(reused.status).toBe(409);
      expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('ALREADY_MOVED after a move (with movedTo); a second move is blocked', async () => {
      const w = await world2();
      const { res } = await previewAndMove(w, w.juan.id);
      const again = await eligibility(w.mover.token, w.juan.id, w.b);
      expect(again.body.blockers).toEqual([
        expect.objectContaining({
          code: 'ALREADY_MOVED',
          ref: {
            movedTo: {
              tenantId: w.b,
              name: expect.stringContaining('Norte'),
              customerId: res.body.toCustomerId,
            },
          },
        }),
      ]);
      const p = await preview(w.mover.token, w.juan.id, w.b);
      expect(p.status).toBe(422);
    });

    it('rollback: a failure after the writes leaves customer, quotations and links unchanged', async () => {
      const w = await world2();
      const croq = await linkedProduct(w.a, w.b, 'Croqueta 2 kg');
      const q = await quotation(w.a, w.mover.userId, w.juan.id, [
        { productId: croq.origin, name: 'Croqueta 2 kg', cents: 1000 },
      ]);
      const before = await prisma.customer.count({ where: { tenantId: w.b } });
      jest
        .spyOn(
          CustomerMoveService.prototype as unknown as {
            record: () => Promise<void>;
          },
          'record',
        )
        .mockRejectedValueOnce(new Error('boom'));
      const { res } = await previewAndMove(w, w.juan.id);
      expect(res.status).toBe(500);
      const origin = await prisma.customer.findUniqueOrThrow({
        where: { id: w.juan.id },
      });
      expect(origin.archivedAt).toBeNull();
      expect(origin.movedToTenantId).toBeNull();
      expect(
        (await prisma.quotation.findUniqueOrThrow({ where: { id: q.id } }))
          .status,
      ).toBe('SENT');
      expect(await prisma.quotation.count({ where: { tenantId: w.b } })).toBe(
        0,
      );
      expect(await prisma.customer.count({ where: { tenantId: w.b } })).toBe(
        before,
      );
      expect(
        await prisma.customerLinkMember.count({
          where: { tenantId: { in: [w.a, w.b] } },
        }),
      ).toBe(0);
      expect(
        await prisma.customerMove.count({ where: { fromTenantId: w.a } }),
      ).toBe(0);
      // T8 — the CUSTOMER_MOVED notices ride the same transaction.
      expect(
        await prisma.outboxEvent.count({
          where: {
            tenantId: { in: [w.a, w.b] },
            eventType: 'chatbot_request.notify',
          },
        }),
      ).toBe(0);
    });

    it('permissions: no move:Customer in the origin → 403 at the guard; lost in the target after the preview → 409 CONFLICT blockers', async () => {
      const w = await world2();
      const reader = await world.member(w.a, 'Lector', ['Customer:read']);
      const denied = await move(reader.token, w.juan.id, {
        token: 'x',
        targetTenantId: w.b,
      });
      expect(denied.status).toBe(403);

      const p = await preview(w.mover.token, w.juan.id, w.b);
      await prisma.tenantMembership.deleteMany({
        where: { userId: w.mover.userId, tenantId: w.b },
      });
      await grant(w.mover.userId, w.b, ['Customer:read']);
      const res = await move(w.mover.token, w.juan.id, {
        token: p.body.token,
        targetTenantId: w.b,
      });
      expect(res.status).toBe(409);
      expect(res.body).toEqual(
        expect.objectContaining({
          code: 'CONFLICT',
          changed: expect.arrayContaining(['blockers']),
        }),
      );
    });
  });

  // ── §4.3 lock order and changes under the move's transaction ────────────
  describe('concurrency (§4.3)', () => {
    const linkKey = (tenantId: string, customerId: string) =>
      `customer-link-source:${tenantId}:${customerId}`;

    /**
     * Another transaction (a doc 76 link / unlink, a shared-credit charge)
     * that holds the advisory key(s) first, runs `work` and then waits for
     * `release()` before committing.
     */
    function holdLinkKeys(
      keys: string[],
      work: (
        tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
      ) => Promise<void> = async () => undefined,
    ) {
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      let ready!: (pid: number) => void;
      const held = new Promise<number>((r) => (ready = r));
      const done = prisma.$transaction(
        async (tx) => {
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
            SELECT pg_backend_pid()::int AS pid`;
          for (const key of [...keys].sort())
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`;
          await work(tx);
          ready(pid);
          await released;
        },
        { maxWait: 10_000, timeout: 30_000 },
      );
      return { held, release, done };
    }

    /**
     * Whether some session waits for an advisory lock held by the holder's
     * backend `pid` (bounded poll). Scoped to that pid so an unrelated
     * waiter elsewhere on the shared test database never counts.
     */
    async function advisoryWaiter(pid: number, ms = 5_000): Promise<boolean> {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_locks l
           WHERE l.locktype = 'advisory' AND NOT l.granted
             AND ${pid}::int = ANY(pg_blocking_pids(l.pid))`;
        if (row.n > 0) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return false;
    }

    /** Whether the customer row can be locked FOR UPDATE right now. */
    async function rowFree(customerId: string): Promise<boolean> {
      try {
        await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "customers" WHERE "id" = ${customerId} FOR UPDATE NOWAIT`;
        });
        return true;
      } catch {
        return false;
      }
    }

    it('CREATE_NEW waits for the source link key BEFORE locking the customer row (same order as copies / shared credit)', async () => {
      const w = await world2();
      const p = await preview(w.mover.token, w.juan.id, w.b);
      const holder = holdLinkKeys([linkKey(w.a, w.juan.id)]);
      const pid = await holder.held;
      const moving = move(w.mover.token, w.juan.id, {
        token: p.body.token,
        targetTenantId: w.b,
      }).then((r) => r);
      const waited = await advisoryWaiter(pid);
      // While the move waits for the key, the customer row is not locked.
      const free = await rowFree(w.juan.id);
      holder.release();
      await holder.done;
      expect({ waited, free }).toEqual({ waited: true, free: true });
      expect((await moving).status).toBe(201);
    });

    it('LINK_EXISTING waits for both link keys BEFORE locking the customer row', async () => {
      const w = await world2();
      const twin = await customer(w.b, { phone: w.juan.phone as string });
      const p = await preview(w.mover.token, w.juan.id, w.b);
      const holder = holdLinkKeys([linkKey(w.b, twin.id)]);
      const pid = await holder.held;
      const moving = move(w.mover.token, w.juan.id, {
        token: p.body.token,
        targetTenantId: w.b,
        onDuplicate: { action: 'LINK_EXISTING', customerId: twin.id },
      }).then((r) => r);
      const waited = await advisoryWaiter(pid);
      const free = await rowFree(w.juan.id);
      holder.release();
      await holder.done;
      expect({ waited, free }).toEqual({ waited: true, free: true });
      const res = await moving;
      expect(res.status).toBe(201);
      expect(res.body.toCustomerId).toBe(twin.id);
    });

    it('USE_LINKED: the linked customer unlinked while the move waits for its key → 409 CONFLICT blockers, nothing written', async () => {
      const w = await world2();
      const there = await customer(w.b);
      await linkCustomers([
        { tenantId: w.a, id: w.juan.id },
        { tenantId: w.b, id: there.id },
      ]);
      const p = await preview(w.mover.token, w.juan.id, w.b);
      expect(p.body.mode).toBe('USE_LINKED');
      // A doc 76 unlink of the linked customer: its key, then the member row.
      const holder = holdLinkKeys([linkKey(w.b, there.id)], async (tx) => {
        await tx.customerLinkMember.deleteMany({
          where: { tenantId: w.b, customerId: there.id },
        });
      });
      const pid = await holder.held;
      const moving = move(w.mover.token, w.juan.id, {
        token: p.body.token,
        targetTenantId: w.b,
      }).then((r) => r);
      const waited = await advisoryWaiter(pid);
      const free = await rowFree(w.juan.id);
      holder.release();
      await holder.done;
      expect({ waited, free }).toEqual({ waited: true, free: true });
      const res = await moving;
      expect(res.status).toBe(409);
      expect(res.body).toEqual(
        expect.objectContaining({
          code: 'CONFLICT',
          changed: expect.arrayContaining(['blockers']),
        }),
      );
      const origin = await prisma.customer.findUniqueOrThrow({
        where: { id: w.juan.id },
      });
      expect(origin.movedToTenantId).toBeNull();
      expect(
        await prisma.customerMove.count({ where: { fromTenantId: w.a } }),
      ).toBe(0);
    });

    /** Preview, then `change` runs (committed) right before the write. */
    async function moveWithChangeBeforeWrite(
      w: Awaited<ReturnType<typeof world2>>,
      change: () => Promise<unknown>,
    ) {
      const p = await preview(w.mover.token, w.juan.id, w.b);
      expect(p.body.quotations[0].movable).toBe(true);
      const original = CustomerMoveReader.prototype.lineTargets;
      let calls = 0;
      const spy = jest
        .spyOn(CustomerMoveReader.prototype, 'lineTargets')
        .mockImplementation(async function (
          this: CustomerMoveReader,
          ...args: Parameters<CustomerMoveReader['lineTargets']>
        ) {
          calls += 1;
          // 1 = the assessment under the locks; 2 = the quotation write.
          if (calls === 2) await change();
          return original.apply(this, args);
        });
      try {
        return await move(w.mover.token, w.juan.id, {
          token: p.body.token,
          targetTenantId: w.b,
        });
      } finally {
        // The prototype is shared by every later test: restore it here,
        // not only in afterEach.
        spy.mockRestore();
      }
    }

    it.each([
      ['unlinked', 'unlink'],
      ['archived', 'archive'],
    ] as const)(
      'a target product %s between the assessment and the write → 409 CONFLICT quotations, nothing written',
      async (_label, kind) => {
        const w = await world2();
        const croq = await linkedProduct(w.a, w.b, 'Croqueta 2 kg');
        const q = await quotation(w.a, w.mover.userId, w.juan.id, [
          { productId: croq.origin, name: 'Croqueta 2 kg', cents: 1000 },
        ]);
        const res = await moveWithChangeBeforeWrite(w, () =>
          kind === 'unlink'
            ? prisma.productLinkMember.deleteMany({
                where: { tenantId: w.b, productId: croq.target },
              })
            : prisma.product.update({
                where: { id: croq.target },
                data: { archivedAt: new Date() },
              }),
        );
        expect(res.status).toBe(409);
        expect(res.body).toEqual(
          expect.objectContaining({
            code: 'CONFLICT',
            changed: ['quotations'],
          }),
        );
        expect(
          (await prisma.quotation.findUniqueOrThrow({ where: { id: q.id } }))
            .status,
        ).toBe('SENT');
        expect(await prisma.quotation.count({ where: { tenantId: w.b } })).toBe(
          0,
        );
        expect(
          (
            await prisma.customer.findUniqueOrThrow({
              where: { id: w.juan.id },
            })
          ).movedToTenantId,
        ).toBeNull();
      },
    );
  });

  // ── §4.3 quotation line mapping ─────────────────────────────────────────
  describe('moved quotation lines (§4.3)', () => {
    it('a variant line goes to the linked variant of the target product', async () => {
      const w = await world2();
      const pa = await prisma.product.create({
        data: { tenantId: w.a, name: 'Collar', hasVariants: true },
      });
      const pb = await prisma.product.create({
        data: { tenantId: w.b, name: 'Collar', hasVariants: true },
      });
      const va = await prisma.variant.create({
        data: { tenantId: w.a, productId: pa.id, name: 'M' },
      });
      const vb = await prisma.variant.create({
        data: { tenantId: w.b, productId: pb.id, name: 'M' },
      });
      const g = await prisma.productLinkGroup.create({ data: {} });
      for (const m of [
        { tenantId: w.a, productId: pa.id },
        { tenantId: w.b, productId: pb.id },
      ])
        await prisma.productLinkMember.create({
          data: { groupId: g.id, origin: 'COPY', ...m },
        });
      const key = randomUUID();
      for (const v of [
        { tenantId: w.a, variantId: va.id },
        { tenantId: w.b, variantId: vb.id },
      ])
        await prisma.productVariantLink.create({
          data: { groupId: g.id, variantLinkKey: key, ...v },
        });
      const q = await quotation(w.a, w.mover.userId, w.juan.id, [
        { productId: pa.id, name: 'Collar', cents: 2000 },
      ]);
      await prisma.quotationItem.updateMany({
        where: { quotationId: q.id },
        data: { variantId: va.id, variantName: 'M' },
      });
      const { preview: p, res } = await previewAndMove(w, w.juan.id);
      expect(p.quotations[0].movable).toBe(true);
      expect(res.status).toBe(201);
      const items = await prisma.quotationItem.findMany({
        where: { quotationId: res.body.quotationsMoved[0].toId },
      });
      expect(items).toEqual([
        expect.objectContaining({
          tenantId: w.b,
          productId: pb.id,
          variantId: vb.id,
          variantName: 'M',
        }),
      ]);
    });

    it('a variant line whose variant is not linked in the target is not movable', async () => {
      const w = await world2();
      const croq = await linkedProduct(w.a, w.b, 'Collar');
      const va = await prisma.variant.create({
        data: { tenantId: w.a, productId: croq.origin, name: 'M' },
      });
      const q = await quotation(w.a, w.mover.userId, w.juan.id, [
        { productId: croq.origin, name: 'Collar', cents: 2000 },
      ]);
      await prisma.quotationItem.updateMany({
        where: { quotationId: q.id },
        data: { variantId: va.id },
      });
      const res = await preview(w.mover.token, w.juan.id, w.b);
      expect(res.body.quotations[0]).toEqual(
        expect.objectContaining({
          movable: false,
          reason: expect.objectContaining({ code: 'PRODUCT_NOT_IN_TARGET' }),
        }),
      );
    });

    it('the per-product price list maps by its global list; none there (or an unknown origin list) → null', async () => {
      const w = await world2();
      const croq = await linkedProduct(w.a, w.b, 'Croqueta 2 kg');
      const otra = await linkedProduct(w.a, w.b, 'Arena 5 kg');
      const globals = await Promise.all(
        ['Mayoreo', 'Distribuidor'].map((name) =>
          prisma.globalPriceList.create({
            data: { name: `${name} ${randomUUID()}` },
          }),
        ),
      );
      const [mayoreo, distribuidor] = globals;
      try {
        const originList = await prisma.priceList.create({
          data: {
            tenantId: w.a,
            productId: croq.origin,
            globalPriceListId: mayoreo.id,
            priceCents: 400,
          },
        });
        const targetList = await prisma.priceList.create({
          data: {
            tenantId: w.b,
            productId: croq.target,
            globalPriceListId: mayoreo.id,
            priceCents: 450,
          },
        });
        // Another list of the target product: never picked for Mayoreo.
        await prisma.priceList.create({
          data: {
            tenantId: w.b,
            productId: croq.target,
            globalPriceListId: distribuidor.id,
            priceCents: 300,
          },
        });
        // The second product has a list only in the target.
        await prisma.priceList.create({
          data: {
            tenantId: w.b,
            productId: otra.target,
            globalPriceListId: distribuidor.id,
            priceCents: 300,
          },
        });
        const q = await quotation(w.a, w.mover.userId, w.juan.id, [
          { productId: croq.origin, name: 'Croqueta 2 kg', cents: 800 },
          { productId: otra.origin, name: 'Arena 5 kg', cents: 600 },
        ]);
        const lines = await prisma.quotationItem.findMany({
          where: { quotationId: q.id },
          orderBy: { productName: 'asc' },
        });
        const arena = lines.find((l) => l.productId === otra.origin)!;
        const croqLine = lines.find((l) => l.productId === croq.origin)!;
        await prisma.quotationItem.update({
          where: { id: croqLine.id },
          data: { appliedPriceListId: originList.id },
        });
        // An origin list id that no longer exists (no global list known).
        await prisma.quotationItem.update({
          where: { id: arena.id },
          data: { appliedPriceListId: randomUUID() },
        });
        const { res } = await previewAndMove(w, w.juan.id);
        expect(res.status).toBe(201);
        const moved = await prisma.quotationItem.findMany({
          where: { quotationId: res.body.quotationsMoved[0].toId },
        });
        const byProduct = new Map(moved.map((i) => [i.productId, i]));
        expect(byProduct.get(croq.target)?.appliedPriceListId).toBe(
          targetList.id,
        );
        expect(byProduct.get(otra.target)?.appliedPriceListId).toBeNull();
      } finally {
        await prisma.priceList.deleteMany({
          where: { globalPriceListId: { in: globals.map((g) => g.id) } },
        });
        await prisma.globalPriceList.deleteMany({
          where: { id: { in: globals.map((g) => g.id) } },
        });
      }
    });
  });

  // ── T8 (FE 2026-12-15) — a DRAFT moves like a SENT ────────────────────
  describe('DRAFT and SENT quotations with every product linked (T8)', () => {
    /** A variant product linked with its variant «M» in both branches. */
    async function linkedVariant(a: string, b: string, name: string) {
      const pa = await prisma.product.create({
        data: { tenantId: a, name, hasVariants: true },
      });
      const pb = await prisma.product.create({
        data: { tenantId: b, name, hasVariants: true },
      });
      const va = await prisma.variant.create({
        data: { tenantId: a, productId: pa.id, name: 'M' },
      });
      const vb = await prisma.variant.create({
        data: { tenantId: b, productId: pb.id, name: 'M' },
      });
      const g = await prisma.productLinkGroup.create({ data: {} });
      for (const m of [
        { tenantId: a, productId: pa.id },
        { tenantId: b, productId: pb.id },
      ])
        await prisma.productLinkMember.create({
          data: { groupId: g.id, origin: 'COPY', ...m },
        });
      const key = randomUUID();
      for (const v of [
        { tenantId: a, variantId: va.id },
        { tenantId: b, variantId: vb.id },
      ])
        await prisma.productVariantLink.create({
          data: { groupId: g.id, variantLinkKey: key, ...v },
        });
      return { origin: pa.id, target: pb.id, va: va.id, vb: vb.id };
    }

    /**
     * One quotation of each status with the same lines: a plain line with a
     * per-product price list, a variant line with a line promotion, an
     * order promotion; the DRAFT already past its validity date.
     */
    async function richQuotation(
      w: { a: string; mover: { userId: string } },
      customerId: string,
      status: 'DRAFT' | 'SENT',
      refs: {
        croq: { origin: string };
        collar: { origin: string; va: string };
        listId: string;
        promotionId: string;
      },
    ) {
      const q = await quotation(
        w.a,
        w.mover.userId,
        customerId,
        [
          { productId: refs.croq.origin, name: 'Croqueta 2 kg', cents: 800 },
          { productId: refs.collar.origin, name: 'Collar', cents: 2000 },
        ],
        status,
      );
      await prisma.quotation.update({
        where: { id: q.id },
        data: {
          expiresAt:
            status === 'DRAFT'
              ? new Date(Date.now() - 86_400_000)
              : new Date(Date.now() + 86_400_000),
          ...(status === 'SENT' ? { sentAt: new Date() } : {}),
        },
      });
      const lines = await prisma.quotationItem.findMany({
        where: { quotationId: q.id },
      });
      for (const l of lines)
        await prisma.quotationItem.update({
          where: { id: l.id },
          data:
            l.productId === refs.croq.origin
              ? { appliedPriceListId: refs.listId }
              : {
                  variantId: refs.collar.va,
                  variantName: 'M',
                  promotionId: refs.promotionId,
                },
        });
      await prisma.quotationPromotionApplied.create({
        data: {
          tenantId: w.a,
          quotationId: q.id,
          promotionId: refs.promotionId,
          discountAmountCents: 100,
          discountTitle: '10% en collares',
        },
      });
      return q;
    }

    it('both a DRAFT (even expired) and a SENT move with a new folio; an empty DRAFT moves too', async () => {
      const w = await world2();
      const croq = await linkedProduct(w.a, w.b, 'Croqueta 2 kg');
      const collar = await linkedVariant(w.a, w.b, 'Collar');
      const global = await prisma.globalPriceList.create({
        data: { name: `Mayoreo ${randomUUID()}` },
      });
      try {
        const originList = await prisma.priceList.create({
          data: {
            tenantId: w.a,
            productId: croq.origin,
            globalPriceListId: global.id,
            priceCents: 400,
          },
        });
        const targetList = await prisma.priceList.create({
          data: {
            tenantId: w.b,
            productId: croq.target,
            globalPriceListId: global.id,
            priceCents: 450,
          },
        });
        const promo = await prisma.promotion.create({
          data: {
            tenantId: w.a,
            title: '10% en collares',
            type: 'PRODUCT_DISCOUNT',
            method: 'AUTOMATIC',
          },
        });
        const refs = {
          croq,
          collar,
          listId: originList.id,
          promotionId: promo.id,
        };
        const sent = await richQuotation(w, w.juan.id, 'SENT', refs);
        const draft = await richQuotation(w, w.juan.id, 'DRAFT', refs);
        const empty = await quotation(
          w.a,
          w.mover.userId,
          w.juan.id,
          [],
          'DRAFT',
        );

        const { preview: p, res } = await previewAndMove(w, w.juan.id);
        expect(p.quotations).toEqual([
          expect.objectContaining({
            id: sent.id,
            status: 'SENT',
            movable: true,
          }),
          expect.objectContaining({
            id: draft.id,
            status: 'DRAFT',
            movable: true,
          }),
          expect.objectContaining({
            id: empty.id,
            status: 'DRAFT',
            movable: true,
          }),
        ]);
        expect(p.quotations.some((q: Body) => 'reason' in q)).toBe(false);
        expect(res.status).toBe(201);
        expect(res.body.quotationsKept).toBe(0);
        expect(res.body.quotationsMoved.map((m: Body) => m.fromId)).toEqual([
          sent.id,
          draft.id,
          empty.id,
        ]);

        const toIds = res.body.quotationsMoved.map((m: Body) => m.toId);
        const moved = await prisma.quotation.findMany({
          where: { id: { in: toIds } },
          include: { items: true, appliedOrderPromotion: true },
        });
        const byId = new Map(moved.map((q) => [q.id, q]));
        const [toSent, toDraft, toEmpty] = toIds.map((id: string) =>
          byId.get(id),
        );
        expect(toSent).toEqual(
          expect.objectContaining({ tenantId: w.b, status: 'SENT' }),
        );
        expect(toDraft).toEqual(
          expect.objectContaining({
            tenantId: w.b,
            status: 'DRAFT',
            customerId: res.body.toCustomerId,
          }),
        );
        expect(toEmpty?.items).toEqual([]);
        for (const q of [toSent!, toDraft!]) {
          expect(q.folio).not.toBe(sent.folio);
          expect(q.items).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                productId: croq.target,
                variantId: null,
                appliedPriceListId: targetList.id,
              }),
              expect.objectContaining({
                productId: collar.target,
                variantId: collar.vb,
                promotionId: null,
              }),
            ]),
          );
          expect(q.appliedOrderPromotion).toEqual(
            expect.objectContaining({
              promotionId: null,
              discountAmountCents: 100,
            }),
          );
        }
        const originals = await prisma.quotation.findMany({
          where: { id: { in: [sent.id, draft.id, empty.id] } },
        });
        expect(originals.map((q) => q.status)).toEqual([
          'CANCELLED',
          'CANCELLED',
          'CANCELLED',
        ]);
      } finally {
        await prisma.priceList.deleteMany({
          where: { globalPriceListId: global.id },
        });
        await prisma.globalPriceList.delete({ where: { id: global.id } });
      }
    });

    it('a pack (presentation) line keeps a DRAFT in the origin; the SENT without it moves', async () => {
      const w = await world2();
      const croq = await linkedProduct(w.a, w.b, 'Croqueta 2 kg');
      const sent = await quotation(w.a, w.mover.userId, w.juan.id, [
        { productId: croq.origin, name: 'Croqueta 2 kg', cents: 800 },
      ]);
      const draft = await quotation(
        w.a,
        w.mover.userId,
        w.juan.id,
        [{ productId: croq.origin, name: 'Croqueta 2 kg', cents: 800 }],
        'DRAFT',
      );
      const pack = await prisma.bulkPresentation.create({
        data: {
          tenantId: w.a,
          productId: croq.origin,
          name: 'Bulto 6',
          baseQuantity: 6,
        },
      });
      await prisma.quotationItem.updateMany({
        where: { quotationId: draft.id },
        data: {
          presentationId: pack.id,
          presentationName: 'Bulto 6',
          presentationBaseQuantity: 6,
          quantityUnit: 'kg',
        },
      });
      const { preview: p, res } = await previewAndMove(w, w.juan.id);
      expect(p.quotations).toEqual([
        expect.objectContaining({ id: sent.id, movable: true }),
        expect.objectContaining({
          id: draft.id,
          movable: false,
          reason: {
            code: 'PRODUCT_NOT_IN_TARGET',
            message: expect.stringContaining('«Croqueta 2 kg»'),
          },
        }),
      ]);
      expect(res.status).toBe(201);
      expect(res.body.quotationsKept).toBe(1);
    });
  });

  // ── §4.4 reads and refusals after a move ────────────────────────────────
  describe('after a move (§4.4)', () => {
    async function movedWorld() {
      const w = await world2();
      const { res } = await previewAndMove(w, w.juan.id);
      expect(res.status).toBe(201);
      return { ...w, toCustomerId: res.body.toCustomerId as string };
    }

    it('GET /customers/:id: movedTo in the origin, movedFrom in the target', async () => {
      const w = await movedWorld();
      const origin = await request(server())
        .get(`/customers/${w.juan.id}`)
        .set(auth(w.mover.token));
      expect(origin.status).toBe(200);
      expect(origin.body.movedTo).toEqual({
        tenantId: w.b,
        tenantName: expect.stringContaining('Norte'),
        customerId: w.toCustomerId,
        movedAt: expect.any(String),
        reason: 'Se dio de alta en Centro por error',
        movedBy: { id: w.mover.userId, name: 'Gerente' },
      });
      expect(origin.body.movedFrom).toBeNull();
      const target = await request(server())
        .get(`/customers/${w.toCustomerId}`)
        .set(auth(tokenFor(w.mover.userId, w.b)));
      expect(target.status).toBe(200);
      expect(target.body.movedFrom).toEqual({
        tenantId: w.a,
        tenantName: expect.stringContaining('Centro'),
        customerId: w.juan.id,
        movedAt: expect.any(String),
        reason: 'Se dio de alta en Centro por error',
        movedBy: { id: w.mover.userId, name: 'Gerente' },
      });
      expect(target.body.movedTo).toBeNull();
    });

    it('restore of a moved customer → 409 CUSTOMER_MOVED; a customer archived by hand restores as before', async () => {
      const w = await movedWorld();
      const res = await request(server())
        .post(`/customers/${w.juan.id}/restore`)
        .set(auth(w.mover.token));
      expect(res.status).toBe(409);
      expect(res.body).toEqual(
        expect.objectContaining({
          statusCode: 409,
          error: 'CUSTOMER_MOVED',
          movedTo: {
            tenantId: w.b,
            name: expect.stringContaining('Norte'),
            customerId: w.toCustomerId,
          },
        }),
      );
      const manual = await customer(w.a, { archivedAt: new Date() });
      const ok = await request(server())
        .post(`/customers/${manual.id}/restore`)
        .set(auth(w.mover.token));
      expect(ok.status).toBe(200);
      expect(ok.body.archivedAt).toBeNull();
      const archived = await request(server())
        .post(`/customers/${manual.id}/archive`)
        .set(auth(w.mover.token));
      expect(archived.status).toBe(200);
      expect(archived.body.archivedAt).toEqual(expect.any(String));
    });

    it('GET /customers?search= lists the moved customer with movedTo, never one archived by hand; without search neither', async () => {
      const w = await movedWorld();
      await customer(w.a, { firstName: 'Juan', archivedAt: new Date() });
      const active = await customer(w.a, { firstName: 'Juan' });
      const found = await request(server())
        .get('/customers')
        .query({ search: 'Juan' })
        .set(auth(w.mover.token));
      expect(found.status).toBe(200);
      const rows = found.body as Body[];
      expect(
        rows
          .map((r) => [r.id, r.movedTo])
          .sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
      ).toEqual(
        [
          [active.id, null],
          [
            w.juan.id,
            {
              tenantId: w.b,
              name: expect.stringContaining('Norte'),
              customerId: w.toCustomerId,
            },
          ],
        ].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
      );
      const all = await request(server())
        .get('/customers')
        .set(auth(w.mover.token));
      expect((all.body as Body[]).map((r) => r.id)).toEqual([active.id]);
    });

    // ── T8 (FE 2026-12-15): listing movedTo and the edit refusals ────────────
    const movedBody = (w: { b: string; toCustomerId: string }) =>
      expect.objectContaining({
        statusCode: 409,
        error: 'CUSTOMER_MOVED',
        message: expect.stringMatching(/^Este cliente se movió a Norte/),
        movedTo: {
          tenantId: w.b,
          name: expect.stringContaining('Norte'),
          customerId: w.toCustomerId,
        },
      });

    it('GET /customers/listing: movedTo on every row (archived tab: the moved one, null for one archived by hand)', async () => {
      const w = await movedWorld();
      const manual = await customer(w.a, { archivedAt: new Date() });
      const active = await customer(w.a);
      const archivedTab = await request(server())
        .get('/customers/listing')
        .query({ archived: 'only' })
        .set(auth(w.mover.token));
      expect(archivedTab.status).toBe(200);
      const byId = new Map(
        (archivedTab.body.data as Body[]).map((r) => [r.id, r]),
      );
      expect(byId.get(w.juan.id)?.movedTo).toEqual({
        tenantId: w.b,
        name: expect.stringContaining('Norte'),
        customerId: w.toCustomerId,
      });
      expect(byId.get(manual.id)?.movedTo).toBeNull();
      const activeTab = await request(server())
        .get('/customers/listing')
        .set(auth(w.mover.token));
      expect(activeTab.status).toBe(200);
      expect(
        (activeTab.body.data as Body[]).map((r) => [r.id, r.movedTo]),
      ).toEqual([[active.id, null]]);
    });

    it('PATCH /customers/:id of a moved customer → 409 CUSTOMER_MOVED, nothing written; one archived by hand is edited as before', async () => {
      const w = await movedWorld();
      const res = await request(server())
        .patch(`/customers/${w.juan.id}`)
        .set(auth(w.mover.token))
        .send({ firstName: 'Juanito', comments: 'no' });
      expect(res.status).toBe(409);
      expect(res.body).toEqual(movedBody(w));
      const row = await prisma.customer.findUniqueOrThrow({
        where: { id: w.juan.id },
      });
      expect(row.firstName).toBe('Juan');
      expect(row.comments).toBeNull();

      const manual = await customer(w.a, { archivedAt: new Date() });
      const ok = await request(server())
        .patch(`/customers/${manual.id}`)
        .set(auth(w.mover.token))
        .send({ firstName: 'Pedro' });
      expect(ok.status).toBe(200);
      expect(ok.body.firstName).toBe('Pedro');
      expect(ok.body.archivedAt).toEqual(expect.any(String));
    });

    it('DELETE /customers/:id of a moved customer → 409 CUSTOMER_MOVED, the row stays; one archived by hand is deleted as before', async () => {
      const w = await movedWorld();
      const admin = await world.member(w.a, 'Admin', [
        ...ORIGIN_GRANTS,
        'Customer:delete',
      ]);
      const res = await request(server())
        .delete(`/customers/${w.juan.id}`)
        .set(auth(admin.token));
      expect(res.status).toBe(409);
      expect(res.body).toEqual(movedBody(w));
      expect(await prisma.customer.count({ where: { id: w.juan.id } })).toBe(1);

      const manual = await customer(w.a, { archivedAt: new Date() });
      await request(server())
        .delete(`/customers/${manual.id}`)
        .set(auth(admin.token))
        .expect(204);
      expect(await prisma.customer.count({ where: { id: manual.id } })).toBe(0);
    });

    // ── T10 (doc 80 §4.3 / §4.4) ──────────────────────────────────────────

    it('quotation reads: the original cancelled by the move shows cancelNote (detail and list); a normal cancelled one shows null', async () => {
      const w = await world2();
      const croq = await linkedProduct(w.a, w.b, 'Croqueta 2 kg');
      const movable = await quotation(w.a, w.mover.userId, w.juan.id, [
        { productId: croq.origin, name: 'Croqueta 2 kg', cents: 340000 },
      ]);
      const other = await customer(w.a, { firstName: 'Rosa' });
      const plain = await quotation(w.a, w.mover.userId, other.id, [
        { productId: croq.origin, name: 'Croqueta 2 kg', cents: 1000 },
      ]);
      await prisma.quotation.update({
        where: { id: plain.id },
        data: {
          status: 'CANCELLED',
          cancelReason: 'CUSTOMER_REQUEST',
          canceledAt: new Date(),
        },
      });
      const { res } = await previewAndMove(w, w.juan.id);
      expect(res.status).toBe(201);
      const toFolio = res.body.quotationsMoved[0].toFolio as string;

      const repo = new PrismaQuotationRepository(app.get(TenantPrismaService));
      const cls = app.get<ClsService<TenantClsStore>>(ClsService);
      const read = await cls.run(async () => {
        cls.set('tenantId', w.a);
        cls.set('userId', w.mover.userId);
        cls.set('isSuperAdmin', false);
        const one = await repo.findById(movable.id);
        const normal = await repo.findById(plain.id);
        const list = await repo.findAll({ page: 1, limit: 50 });
        return {
          one: one?.toResponse(),
          normal: normal?.toResponse(),
          list: list.data.map((q) => q.toResponse()),
        };
      });
      expect(read.one).toEqual(
        expect.objectContaining({
          status: 'CANCELLED',
          cancelReason: 'OTHER',
          cancelNote: expect.stringMatching(
            new RegExp(`^Movida a Norte .* — ${toFolio}$`),
          ),
        }),
      );
      expect(read.normal).toEqual(
        expect.objectContaining({
          status: 'CANCELLED',
          cancelReason: 'CUSTOMER_REQUEST',
          cancelNote: null,
        }),
      );
      expect(
        Object.fromEntries(read.list.map((q) => [q.id, q.cancelNote])),
      ).toEqual({
        [movable.id]: read.one?.cancelNote,
        [plain.id]: null,
      });
    });

    const CLABE = '012180001234567899';
    async function creditCashier(tenantId: string) {
      return world.member(tenantId, 'Cajero', [
        'CustomerStoreCredit:read',
        'CustomerStoreCredit:update',
      ]);
    }
    const adjust = (token: string, customerId: string, key = randomUUID()) =>
      request(server())
        .post(`/customers/${customerId}/store-credit/adjustments`)
        .set(auth(token))
        .set('Idempotency-Key', key)
        .send({ amountCents: 500, reason: 'Ajuste de prueba' });
    const payout = (token: string, customerId: string, key = randomUUID()) =>
      request(server())
        .post(`/customers/${customerId}/store-credit/payouts`)
        .set(auth(token))
        .set('Idempotency-Key', key)
        .send({
          amountCents: 100,
          reason: 'Devolución por transferencia',
          destination: {
            type: 'BANK_TRANSFER',
            clabe: CLABE,
            holderName: 'Juan Pérez',
          },
        });

    it('store credit adjustment / payout of a moved customer → 409 CUSTOMER_MOVED, nothing written (no slot kept); a normal customer is adjusted as before', async () => {
      const w = await movedWorld();
      const cashier = await creditCashier(w.a);
      const key = randomUUID();
      const res = await adjust(cashier.token, w.juan.id, key);
      expect(res.status).toBe(409);
      expect(res.body).toEqual(movedBody(w));
      const paid = await payout(cashier.token, w.juan.id);
      expect(paid.status).toBe(409);
      expect(paid.body).toEqual(movedBody(w));
      expect(
        (await prisma.customer.findUniqueOrThrow({ where: { id: w.juan.id } }))
          .storeCreditBalanceCents,
      ).toBe(0);
      expect(
        await prisma.customerStoreCreditMovement.count({
          where: { customerId: w.juan.id },
        }),
      ).toBe(0);
      expect(
        await prisma.saleRefund.count({ where: { customerId: w.juan.id } }),
      ).toBe(0);
      expect(
        await prisma.saleIdempotency.count({ where: { tenantId: w.a, key } }),
      ).toBe(0);

      const normal = await customer(w.a, { firstName: 'Rosa' });
      const ok = await adjust(cashier.token, normal.id);
      expect(ok.status).toBe(200);
      expect(ok.body.balanceCents).toBe(500);
      const okPayout = await payout(cashier.token, normal.id);
      expect(okPayout.status).toBe(200);
      expect(okPayout.body.balanceCents).toBe(400);
    });

    /**
     * A transaction standing in for the move's write: it takes the customer
     * row FOR UPDATE (the move's lock), archives it with `movedTo` and then
     * waits for `release()` before committing.
     */
    function holdMoveLock(customerId: string, b: string, toCustomerId: string) {
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      let ready!: (pid: number) => void;
      const held = new Promise<number>((r) => (ready = r));
      const done = prisma.$transaction(
        async (tx) => {
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
            SELECT pg_backend_pid()::int AS pid`;
          await tx.$queryRaw`SELECT "id" FROM "customers" WHERE "id" = ${customerId} FOR UPDATE`;
          await tx.customer.update({
            where: { id: customerId },
            data: {
              archivedAt: new Date(),
              movedToTenantId: b,
              movedToCustomerId: toCustomerId,
              movedAt: new Date(),
            },
          });
          ready(pid);
          await released;
        },
        { maxWait: 10_000, timeout: 30_000 },
      );
      return { held, release, done };
    }

    /** Whether some session waits on a lock held by the holder's `pid`. */
    async function blockedBy(pid: number, ms = 5_000): Promise<boolean> {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_locks l
           WHERE NOT l.granted AND ${pid}::int = ANY(pg_blocking_pids(l.pid))`;
        if (row.n > 0) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return false;
    }

    it('PATCH waiting on a move holding the customer FOR UPDATE ends 409 CUSTOMER_MOVED, nothing written', async () => {
      const w = await world2();
      const target = await customer(w.b);
      const holder = holdMoveLock(w.juan.id, w.b, target.id);
      const pid = await holder.held;
      const patching = request(server())
        .patch(`/customers/${w.juan.id}`)
        .set(auth(w.mover.token))
        .send({ firstName: 'Juanito', comments: 'no' })
        .then((r) => r);
      const waited = await blockedBy(pid);
      holder.release();
      await holder.done;
      const res = await patching;
      expect({ waited, status: res.status }).toEqual({
        waited: true,
        status: 409,
      });
      expect(res.body).toEqual(movedBody({ b: w.b, toCustomerId: target.id }));
      const row = await prisma.customer.findUniqueOrThrow({
        where: { id: w.juan.id },
      });
      expect(row.firstName).toBe('Juan');
      expect(row.comments).toBeNull();
    });

    it('a store credit adjustment waiting on a move holding the customer FOR UPDATE ends 409 CUSTOMER_MOVED, no movement', async () => {
      const w = await world2();
      const cashier = await creditCashier(w.a);
      const target = await customer(w.b);
      const holder = holdMoveLock(w.juan.id, w.b, target.id);
      const pid = await holder.held;
      const adjusting = adjust(cashier.token, w.juan.id).then((r) => r);
      const waited = await blockedBy(pid);
      holder.release();
      await holder.done;
      const res = await adjusting;
      expect({ waited, status: res.status }).toEqual({
        waited: true,
        status: 409,
      });
      expect(res.body.error).toBe('CUSTOMER_MOVED');
      expect(
        await prisma.customerStoreCreditMovement.count({
          where: { customerId: w.juan.id },
        }),
      ).toBe(0);
    });

    it('«Copiar a» (POST /customer-links/copies) of a moved customer → 409 CUSTOMER_MOVED, nothing copied; one archived by hand answers 200 as before', async () => {
      const w = await movedWorld();
      const sur = await branch('Sur');
      await grant(w.mover.userId, sur, ['Customer:read', 'Customer:create']);
      const copy = (sourceCustomerId: string) =>
        request(server())
          .post('/customer-links/copies')
          .set(auth(w.mover.token))
          .send({
            items: [
              {
                sourceCustomerId,
                targets: [{ tenantId: sur, onDuplicate: 'CREATE' }],
              },
            ],
          });
      const res = await copy(w.juan.id);
      expect(res.status).toBe(409);
      expect(res.body).toEqual(movedBody(w));
      expect(await prisma.customer.count({ where: { tenantId: sur } })).toBe(0);

      const manual = await customer(w.a, { archivedAt: new Date() });
      const ok = await copy(manual.id);
      expect(ok.status).toBe(200);
      expect(ok.body.items[0].results[0]).toEqual(
        expect.objectContaining({ tenantId: sur, status: 'CREATED' }),
      );
    });

    it('linked edits: from the moved customer → 409 CUSTOMER_MOVED; from the target, the moved one is skipped (CUSTOMER_MOVED) and never written', async () => {
      const w = await movedWorld();
      const fromOrigin = await request(server())
        .post(`/customers/${w.juan.id}/linked/preview`)
        .set(auth(w.mover.token))
        .send({ changes: ['firstName'] });
      expect(fromOrigin.status).toBe(409);
      expect(fromOrigin.body).toEqual(movedBody(w));
      const applyOrigin = await request(server())
        .post(`/customers/${w.juan.id}/linked/apply`)
        .set(auth(w.mover.token))
        .send({ changes: ['firstName'], targets: [{ tenantId: w.b }] });
      expect(applyOrigin.status).toBe(409);
      expect(applyOrigin.body).toEqual(movedBody(w));

      const norte = tokenFor(w.mover.userId, w.b);
      await prisma.customer.update({
        where: { id: w.toCustomerId },
        data: { firstName: 'Juan Carlos' },
      });
      const preview = await request(server())
        .post(`/customers/${w.toCustomerId}/linked/preview`)
        .set(auth(norte))
        .send({ changes: ['firstName'] });
      expect(preview.status).toBe(200);
      expect(preview.body.branches).toEqual([
        expect.objectContaining({
          tenantId: w.a,
          customerId: w.juan.id,
          skipReason: 'CUSTOMER_MOVED',
        }),
      ]);
      const apply = await request(server())
        .post(`/customers/${w.toCustomerId}/linked/apply`)
        .set(auth(norte))
        .send({ changes: ['firstName'], targets: [{ tenantId: w.a }] });
      expect(apply.status).toBe(200);
      expect(apply.body.results).toEqual([
        { tenantId: w.a, status: 'SKIPPED', reason: 'CUSTOMER_MOVED' },
      ]);
      expect(
        (await prisma.customer.findUniqueOrThrow({ where: { id: w.juan.id } }))
          .firstName,
      ).toBe('Juan');
    });

    it('assigning the moved customer to a POS draft → 409 CUSTOMER_MOVED', async () => {
      const w = await movedWorld();
      const draft = await prisma.sale.create({
        data: { tenantId: w.a, userId: w.mover.userId, status: 'DRAFT' },
      });
      const res = await request(server())
        .put(`/sales/drafts/${draft.id}/customer`)
        .set(auth(w.mover.token))
        .send({ customerId: w.juan.id });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        statusCode: 409,
        error: 'CUSTOMER_MOVED',
        message: expect.stringMatching(/^Este cliente se movió a Norte/),
        movedTo: {
          tenantId: w.b,
          name: expect.stringContaining('Norte'),
          customerId: w.toCustomerId,
        },
        timestamp: expect.any(String),
      });
    });

    it('charging a draft that already had the moved customer → 409 CUSTOMER_MOVED', async () => {
      const w = await world2();
      const draft = await prisma.sale.create({
        data: {
          tenantId: w.a,
          userId: w.mover.userId,
          status: 'DRAFT',
          customerId: w.juan.id,
        },
      });
      const { res } = await previewAndMove(w, w.juan.id);
      expect(res.status).toBe(201);
      const charge = await request(server())
        .post(`/sales/drafts/${draft.id}/charge`)
        .set(auth(w.mover.token))
        .set('idempotency-key', randomUUID())
        .send({ payments: [{ method: 'cash', amountCents: 100 }] });
      expect(charge.status).toBe(409);
      expect(charge.body.error).toBe('CUSTOMER_MOVED');
      expect(charge.body.movedTo.customerId).toBe(res.body.toCustomerId);
      expect(
        (await prisma.sale.findUniqueOrThrow({ where: { id: draft.id } }))
          .status,
      ).toBe('DRAFT');
    });

    it('a quotation conversion (draft from a quotation) of a moved customer → 409 CUSTOMER_MOVED', async () => {
      const w = await movedWorld();
      const sales = app.get(SalesService);
      const cls = app.get<ClsService<TenantClsStore>>(ClsService);
      const error = await cls
        .run(async () => {
          cls.set('tenantId', w.a);
          cls.set('userId', w.mover.userId);
          cls.set('isSuperAdmin', false);
          return sales.openDraftFromQuotation({
            userId: w.mover.userId,
            customerId: w.juan.id,
            sellerUserId: null,
            globalPriceListId: null,
            priceListExplicitlySet: false,
            vetoedPromotionIds: [],
            lines: [],
          } as unknown as Parameters<
            SalesService['openDraftFromQuotation']
          >[0]);
        })
        .catch((e: unknown) => e);
      expect(error).toEqual(
        expect.objectContaining({
          response: expect.objectContaining({ error: 'CUSTOMER_MOVED' }),
        }),
      );
    });
  });

  // ── phase 4: the CUSTOMER_MOVED notice (§4.3 step 6) ───────────────────────
  describe('phase 4 — CUSTOMER_MOVED notice (§4.3)', () => {
    async function deliverNotices(tenantIds: string[]) {
      const consumer = new ChatbotRequestNotifyConsumer(
        prisma as unknown as PrismaService,
        { publishCreated: async () => undefined },
        () => new Date(),
        25,
        3,
      );
      for (let i = 0; i < 200; i++) {
        const pending = await prisma.outboxEvent.count({
          where: {
            tenantId: { in: tenantIds },
            eventType: 'chatbot_request.notify',
            status: 'PENDING',
          },
        });
        if (pending === 0) return;
        if (!(await consumer.processOne())) return;
      }
    }

    const noticesOf = async (tenantId: string) =>
      (
        await prisma.notification.findMany({
          where: { tenantId, type: 'CUSTOMER_MOVED' },
        })
      ).map((n) => ({
        userId: n.userId,
        payload: n.payload as Record<string, unknown>,
      }));

    it('one outbox row per branch in the move transaction; delivered to the move:Customer holders of each branch, pointing at that branch customer', async () => {
      const w = await world2();
      const norteBoss = await world.member(w.b, 'Gerente Norte', [
        'Customer:read',
        'Customer:move',
      ]);
      const centroReader = await world.member(w.a, 'Lectora', [
        'Customer:read',
      ]);
      const croq = await linkedProduct(w.a, w.b, 'Croqueta 2 kg');
      await quotation(w.a, w.mover.userId, w.juan.id, [
        { productId: croq.origin, name: 'Croqueta 2 kg', cents: 1000 },
      ]);
      const { res } = await previewAndMove(w, w.juan.id);
      expect(res.status).toBe(201);
      const rows = await prisma.outboxEvent.findMany({
        where: {
          tenantId: { in: [w.a, w.b] },
          eventType: 'chatbot_request.notify',
        },
      });
      expect(
        rows
          .map((r) => ({
            tenantId: r.tenantId,
            type: (r.payload as Body).type,
            side: (r.payload as Body).side,
            customerId: (r.payload as Body).customerId,
            dedupKey: (r.payload as Body).dedupKey,
          }))
          .sort((x, y) => String(x.side).localeCompare(String(y.side))),
      ).toEqual([
        {
          tenantId: w.a,
          type: 'CUSTOMER_MOVED',
          side: 'ORIGIN',
          customerId: w.juan.id,
          dedupKey: `customer-moved:${res.body.moveId}`,
        },
        {
          tenantId: w.b,
          type: 'CUSTOMER_MOVED',
          side: 'TARGET',
          customerId: res.body.toCustomerId,
          dedupKey: `customer-moved:${res.body.moveId}`,
        },
      ]);

      await deliverNotices([w.a, w.b]);
      const origin = await noticesOf(w.a);
      expect(origin.map((n) => n.userId)).toEqual([w.mover.userId]);
      expect(origin.map((n) => n.userId)).not.toContain(centroReader.userId);
      expect(origin[0].payload).toEqual(
        expect.objectContaining({
          side: 'ORIGIN',
          moveId: res.body.moveId,
          customerId: w.juan.id,
          customerName: 'Juan Pérez',
          fromBranchName: expect.stringContaining('Centro'),
          toBranchName: expect.stringContaining('Norte'),
          quotationsMoved: 1,
          movedByName: 'Gerente',
          reason: 'Se dio de alta en Centro por error',
        }),
      );
      const target = await noticesOf(w.b);
      expect(target.map((n) => n.userId).sort()).toEqual(
        [w.mover.userId, norteBoss.userId].sort(),
      );
      expect(target[0].payload.customerId).toBe(res.body.toCustomerId);
    });

    it('an idempotent replay writes no second notice', async () => {
      const w = await world2();
      const key = randomUUID();
      const first = await previewAndMove(w, w.juan.id, {}, key);
      expect(first.res.status).toBe(201);
      const again = await move(
        w.mover.token,
        w.juan.id,
        { token: first.preview.token, targetTenantId: w.b },
        key,
      );
      expect(again.status).toBe(201);
      expect(again.body).toEqual(first.res.body);
      expect(
        await prisma.outboxEvent.count({
          where: {
            tenantId: { in: [w.a, w.b] },
            eventType: 'chatbot_request.notify',
          },
        }),
      ).toBe(2);
    });

    it('phase 4 polish — a STAFF_MOVED / CUSTOMER_MOVED row written in the wrong branch notifies nobody and fails (row-tenant guard)', async () => {
      const w = await world2();
      // Holders of both grants in both branches: a wrong row would reach them.
      await world.member(w.a, 'Gerente Centro', ['User:move', 'Customer:move']);
      await world.member(w.b, 'Gerente Norte', ['User:move', 'Customer:move']);
      const moveId = randomUUID();
      const staff = {
        type: 'STAFF_MOVED',
        side: 'ORIGIN', // names Centro, but written in Norte
        moveId,
        userId: w.mover.userId,
        userName: 'Gerente',
        fromTenantId: w.a,
        toTenantId: w.b,
        keepOrigin: false,
        movedByUserId: w.mover.userId,
        movedByName: 'Gerente',
        reason: 'Prueba',
        dedupKey: `staff-moved:${moveId}`,
      };
      const customerNotice = {
        type: 'CUSTOMER_MOVED',
        side: 'TARGET', // names Norte, but written in Centro
        moveId,
        customerId: w.juan.id,
        customerName: 'Juan Pérez',
        fromTenantId: w.a,
        fromCustomerId: w.juan.id,
        toTenantId: w.b,
        toCustomerId: w.juan.id,
        quotationsMoved: 0,
        movedByUserId: w.mover.userId,
        movedByName: 'Gerente',
        reason: 'Prueba',
        dedupKey: `customer-moved:${moveId}`,
      };
      const rows = await Promise.all(
        (
          [
            [w.b, 'StaffMove', staff],
            [w.a, 'CustomerMove', customerNotice],
          ] as const
        ).map(([tenantId, aggregateType, payload]) =>
          prisma.outboxEvent.create({
            data: {
              tenantId,
              aggregateType,
              aggregateId: moveId,
              eventType: 'chatbot_request.notify',
              payload,
            },
          }),
        ),
      );
      const consumer = new ChatbotRequestNotifyConsumer(
        prisma as unknown as PrismaService,
        { publishCreated: async () => undefined },
        () => new Date(),
        25,
        1, // one attempt: the guard failure ends the row FAILED
      );
      for (let i = 0; i < 50; i++) {
        const pending = await prisma.outboxEvent.count({
          where: { id: { in: rows.map((r) => r.id) }, status: 'PENDING' },
        });
        if (pending === 0 || !(await consumer.processOne())) break;
      }
      const after = await prisma.outboxEvent.findMany({
        where: { id: { in: rows.map((r) => r.id) } },
        orderBy: { aggregateType: 'asc' },
      });
      expect(
        after.map((r) => [r.aggregateType, r.status, r.lastError]),
      ).toEqual([
        [
          'CustomerMove',
          'FAILED',
          'customer moved notice written for another branch',
        ],
        [
          'StaffMove',
          'FAILED',
          'staff moved notice written for another branch',
        ],
      ]);
      expect(
        await prisma.notification.count({
          where: { tenantId: { in: [w.a, w.b] } },
        }),
      ).toBe(0);
    });
  });
});
