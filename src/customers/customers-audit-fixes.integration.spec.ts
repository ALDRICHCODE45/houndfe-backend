/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument -- supertest bodies are untyped JSON */
/**
 * audit-fixes (2026-12-05) — clientes, against REAL PostgreSQL through the
 * real JWT → tenant → CASL chain and the production validation pipe:
 *
 * - D14 / CLIENTES-01: `DELETE /customers/:id` → 409 CUSTOMER_HAS_OPEN_DEBT
 *   while a CONFIRMED sale is owed (nothing deleted); `POST
 *   /customers/:id/archive` / `restore` (`update:Customer`), archived customers
 *   hidden from `GET /customers` and the default `GET /customers/listing`,
 *   shown with `archived=include|only`; their sales and debt untouched.
 * - D26: `visualReferences`, `carrierPhone`, `label` on POS addresses.
 * - CLIENTES-05: listing search is accent-insensitive and finds the phone as
 *   the list shows it («+52 55 1234 9901»); `GET /customers` matches the same.
 */
import type { INestApplication } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../delivery-zones/test-support/delivery-zone-world';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { CustomersController } from './customers.controller';
import { CustomersService } from './customers.service';
import { CUSTOMER_REPOSITORY } from './domain/customer.repository';
import { PrismaCustomerRepository } from './infrastructure/prisma-customer.repository';
import { CustomersListingController } from './listing/customers-listing.controller';
import { CustomersListingService } from './listing/customers-listing.service';
import { PrismaCustomersListingReader } from './listing/prisma-customers-listing.reader';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

describeIfDb('customers audit fixes (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  let app: INestApplication;
  const server = () => app.getHttpServer() as App;
  const config = { get: () => undefined };

  beforeAll(async () => {
    app = await createZoneTestApp({
      controllers: [CustomersListingController, CustomersController],
      providers: [
        CustomersService,
        { provide: CUSTOMER_REPOSITORY, useClass: PrismaCustomerRepository },
        {
          provide: CustomersListingService,
          inject: [TenantPrismaService],
          useFactory: (tenantPrisma: TenantPrismaService) =>
            new CustomersListingService(
              new PrismaCustomersListingReader(tenantPrisma),
              config as unknown as ConfigService,
              () => new Date('2026-12-05T18:00:00.000Z'),
            ),
        },
      ],
    });
  });

  afterEach(() => world.cleanup());

  afterAll(async () => {
    await app?.close();
    await disconnectWorldPrisma();
  });

  interface Branch {
    tenantId: string;
    admin: SeededMember;
    seller: SeededMember;
  }

  async function branch(name: string): Promise<Branch> {
    const tenantId = await world.tenant(name);
    const admin = await world.member(tenantId, `Gerente ${name}`, [
      'Customer:read',
      'Customer:update',
      'Customer:delete',
      'Sale:read',
    ]);
    // Reads only: may not archive.
    const seller = await world.member(tenantId, `Consulta ${name}`, [
      'Customer:read',
    ]);
    return { tenantId, admin, seller };
  }

  let seq = 0;
  async function customer(
    b: Branch,
    firstName: string,
    over: Record<string, unknown> = {},
  ): Promise<string> {
    const id = randomUUID();
    await prisma.customer.create({
      data: {
        id,
        tenantId: b.tenantId,
        firstName,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, ++seq)),
        ...over,
      },
    });
    return id;
  }

  async function sale(
    b: Branch,
    customerId: string,
    debtCents: number,
    status: 'CONFIRMED' | 'CANCELED' = 'CONFIRMED',
  ): Promise<string> {
    const id = randomUUID();
    await prisma.sale.create({
      data: {
        id,
        tenantId: b.tenantId,
        userId: b.admin.userId,
        customerId,
        status,
        channel: 'POS',
        folio: `AF-${++seq}-${id.slice(0, 6)}`,
        confirmedAt: new Date('2026-12-01T15:00:00.000Z'),
        subtotalCents: 16900,
        totalCents: 16900,
        paidCents: 16900 - debtCents,
        debtCents,
        paymentStatus: debtCents > 0 ? 'CREDIT' : 'PAID',
        deliveryStatus: 'DELIVERED',
      },
    });
    return id;
  }

  const auth = (m: SeededMember) => ({ Authorization: `Bearer ${m.token}` });
  const ids = (res: request.Response) =>
    (res.body.data as Array<{ id: string }>).map((r) => r.id).sort();
  const listing = (m: SeededMember, query: Record<string, string> = {}) =>
    request(server()).get('/customers/listing').query(query).set(auth(m));

  // ─────────────────────────── D14 / CLIENTES-01 ───────────────────────────

  describe('D14 — delete with open debt, archive, restore', () => {
    it('DELETE is 409 CUSTOMER_HAS_OPEN_DEBT while a confirmed sale is owed; nothing changes', async () => {
      const b = await branch('Deuda');
      const c = await customer(b, 'Audit Cliente 1');
      const owed = await sale(b, c, 3900);

      const res = await request(server())
        .delete(`/customers/${c}`)
        .set(auth(b.admin))
        .expect(409);

      expect(res.body).toMatchObject({
        statusCode: 409,
        error: 'CUSTOMER_HAS_OPEN_DEBT',
      });
      expect(typeof res.body.message).toBe('string');
      expect(await prisma.customer.count({ where: { id: c } })).toBe(1);
      expect(
        await prisma.sale.findUnique({
          where: { id: owed },
          select: { customerId: true, openDebtCents: true },
        }),
      ).toEqual({ customerId: c, openDebtCents: 3900 });
    });

    it('DELETE still works when every sale is paid or canceled (sales keep as before)', async () => {
      const b = await branch('Pagado');
      const c = await customer(b, 'Sin deuda');
      await sale(b, c, 0);
      await sale(b, c, 5000, 'CANCELED');

      await request(server())
        .delete(`/customers/${c}`)
        .set(auth(b.admin))
        .expect(204);
      expect(await prisma.customer.count({ where: { id: c } })).toBe(0);
    });

    it('archive hides the customer from GET /customers and the default listing; restore brings it back; debt untouched', async () => {
      const b = await branch('Archivo');
      const c = await customer(b, 'Héctor', { lastName: 'Domínguez' });
      const other = await customer(b, 'Irene');
      const owed = await sale(b, c, 3900);

      const archived = await request(server())
        .post(`/customers/${c}/archive`)
        .set(auth(b.admin))
        .expect(200);
      expect(archived.body).toMatchObject({
        id: c,
        archivedBy: b.admin.userId,
      });
      expect(Number.isNaN(Date.parse(archived.body.archivedAt))).toBe(false);

      // Archiving twice keeps the first stamp.
      const again = await request(server())
        .post(`/customers/${c}/archive`)
        .set(auth(b.admin))
        .expect(200);
      expect(again.body.archivedAt).toBe(archived.body.archivedAt);

      const legacy = await request(server())
        .get('/customers')
        .set(auth(b.admin))
        .expect(200);
      expect(legacy.body.map((r: { id: string }) => r.id)).toEqual([other]);
      const searched = await request(server())
        .get('/customers')
        .query({ search: 'hector' })
        .set(auth(b.admin))
        .expect(200);
      expect(searched.body).toEqual([]);

      const byDefault = await listing(b.admin).expect(200);
      expect(ids(byDefault)).toEqual([other]);
      expect(byDefault.body.pagination.total).toBe(1);
      expect(byDefault.body.filterSummary.openDebtCents).toBe(0);

      const only = await listing(b.admin, { archived: 'only' }).expect(200);
      expect(ids(only)).toEqual([c]);
      expect(only.body.data[0]).toMatchObject({
        archivedAt: archived.body.archivedAt,
        metrics: { openDebtCents: 3900 },
      });
      const all = await listing(b.admin, { archived: 'include' }).expect(200);
      expect(ids(all)).toEqual([c, other].sort());
      expect(
        all.body.data.find((r: { id: string }) => r.id === other).archivedAt,
      ).toBeNull();

      // The detail still opens (sale links, statements) and says it is archived.
      const detail = await request(server())
        .get(`/customers/${c}`)
        .set(auth(b.admin))
        .expect(200);
      expect(detail.body.archivedAt).toBe(archived.body.archivedAt);
      expect(
        await prisma.sale.findUnique({
          where: { id: owed },
          select: { customerId: true, openDebtCents: true },
        }),
      ).toEqual({ customerId: c, openDebtCents: 3900 });

      const restored = await request(server())
        .post(`/customers/${c}/restore`)
        .set(auth(b.admin))
        .expect(200);
      expect(restored.body).toMatchObject({
        archivedAt: null,
        archivedBy: null,
      });
      expect(ids(await listing(b.admin).expect(200))).toEqual(
        [c, other].sort(),
      );
    });

    it('archive/restore need update:Customer (403), 404 for another branch customer, 400 on a bad id', async () => {
      const b = await branch('Permisos');
      const foreign = await branch('Permisos B');
      const c = await customer(b, 'Rosa');
      const f = await customer(foreign, 'Ajena');

      for (const action of ['archive', 'restore']) {
        await request(server())
          .post(`/customers/${c}/${action}`)
          .set(auth(b.seller))
          .expect(403);
        await request(server())
          .post(`/customers/${f}/${action}`)
          .set(auth(b.admin))
          .expect(404);
        await request(server())
          .post(`/customers/no-es-uuid/${action}`)
          .set(auth(b.admin))
          .expect(400);
      }
      expect(
        await prisma.customer.findUnique({
          where: { id: c },
          select: { archivedAt: true },
        }),
      ).toEqual({ archivedAt: null });
    });

    it('rejects an unknown archived filter value', async () => {
      const b = await branch('Filtro');
      await listing(b.admin, { archived: 'yes' }).expect(400);
    });
  });

  // ─────────────────────────────── D26 ───────────────────────────────

  describe('D26 — address references, carrier phone, label', () => {
    it('POST and PATCH persist and return the three fields; GET returns them', async () => {
      const b = await branch('Direcciones');
      const c = await customer(b, 'Rosa');

      const created = await request(server())
        .post(`/customers/${c}/addresses`)
        .set(auth(b.admin))
        .send({
          street: 'Av. Coyoacán 1435',
          zipCode: '03100',
          visualReferences: ' Portón verde junto a la farmacia ',
          carrierPhone: '55 9911 2201',
          label: 'Casa',
        })
        .expect(201);
      expect(created.body).toMatchObject({
        visualReferences: 'Portón verde junto a la farmacia',
        carrierPhone: '55 9911 2201',
        label: 'Casa',
      });

      const patched = await request(server())
        .patch(`/customers/${c}/addresses/${created.body.id}`)
        .set(auth(b.admin))
        .send({ label: 'Trabajo', carrierPhone: null })
        .expect(200);
      expect(patched.body).toMatchObject({
        visualReferences: 'Portón verde junto a la farmacia',
        carrierPhone: null,
        label: 'Trabajo',
      });

      const list = await request(server())
        .get(`/customers/${c}/addresses`)
        .set(auth(b.admin))
        .expect(200);
      expect(list.body[0]).toMatchObject({ label: 'Trabajo' });
    });
  });

  // ─────────────────────────────── CLIENTES-05 ───────────────────────────────

  describe('CLIENTES-05 — accent-insensitive search, phone as displayed', () => {
    it('finds names without accents and the phone written as the list shows it, same as GET /customers', async () => {
      const b = await branch('Buscar');
      const hector = await customer(b, 'Héctor', { lastName: 'Domínguez' });
      const irene = await customer(b, 'Irene', {
        lastName: 'Domínguez Ochoa',
        phoneCountryCode: '52',
        phone: '5512349901',
      });
      const pena = await customer(b, 'ÁNGELA', {
        lastName: 'Peña',
        email: 'angela@mail.test',
      });
      await customer(b, 'Otro', {
        phoneCountryCode: '52',
        phone: '5599112201',
      });

      const cases: Array<[string, string[]]> = [
        ['Hector Dominguez', [hector]],
        ['héctor domínguez', [hector]],
        ['dominguez', [hector, irene]],
        ['DOMÍNGUEZ', [hector, irene]],
        ['angela pena', [pena]],
        ['+52 55 1234 9901', [irene]],
        ['52 55 1234 9901', [irene]],
        ['5512349901', [irene]],
        ['55 1234 9901', [irene]],
        ['1234 9901', [irene]],
        ['(55) 1234-9901', [irene]],
      ];
      for (const [term, expected] of cases) {
        const res = await listing(b.admin, { search: term }).expect(200);
        expect([term, ids(res)]).toEqual([term, [...expected].sort()]);
        const legacy = await request(server())
          .get('/customers')
          .query({ search: term })
          .set(auth(b.admin))
          .expect(200);
        expect([
          term,
          legacy.body.map((r: { id: string }) => r.id).sort(),
        ]).toEqual([term, [...expected].sort()]);
      }
    });
  });
});
