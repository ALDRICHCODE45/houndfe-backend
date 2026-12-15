/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest bodies are untyped JSON */
/**
 * move-user-customer / T8 (doc 80 §4.4, phase 4) — «Ventas en Centro»:
 * `GET /customers/:id/linked/:tenantId/sales?cursor=&limit=` against REAL
 * PostgreSQL with the real JWT → tenant → CASL guard chain.
 *
 *   - read:Customer in the session branch (guard); the session customer must
 *     exist there (404 otherwise);
 *   - member of `:tenantId` (403 NOT_A_MEMBER) with read:Sale there (403
 *     NO_PERMISSION) — the permission of THAT branch, never the session one;
 *   - the customer of `:tenantId` linked to `:id` (same link group), else
 *     404 — any linked customer, not only a moved one;
 *   - its sales without drafts, newest first, 20 by default / 100 max,
 *     `{ items: [{id, folio, status, paymentStatus, totalCents,
 *     confirmedAt, createdAt}], nextCursor, total }`.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
} from '../../delivery-zones/test-support/delivery-zone-world';
import { CustomersModule } from '../../customers/customers.module';
import { CustomerLinksModule } from '../customer-links.module';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

describeIfDb('linked customer sales (PostgreSQL, doc 80 §4.4)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const groupIds: string[] = [];
  let app: INestApplication;
  const server = () => app.getHttpServer() as App;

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
              JWT_REFRESH_SECRET: 'linked-sales-refresh',
              SPACES_BUCKET: 'unused',
              SPACES_ENDPOINT: 'https://unused.invalid',
              SPACES_REGION: 'unused',
              SPACES_ACCESS_KEY_ID: 'unused',
              SPACES_SECRET_ACCESS_KEY: 'unused',
              SPACES_PUBLIC_BASE_URL: 'https://unused.invalid',
              SPACES_UPLOAD_MAX_MB: '5',
            }),
          ],
        }),
        EventEmitterModule.forRoot(),
        CustomersModule,
        CustomerLinksModule,
      ],
    });
  });

  afterEach(async () => {
    await prisma.customerLinkGroup.deleteMany({
      where: { id: { in: groupIds } },
    });
    await world.cleanup();
    groupIds.length = 0;
  });

  afterAll(async () => {
    await app?.close();
    await disconnectWorldPrisma();
  });

  async function alsoMemberOf(
    userId: string,
    tenantId: string,
    grants: string[],
  ) {
    const role = await prisma.role.create({
      data: { tenantId, name: `linked-sales-${randomUUID()}` },
    });
    for (const grant of grants) {
      const [subject, action] = grant.split(':');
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

  const customer = (tenantId: string, firstName = 'Juan') =>
    prisma.customer.create({
      data: { tenantId, firstName, lastName: 'Pérez' },
    });

  async function group(members: Array<{ tenantId: string; id: string }>) {
    const g = await prisma.customerLinkGroup.create({ data: {} });
    groupIds.push(g.id);
    for (const m of members)
      await prisma.customerLinkMember.create({
        data: {
          groupId: g.id,
          tenantId: m.tenantId,
          customerId: m.id,
          origin: 'COPY',
        },
      });
  }

  let clock = Date.parse('2026-12-01T10:00:00.000Z');
  async function sale(
    tenantId: string,
    userId: string,
    customerId: string,
    status: 'DRAFT' | 'CONFIRMED' | 'CANCELED' | 'MOVED',
    extra: { confirmed?: boolean; folio?: string } = {},
  ) {
    clock += 60_000;
    return prisma.sale.create({
      data: {
        tenantId,
        userId,
        customerId,
        status,
        totalCents: 125000,
        paymentStatus: status === 'DRAFT' ? null : 'PAID',
        folio:
          status === 'DRAFT'
            ? null
            : (extra.folio ?? `A-202612-${randomUUID().slice(0, 6)}`),
        confirmedAt: extra.confirmed === false ? null : new Date(clock),
        createdAt: new Date(clock),
      },
    });
  }

  /** Norte = session branch; Centro = the linked branch of the history. */
  async function seed() {
    const norte = await world.tenant('Norte');
    const centro = await world.tenant('Centro');
    const person = await world.member(norte, 'Luis Norte', ['Customer:read']);
    await alsoMemberOf(person.userId, centro, ['Sale:read']);
    const here = await customer(norte);
    const there = await customer(centro);
    await group([
      { tenantId: norte, id: here.id },
      { tenantId: centro, id: there.id },
    ]);
    return { norte, centro, person, here, there };
  }

  const salesOf = (
    token: string,
    customerId: string,
    tenantId: string,
    query: Record<string, string | number> = {},
  ) =>
    request(server())
      .get(`/customers/${customerId}/linked/${tenantId}/sales`)
      .query(query)
      .set({ Authorization: `Bearer ${token}` });

  it('the linked customer sales there, no drafts, newest first, in the §4.4 shape', async () => {
    const s = await seed();
    const old = await sale(s.centro, s.person.userId, s.there.id, 'CONFIRMED');
    await sale(s.centro, s.person.userId, s.there.id, 'DRAFT');
    const canceled = await sale(
      s.centro,
      s.person.userId,
      s.there.id,
      'CANCELED',
      { confirmed: false },
    );
    // Another customer of Centro and the Norte customer itself: never listed.
    const stranger = await customer(s.centro, 'Otro');
    await sale(s.centro, s.person.userId, stranger.id, 'CONFIRMED');
    await sale(s.norte, s.person.userId, s.here.id, 'CONFIRMED');

    const res = await salesOf(s.person.token, s.here.id, s.centro);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      items: [
        {
          id: canceled.id,
          folio: canceled.folio,
          status: 'CANCELED',
          paymentStatus: 'PAID',
          totalCents: 125000,
          confirmedAt: null,
          createdAt: canceled.createdAt.toISOString(),
        },
        {
          id: old.id,
          folio: old.folio,
          status: 'CONFIRMED',
          paymentStatus: 'PAID',
          totalCents: 125000,
          confirmedAt: old.confirmedAt!.toISOString(),
          createdAt: old.createdAt.toISOString(),
        },
      ],
      nextCursor: null,
      total: 2,
    });
  });

  it('pages with an opaque cursor: 20 by default, limit up to 100; a bad cursor or limit is 400', async () => {
    const s = await seed();
    const ids: string[] = [];
    for (let i = 0; i < 23; i += 1)
      ids.unshift(
        (await sale(s.centro, s.person.userId, s.there.id, 'CONFIRMED')).id,
      );
    const first = await salesOf(s.person.token, s.here.id, s.centro);
    expect(first.body.items.map((r: { id: string }) => r.id)).toEqual(
      ids.slice(0, 20),
    );
    expect(first.body.total).toBe(23);
    expect(typeof first.body.nextCursor).toBe('string');
    const second = await salesOf(s.person.token, s.here.id, s.centro, {
      cursor: first.body.nextCursor,
    });
    expect(second.body.items.map((r: { id: string }) => r.id)).toEqual(
      ids.slice(20),
    );
    expect(second.body.nextCursor).toBeNull();
    expect(second.body.total).toBe(23);
    const small = await salesOf(s.person.token, s.here.id, s.centro, {
      limit: 5,
    });
    expect(small.body.items).toHaveLength(5);
    const badQueries: Array<Record<string, string | number>> = [
      { limit: 101 },
      { limit: 0 },
      { cursor: 'nope!' },
    ];
    for (const query of badQueries) {
      const bad = await salesOf(s.person.token, s.here.id, s.centro, query);
      expect(bad.status).toBe(400);
    }
  });

  it('403 NOT_A_MEMBER when the caller is not a member of that branch (nothing counted)', async () => {
    const s = await seed();
    await sale(s.centro, s.person.userId, s.there.id, 'CONFIRMED');
    const outsider = await world.member(s.norte, 'Sin Centro', [
      'Customer:read',
    ]);
    const res = await salesOf(outsider.token, s.here.id, s.centro);
    expect(res.status).toBe(403);
    expect(res.body).toEqual(
      expect.objectContaining({ code: 'NOT_A_MEMBER', error: 'NOT_A_MEMBER' }),
    );
    expect(res.body).not.toHaveProperty('total');
  });

  it('403 TENANT_INACTIVE when that branch is deactivated, even with read:Sale there (nothing counted)', async () => {
    const s = await seed();
    await sale(s.centro, s.person.userId, s.there.id, 'CONFIRMED');
    await prisma.tenant.update({
      where: { id: s.centro },
      data: { isActive: false },
    });
    const res = await salesOf(s.person.token, s.here.id, s.centro);
    expect(res.status).toBe(403);
    expect(res.body).toEqual(
      expect.objectContaining({
        statusCode: 403,
        error: 'TENANT_INACTIVE',
        code: 'TENANT_INACTIVE',
        message: 'Esa sucursal está desactivada.',
      }),
    );
    expect(res.body).not.toHaveProperty('total');
    expect(res.body).not.toHaveProperty('items');
  });

  it('403 NO_PERMISSION without read:Sale THERE, even with read:Sale in the session branch', async () => {
    const s = await seed();
    const noSales = await world.member(s.norte, 'Sin ventas allá', [
      'Customer:read',
      'Sale:read',
    ]);
    await alsoMemberOf(noSales.userId, s.centro, ['Customer:read']);
    const res = await salesOf(noSales.token, s.here.id, s.centro);
    expect(res.status).toBe(403);
    expect(res.body).toEqual(
      expect.objectContaining({ code: 'NO_PERMISSION' }),
    );
    expect(res.body.message).toContain('ventas');
  });

  it('403 at the guard without read:Customer in the session branch', async () => {
    const s = await seed();
    const noCustomers = await world.member(s.norte, 'Sin clientes', [
      'Sale:read',
    ]);
    await alsoMemberOf(noCustomers.userId, s.centro, ['Sale:read']);
    const res = await salesOf(noCustomers.token, s.here.id, s.centro);
    expect(res.status).toBe(403);
  });

  it('404 when the customer of that branch is not linked to this one, when the session customer is not of the session branch, and for the session branch itself', async () => {
    const s = await seed();
    const lonely = await customer(s.norte, 'Sin vínculo');
    expect((await salesOf(s.person.token, lonely.id, s.centro)).status).toBe(
      404,
    );
    // A Centro customer id used from Norte: not a customer of the session.
    expect((await salesOf(s.person.token, s.there.id, s.centro)).status).toBe(
      404,
    );
    // Linked group without a member in that branch.
    const sur = await world.tenant('Sur');
    await alsoMemberOf(s.person.userId, sur, ['Sale:read']);
    expect((await salesOf(s.person.token, s.here.id, sur)).status).toBe(404);
    // The session branch is not «another» branch of the group.
    await alsoMemberOf(s.person.userId, s.norte, ['Sale:read']);
    expect((await salesOf(s.person.token, s.here.id, s.norte)).status).toBe(
      404,
    );
  });

  it('works for a customer moved by doc 80 (archived origin, read from the target)', async () => {
    const s = await seed();
    await prisma.customer.update({
      where: { id: s.there.id },
      data: {
        archivedAt: new Date(),
        movedToTenantId: s.norte,
        movedToCustomerId: s.here.id,
        movedAt: new Date(),
      },
    });
    const done = await sale(s.centro, s.person.userId, s.there.id, 'MOVED');
    const res = await salesOf(s.person.token, s.here.id, s.centro);
    expect(res.status).toBe(200);
    expect(res.body.items.map((r: { id: string }) => r.id)).toEqual([done.id]);
  });
});
