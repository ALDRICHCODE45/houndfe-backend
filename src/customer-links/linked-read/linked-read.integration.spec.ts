/**
 * linked-customers / T2 (S3, S5, S8) against REAL PostgreSQL with the real
 * JWT → tenant → CASL guard chain, three real branches:
 *   - Centro: session branch (read:Customer + read:CustomerPhone);
 *   - Norte: member with read/update:Customer + read:CustomerPhone → EDIT;
 *   - Sur: member WITHOUT read:Customer → NONE (name and branch only, S5).
 * Covers `linkedBranchCount` on `GET /customers` and `GET
 * /customers/listing` (0 unlinked, 0 for a single-member group, N-1 for N
 * branches), `GET /customers/:id/linked` (access, differing fields / values,
 * phone in both branches, decisions, archived source) and the customer-detail
 * 404 for another branch's customer. Never money (S8).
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

describeIfDb('linked customer reads (PostgreSQL, linked-customers T2)', () => {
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
              JWT_REFRESH_SECRET: 'linked-customers-read-refresh',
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

  /** A second membership of the same person, in another branch. */
  async function alsoMemberOf(
    userId: string,
    tenantId: string,
    grants: string[],
  ) {
    const role = await prisma.role.create({
      data: { tenantId, name: `linked-customers-${randomUUID()}` },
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

  const customer = (
    tenantId: string,
    data: {
      firstName?: string;
      lastName?: string | null;
      phone?: string;
      email?: string;
      comments?: string;
      billingCity?: string;
      archivedAt?: Date;
    } = {},
  ) =>
    prisma.customer.create({
      data: {
        tenantId,
        firstName: data.firstName ?? 'Roberto',
        lastName: data.lastName === undefined ? 'Pérez' : data.lastName,
        phoneCountryCode: '52',
        phone: data.phone ?? '5512345678',
        email: data.email ?? 'roberto@mail.mx',
        comments: data.comments ?? null,
        billingCity: data.billingCity ?? null,
        archivedAt: data.archivedAt ?? null,
        // Money that must never travel (S8).
        creditEnabled: true,
        creditLimitCents: 50000,
        storeCreditBalanceCents: 1234,
        isTrusted: true,
      },
    });

  async function group(members: Array<{ tenantId: string; id: string }>) {
    const g = await prisma.customerLinkGroup.create({ data: {} });
    groupIds.push(g.id);
    for (const m of members) {
      await prisma.customerLinkMember.create({
        data: {
          groupId: g.id,
          tenantId: m.tenantId,
          customerId: m.id,
          origin: 'COPY',
        },
      });
    }
    return g.id;
  }

  async function seed() {
    const centro = await world.tenant('Centro');
    const norte = await world.tenant('Norte');
    const sur = await world.tenant('Sur');
    const person = await world.member(centro, 'Ana Vínculos', [
      'Customer:read',
      'CustomerPhone:read',
    ]);
    await alsoMemberOf(person.userId, norte, [
      'Customer:read',
      'Customer:update',
      'CustomerPhone:read',
    ]);
    // Sur: member, but without read:Customer there.
    await alsoMemberOf(person.userId, sur, ['Product:read']);
    return { centro, norte, sur, person };
  }

  it('counts the other branches on GET /customers and /customers/listing, and /linked shows EDIT / NONE per branch', async () => {
    const { centro, norte, sur, person } = await seed();
    const cc = await customer(centro);
    const cn = await customer(norte, {
      phone: '5599999999',
      email: 'roberto@otro.mx',
      billingCity: 'Monterrey',
    });
    const cs = await customer(sur, { firstName: 'Roberto Sur' });
    const unlinked = await customer(centro, { firstName: 'Sin vínculo' });
    const lonely = await customer(centro, { firstName: 'Grupo de uno' });
    const groupId = await group([
      { tenantId: centro, id: cc.id },
      { tenantId: norte, id: cn.id },
      { tenantId: sur, id: cs.id },
    ]);
    await group([{ tenantId: centro, id: lonely.id }]);

    const auth = { Authorization: `Bearer ${person.token}` };

    const list = await request(server()).get('/customers').set(auth);
    expect(list.status).toBe(200);
    const listCount = (id: string) =>
      (list.body as Array<{ id: string; linkedBranchCount: number }>).find(
        (r) => r.id === id,
      )?.linkedBranchCount;
    expect(listCount(cc.id)).toBe(2);
    expect(listCount(unlinked.id)).toBe(0);
    expect(listCount(lonely.id)).toBe(0);

    const listing = await request(server())
      .get('/customers/listing?limit=50')
      .set(auth);
    expect(listing.status).toBe(200);
    const listingCount = (id: string) =>
      (
        listing.body as {
          data: Array<{ id: string; linkedBranchCount: number }>;
        }
      ).data.find((r) => r.id === id)?.linkedBranchCount;
    expect(listingCount(cc.id)).toBe(2);
    expect(listingCount(unlinked.id)).toBe(0);
    expect(listingCount(lonely.id)).toBe(0);

    const linked = await request(server())
      .get(`/customers/${cc.id}/linked`)
      .set(auth);
    expect(linked.status).toBe(200);
    expect(linked.headers['cache-control']).toBe('no-store');
    expect(linked.body).toStrictEqual({
      groupId,
      branches: [
        {
          tenantId: norte,
          name: 'Norte',
          access: 'EDIT',
          customerId: cn.id,
          customerName: 'Roberto Pérez',
          archived: false,
          differingFields: ['phone', 'email', 'billingAddress'],
          differingValues: {
            phone: { phoneCountryCode: '52', phone: '5599999999' },
            email: 'roberto@otro.mx',
            billingAddress: {
              billingStreet: null,
              billingExteriorNumber: null,
              billingInteriorNumber: null,
              billingZipCode: null,
              billingNeighborhood: null,
              billingMunicipality: null,
              billingCity: 'Monterrey',
              billingState: null,
            },
          },
        },
        {
          tenantId: sur,
          name: 'Sur',
          access: 'NONE',
          customerId: null,
          customerName: 'Roberto Sur Pérez',
          archived: null,
        },
      ],
      decisions: [],
    });
    const json = JSON.stringify(linked.body);
    for (const money of ['credit', 'storeCredit', 'isTrusted', '1234'])
      expect(json).not.toContain(money);

    // Another branch's customer: the same 404 as the customer detail.
    const foreign = await request(server())
      .get(`/customers/${cn.id}/linked`)
      .set(auth);
    const foreignDetail = await request(server())
      .get(`/customers/${cn.id}`)
      .set(auth);
    expect(foreign.status).toBe(404);
    expect(foreignDetail.status).toBe(404);
    expect({ ...foreign.body, timestamp: null }).toEqual({
      ...foreignDetail.body,
      timestamp: null,
    });
  });

  it('omits phone when the session branch lacks read:CustomerPhone, and needs read:Customer', async () => {
    const { centro, norte } = await seed();
    const noPhone = await world.member(centro, 'Sin teléfono', [
      'Customer:read',
    ]);
    await alsoMemberOf(noPhone.userId, norte, [
      'Customer:read',
      'CustomerPhone:read',
    ]);
    const noRead = await world.member(centro, 'Sin lectura', ['Product:read']);
    const cc = await customer(centro);
    const cn = await customer(norte, { phone: '5599999999' });
    await group([
      { tenantId: centro, id: cc.id },
      { tenantId: norte, id: cn.id },
    ]);

    const res = await request(server())
      .get(`/customers/${cc.id}/linked`)
      .set({ Authorization: `Bearer ${noPhone.token}` });
    expect(res.status).toBe(200);
    expect((res.body as { branches: unknown[] }).branches).toEqual([
      expect.objectContaining({
        access: 'READ',
        customerId: cn.id,
        differingFields: [],
        differingValues: {},
      }),
    ]);

    const forbidden = await request(server())
      .get(`/customers/${cc.id}/linked`)
      .set({ Authorization: `Bearer ${noRead.token}` });
    expect(forbidden.status).toBe(403);
  });

  it('lists PENDING / DISTINCT decisions on an unlinked, archived customer; the other id only with read:Customer there', async () => {
    const { centro, norte, sur, person } = await seed();
    const cc = await customer(centro, {
      archivedAt: new Date('2026-12-01T00:00:00.000Z'),
    });
    const cn = await customer(norte, { firstName: 'Roberta' });
    const cs = await customer(sur, { firstName: 'Beto', lastName: null });
    // Canonical order: side A = the smaller tenant id (byte order).
    const pair = (
      x: { tenantId: string; customerId: string },
      y: { tenantId: string; customerId: string },
    ) => {
      const [a, b] = x.tenantId < y.tenantId ? [x, y] : [y, x];
      return {
        tenantAId: a.tenantId,
        customerAId: a.customerId,
        tenantBId: b.tenantId,
        customerBId: b.customerId,
      };
    };
    const distinct = await prisma.customerPairDecision.create({
      data: {
        ...pair(
          { tenantId: centro, customerId: cc.id },
          { tenantId: sur, customerId: cs.id },
        ),
        status: 'DISTINCT',
        matchedBy: ['PHONE'],
        createdById: person.userId,
        createdAt: new Date('2026-12-10T10:00:00.000Z'),
      },
    });
    const pending = await prisma.customerPairDecision.create({
      data: {
        ...pair(
          { tenantId: centro, customerId: cc.id },
          { tenantId: norte, customerId: cn.id },
        ),
        status: 'PENDING',
        matchedBy: ['EMAIL'],
        createdAt: new Date('2026-12-11T10:00:00.000Z'),
      },
    });

    const res = await request(server())
      .get(`/customers/${cc.id}/linked`)
      .set({ Authorization: `Bearer ${person.token}` });

    expect(res.status).toBe(200);
    expect(res.body).toStrictEqual({
      groupId: null,
      branches: [],
      decisions: [
        {
          id: pending.id,
          status: 'PENDING',
          other: {
            tenantId: norte,
            name: 'Norte',
            customerId: cn.id,
            customerName: 'Roberta Pérez',
          },
          matchedBy: ['EMAIL'],
          by: null,
          at: '2026-12-11T10:00:00.000Z',
        },
        {
          id: distinct.id,
          status: 'DISTINCT',
          other: {
            tenantId: sur,
            name: 'Sur',
            customerId: null,
            customerName: 'Beto',
          },
          matchedBy: ['PHONE'],
          by: { userId: person.userId, name: 'Ana Vínculos' },
          at: '2026-12-10T10:00:00.000Z',
        },
      ],
    });
  });
});
