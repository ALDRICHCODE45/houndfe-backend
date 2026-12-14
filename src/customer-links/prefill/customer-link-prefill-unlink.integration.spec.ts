/**
 * linked-customers / T6 (S5, S7, S8, doc 76 §5.3, §5.5) against REAL
 * PostgreSQL with the real JWT → tenant → CASL guard chain and real
 * branches:
 *   - Centro: session branch (read/update:Customer, no phone permission);
 *   - Norte: member with read:Customer + read:CustomerPhone;
 *   - Sur: member with read:Customer only (phone redacted there);
 *   - Oeste: member without read:Customer (403).
 * `GET /customers/:id/linked/:tenantId/prefill` returns the other branch's
 * values field by field, its addresses and its ACTIVE pets, never money;
 * `DELETE /customers/:id/link` dissolves a 2-member group and keeps the other
 * two linked in a 3-member one, with the UNLINK audit row.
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
import { CustomerLinkUnlinkModule } from '../unlink/customer-link-unlink.module';
import { CustomerLinkPrefillModule } from './customer-link-prefill.module';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

describeIfDb(
  'linked customer prefill + unlink (PostgreSQL, linked-customers T6)',
  () => {
    const prisma = worldPrisma();
    const world = new ZoneWorld();
    const groupIds: string[] = [];
    const actors: string[] = [];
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
                JWT_REFRESH_SECRET: 'linked-customers-t6-refresh',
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
          CustomerLinkPrefillModule,
          CustomerLinkUnlinkModule,
        ],
      });
    });

    afterEach(async () => {
      // Audit rows restrict deleting their tenants / actors.
      await prisma.customerLinkEvent.deleteMany({
        where: { actorId: { in: actors } },
      });
      await prisma.customerLinkGroup.deleteMany({
        where: { id: { in: groupIds } },
      });
      await world.cleanup();
      groupIds.length = 0;
      actors.length = 0;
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
        data: { tenantId, name: `linked-customers-t6-${randomUUID()}` },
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
      data: { firstName?: string; email?: string; comments?: string } = {},
    ) =>
      prisma.customer.create({
        data: {
          tenantId,
          firstName: data.firstName ?? 'Roberto',
          lastName: 'Pérez',
          phoneCountryCode: '52',
          phone: '5512345678',
          email: data.email ?? 'roberto@mail.mx',
          comments: data.comments ?? null,
          rfc: 'PEPR800101AAA',
          billingCity: 'Monterrey',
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
      const oeste = await world.tenant('Oeste');
      const person = await world.member(centro, 'Ana Vínculos T6', [
        'Customer:read',
        'Customer:update',
      ]);
      actors.push(person.userId);
      await alsoMemberOf(person.userId, norte, [
        'Customer:read',
        'CustomerPhone:read',
      ]);
      await alsoMemberOf(person.userId, sur, ['Customer:read']);
      await alsoMemberOf(person.userId, oeste, ['Product:read']);
      return { centro, norte, sur, oeste, person };
    }

    describe('GET /customers/:id/linked/:tenantId/prefill', () => {
      it('returns the other branch values field by field, its addresses and only its active pets; phone per branch; never money', async () => {
        const { centro, norte, sur, oeste, person } = await seed();
        const cc = await customer(centro, { email: 'otro@mail.mx' });
        const cn = await customer(norte, {
          email: 'roberto@norte.mx',
          comments: 'Cliente de Norte',
        });
        const cs = await customer(sur);
        const co = await customer(oeste);
        await group([
          { tenantId: centro, id: cc.id },
          { tenantId: norte, id: cn.id },
          { tenantId: sur, id: cs.id },
          { tenantId: oeste, id: co.id },
        ]);
        const address = await prisma.customerAddress.create({
          data: {
            tenantId: norte,
            customerId: cn.id,
            street: 'Hidalgo',
            exteriorNumber: '5',
            city: 'Monterrey',
            label: 'Casa',
          },
        });
        const pet = await prisma.customerPet.create({
          data: {
            tenantId: norte,
            customerId: cn.id,
            name: 'Firulais',
            nameKey: 'firulais',
            species: 'DOG',
            birthDate: new Date('2020-05-01T00:00:00Z'),
            birthDatePrecision: 'MONTH',
            createdVia: 'POS',
          },
        });
        await prisma.customerPet.create({
          data: {
            tenantId: norte,
            customerId: cn.id,
            name: 'Viejo',
            nameKey: 'viejo',
            species: 'CAT',
            status: 'ARCHIVED',
            archivedAt: new Date(),
            createdVia: 'POS',
          },
        });
        // Centro's own address is never returned.
        await prisma.customerAddress.create({
          data: { tenantId: centro, customerId: cc.id, street: 'Propia' },
        });
        const auth = { Authorization: `Bearer ${person.token}` };

        const res = await request(server())
          .get(`/customers/${cc.id}/linked/${norte}/prefill`)
          .set(auth);

        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        const body = res.body as {
          fields: Record<string, unknown>;
          addresses: Array<Record<string, unknown>>;
          pets: Array<Record<string, unknown>>;
        };
        expect(body.fields).toMatchObject({
          firstName: { value: 'Roberto' },
          lastName: { value: 'Pérez' },
          phone: { value: { phoneCountryCode: '52', phone: '5512345678' } },
          email: { value: 'roberto@norte.mx' },
          rfc: { value: 'PEPR800101AAA' },
          comments: { value: 'Cliente de Norte' },
          globalPriceListId: { value: null },
        });
        expect(
          (body.fields.billingAddress as { value: Record<string, unknown> })
            .value,
        ).toMatchObject({ billingCity: 'Monterrey' });
        expect(body.addresses).toEqual([
          expect.objectContaining({
            id: address.id,
            street: 'Hidalgo',
            exteriorNumber: '5',
            city: 'Monterrey',
            label: 'Casa',
          }),
        ]);
        expect(body.pets).toEqual([
          expect.objectContaining({
            id: pet.id,
            name: 'Firulais',
            species: 'DOG',
            birthDate: '2020-05-01',
            birthDatePrecision: 'MONTH',
          }),
        ]);
        const json = JSON.stringify(body);
        for (const forbidden of [
          'credit',
          'Credit',
          'isTrusted',
          'archived',
          'Viejo',
          'Propia',
        ]) {
          expect(json).not.toContain(forbidden);
        }

        // Sur: read:Customer but no phone there → redacted.
        const sures = await request(server())
          .get(`/customers/${cc.id}/linked/${sur}/prefill`)
          .set(auth);
        expect(sures.status).toBe(200);
        expect((sures.body as typeof body).fields.phone).toEqual({
          redacted: true,
        });
        expect(JSON.stringify(sures.body)).not.toContain('5512345678');

        // Oeste: member without read:Customer → 403.
        const oestes = await request(server())
          .get(`/customers/${cc.id}/linked/${oeste}/prefill`)
          .set(auth);
        expect(oestes.status).toBe(403);
      });

      it('404 for a customer of another branch and CUSTOMER_NOT_LINKED without a real group or a member there', async () => {
        const { centro, norte, sur, person } = await seed();
        const cc = await customer(centro);
        const cn = await customer(norte);
        const lonely = await customer(centro, { firstName: 'Solo' });
        await group([
          { tenantId: centro, id: cc.id },
          { tenantId: norte, id: cn.id },
        ]);
        await group([{ tenantId: centro, id: lonely.id }]);
        const auth = { Authorization: `Bearer ${person.token}` };
        const prefill = (id: string, tenantId: string) =>
          request(server())
            .get(`/customers/${id}/linked/${tenantId}/prefill`)
            .set(auth);

        // Norte's customer is not of the session branch.
        const foreign = await prefill(cn.id, norte);
        expect(foreign.status).toBe(404);
        expect(foreign.body).not.toMatchObject({ code: 'CUSTOMER_NOT_LINKED' });

        for (const [id, tenantId] of [
          [lonely.id, norte],
          [cc.id, sur],
          [cc.id, centro],
        ]) {
          const res = await prefill(id, tenantId);
          expect(res.status).toBe(404);
          expect(res.body).toMatchObject({ code: 'CUSTOMER_NOT_LINKED' });
        }
      });
    });

    describe('DELETE /customers/:id/link', () => {
      it('unlinking one of two dissolves the group and audits UNLINK', async () => {
        const { centro, norte, person } = await seed();
        const cc = await customer(centro);
        const cn = await customer(norte);
        const groupId = await group([
          { tenantId: centro, id: cc.id },
          { tenantId: norte, id: cn.id },
        ]);
        const auth = { Authorization: `Bearer ${person.token}` };

        const res = await request(server())
          .delete(`/customers/${cc.id}/link`)
          .set(auth);

        expect(res.status).toBe(204);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(
          await prisma.customerLinkGroup.findUnique({ where: { id: groupId } }),
        ).toBeNull();
        expect(
          await prisma.customerLinkMember.count({
            where: { customerId: { in: [cc.id, cn.id] } },
          }),
        ).toBe(0);
        // Written before the dissolve, which nulls its groupId.
        expect(
          await prisma.customerLinkEvent.findFirstOrThrow({
            where: { actorId: person.userId, op: 'UNLINK' },
          }),
        ).toMatchObject({
          groupId: null,
          sourceTenantId: centro,
          targetTenantId: centro,
          sourceCustomerId: cc.id,
          targetCustomerId: cc.id,
          status: 'UNLINKED',
          fields: [],
        });
        // No customer field is touched.
        expect(
          await prisma.customer.findUniqueOrThrow({ where: { id: cc.id } }),
        ).toMatchObject({
          firstName: 'Roberto',
          storeCreditBalanceCents: 1234,
        });

        // Nothing left to unlink.
        const again = await request(server())
          .delete(`/customers/${cc.id}/link`)
          .set(auth);
        expect(again.status).toBe(404);
        expect(again.body).toMatchObject({ code: 'CUSTOMER_NOT_LINKED' });
      });

      it('unlinking one of three keeps the other two linked', async () => {
        const { centro, norte, sur, person } = await seed();
        const cc = await customer(centro);
        const cn = await customer(norte);
        const cs = await customer(sur);
        const groupId = await group([
          { tenantId: centro, id: cc.id },
          { tenantId: norte, id: cn.id },
          { tenantId: sur, id: cs.id },
        ]);

        const res = await request(server())
          .delete(`/customers/${cc.id}/link`)
          .set({ Authorization: `Bearer ${person.token}` });

        expect(res.status).toBe(204);
        const members = await prisma.customerLinkMember.findMany({
          where: { groupId },
          select: { tenantId: true, customerId: true },
        });
        expect(members).toHaveLength(2);
        expect(members).toEqual(
          expect.arrayContaining([
            { tenantId: norte, customerId: cn.id },
            { tenantId: sur, customerId: cs.id },
          ]),
        );
        expect(
          await prisma.customerLinkEvent.findFirstOrThrow({
            where: { actorId: person.userId, op: 'UNLINK' },
          }),
        ).toMatchObject({ groupId, sourceCustomerId: cc.id });
      });

      it('403 without update:Customer in the session branch; 404 for another branch customer or no real group', async () => {
        const { centro, norte, person } = await seed();
        const reader = await world.member(centro, 'Solo lectura', [
          'Customer:read',
        ]);
        const cc = await customer(centro);
        const cn = await customer(norte);
        const lonely = await customer(centro, { firstName: 'Solo' });
        const groupId = await group([
          { tenantId: centro, id: cc.id },
          { tenantId: norte, id: cn.id },
        ]);
        await group([{ tenantId: centro, id: lonely.id }]);

        const forbidden = await request(server())
          .delete(`/customers/${cc.id}/link`)
          .set({ Authorization: `Bearer ${reader.token}` });
        expect(forbidden.status).toBe(403);

        const auth = { Authorization: `Bearer ${person.token}` };
        const foreign = await request(server())
          .delete(`/customers/${cn.id}/link`)
          .set(auth);
        expect(foreign.status).toBe(404);
        expect(foreign.body).not.toMatchObject({
          code: 'CUSTOMER_NOT_LINKED',
        });

        const single = await request(server())
          .delete(`/customers/${lonely.id}/link`)
          .set(auth);
        expect(single.status).toBe(404);
        expect(single.body).toMatchObject({ code: 'CUSTOMER_NOT_LINKED' });

        expect(
          await prisma.customerLinkMember.count({ where: { groupId } }),
        ).toBe(2);
        expect(
          await prisma.customerLinkEvent.count({
            where: { actorId: { in: [person.userId, reader.userId] } },
          }),
        ).toBe(0);
      });
    });
  },
);
