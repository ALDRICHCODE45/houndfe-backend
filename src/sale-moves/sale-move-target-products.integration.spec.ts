/**
 * move-sale / L14 (doc 79 §3.1) — GET /sales/:id/move/target-products
 * («Vincular con uno existente») against REAL PostgreSQL with the real
 * JWT → tenant → CASL guard chain:
 *
 *   - Centro (origin, the session): the sale; Ana has move:Sale; Centro's own
 *     «Croquetas 2kg» (same name / SKU as the target's) is never returned.
 *   - Norte (target): Ana with read:Product. Croquetas 2kg ×2 (same name: the
 *     id breaks the tie; one linked to Centro's), Croquetas 4kg (negative
 *     stock), Croquetas sin stock (useStock false → stock null), archived /
 *     lot-tracked / bulk Croquetas (never rows), Collar with variants M and
 *     Rojo (variant rows only), Champú Perro (accent fold).
 *   - Sur (third branch): Ana with read:Product; its Croquetas are never
 *     returned when the target is Norte.
 *   - Oeste: Ana is not a member. Beto: move:Sale in Centro, member of Norte
 *     WITHOUT read:Product. Caro: read:Sale only in Centro (no move:Sale).
 *
 * The rows are read-only here: one seed for the whole file.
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
} from '../delivery-zones/test-support/delivery-zone-world';
import type { TargetProductsPage } from './domain/move-target-search';
import { SaleMovesModule } from './sale-moves.module';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

describeIfDb(
  'move sale — target products search (PostgreSQL, move-sale L14)',
  () => {
    const prisma = worldPrisma();
    const world = new ZoneWorld();
    const groups: string[] = [];
    let app: INestApplication;
    const server = () => app.getHttpServer() as App;
    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

    async function alsoMemberOf(
      userId: string,
      tenantId: string,
      grants: string[],
    ) {
      const role = await prisma.role.create({
        data: { tenantId, name: `move-search-${randomUUID()}` },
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

    let s: Awaited<ReturnType<typeof seed>>;

    async function seed() {
      const centro = await world.tenant('Centro');
      const norte = await world.tenant('Norte');
      const sur = await world.tenant('Sur');
      const oeste = await world.tenant('Oeste');
      const ana = await world.member(centro, 'Ana', ['Sale:move']);
      await alsoMemberOf(ana.userId, norte, ['Product:read']);
      await alsoMemberOf(ana.userId, sur, ['Product:read']);
      const beto = await world.member(centro, 'Beto', ['Sale:move']);
      await alsoMemberOf(beto.userId, norte, ['Sale:move', 'Sale:read']);
      const caro = await world.member(centro, 'Caro', ['Sale:read']);
      await alsoMemberOf(caro.userId, norte, ['Product:read']);

      const product = (tenantId: string, data: Record<string, unknown>) =>
        prisma.product.create({
          data: { tenantId, name: 'x', ...data } as never,
        });

      const centroCroq = await product(centro, {
        name: 'Croquetas 2kg',
        sku: 'CRO-2',
        quantity: 9,
      });
      const surCroq = await product(sur, {
        name: 'Croquetas 2kg',
        sku: 'CRO-2',
        quantity: 9,
      });
      const croq2 = await product(norte, {
        name: 'Croquetas 2kg',
        sku: 'CRO-2',
        barcode: '7501000000001',
        quantity: 3,
      });
      const croq2b = await product(norte, {
        name: 'Croquetas 2kg',
        sku: 'CRO-2B',
        quantity: 1,
      });
      const croq4 = await product(norte, {
        name: 'Croquetas 4kg',
        sku: 'cro-4',
        quantity: -2,
      });
      const croqNoStock = await product(norte, {
        name: 'Croquetas sin stock',
        useStock: false,
        quantity: 7,
      });
      const excluded = [
        await product(norte, {
          name: 'Croquetas vieja',
          archivedAt: new Date(),
        }),
        await product(norte, {
          name: 'Croquetas lote',
          useLotsAndExpirations: true,
        }),
        await product(norte, {
          name: 'Croquetas granel',
          soldInBulk: true,
          quantityScale: 1000,
        }),
      ];
      const collar = await product(norte, {
        name: 'Collar',
        hasVariants: true,
      });
      const collarM = await prisma.variant.create({
        data: {
          tenantId: norte,
          productId: collar.id,
          name: 'M',
          sku: 'COL-M',
          quantity: 5,
        },
      });
      const collarRojo = await prisma.variant.create({
        data: {
          tenantId: norte,
          productId: collar.id,
          name: 'Rojo',
          barcode: '999123456',
          quantity: 0,
        },
      });
      const champu = await product(norte, {
        name: 'Champú Perro',
        quantity: 2,
      });

      // Norte's first Croquetas 2kg is already linked (to Centro's).
      const g = await prisma.productLinkGroup.create({ data: {} });
      groups.push(g.id);
      for (const [tenantId, productId] of [
        [centro, centroCroq.id],
        [norte, croq2.id],
      ])
        await prisma.productLinkMember.create({
          data: { groupId: g.id, tenantId, productId, origin: 'COPY' },
        });

      const sale = await prisma.sale.create({
        data: {
          tenantId: centro,
          userId: ana.userId,
          status: 'CONFIRMED',
          folio: 'A-202612-000010',
          totalCents: 100,
          paidCents: 100,
          debtCents: 0,
          paymentStatus: 'PAID',
          confirmedAt: new Date(),
        },
      });
      const norteSale = await prisma.sale.create({
        data: { tenantId: norte, userId: ana.userId, status: 'DRAFT' },
      });
      return {
        centro,
        norte,
        sur,
        oeste,
        ana,
        beto,
        caro,
        centroCroq,
        surCroq,
        croq2,
        croq2b,
        croq4,
        croqNoStock,
        excluded,
        collar,
        collarM,
        collarRojo,
        champu,
        sale,
        norteSale,
      };
    }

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
                JWT_REFRESH_SECRET: 'move-sale-search-refresh',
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
          SaleMovesModule,
        ],
      });
      s = await seed();
    });

    afterAll(async () => {
      await prisma.productLinkGroup.deleteMany({
        where: { id: { in: groups } },
      });
      await world.cleanup();
      await app?.close();
      await disconnectWorldPrisma();
    });

    const search = (
      query: Record<string, string>,
      token = s.ana.token,
      saleId = s.sale.id,
    ) =>
      request(server())
        .get(`/sales/${saleId}/move/target-products`)
        .query({ targetTenantId: s.norte, ...query })
        .set(auth(token));
    const page = (res: { body: unknown }) => res.body as TargetProductsPage;
    const keys = (p: TargetProductsPage) =>
      p.items.map((i) => i.variantId ?? i.productId);

    it('only eligible rows of the TARGET, in (name, id) order, with linked and stock; never the origin or a third branch', async () => {
      const res = await search({ q: 'croq' });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const [first2kg, second2kg] = [s.croq2, s.croq2b].sort((a, b) =>
        a.id < b.id ? -1 : 1,
      );
      expect(page(res)).toEqual({
        items: [
          {
            productId: first2kg.id,
            name: 'Croquetas 2kg',
            variantId: null,
            variantName: null,
            sku: first2kg.sku,
            barcode: first2kg.barcode,
            linked: first2kg.id === s.croq2.id,
            stock: first2kg.quantity,
          },
          {
            productId: second2kg.id,
            name: 'Croquetas 2kg',
            variantId: null,
            variantName: null,
            sku: second2kg.sku,
            barcode: second2kg.barcode,
            linked: second2kg.id === s.croq2.id,
            stock: second2kg.quantity,
          },
          expect.objectContaining({
            productId: s.croq4.id,
            linked: false,
            stock: -2,
          }),
          expect.objectContaining({
            productId: s.croqNoStock.id,
            stock: null,
          }),
        ],
        nextCursor: null,
      });
      const ids = keys(page(res));
      for (const other of [s.centroCroq, s.surCroq, ...s.excluded])
        expect(ids).not.toContain(other.id);
      // Every row belongs to the target.
      expect(
        await prisma.product.count({
          where: { id: { in: ids }, tenantId: { not: s.norte } },
        }),
      ).toBe(0);
    });

    it('matches name, variant name, SKU and barcode case- and accent-insensitively; a product with variants lists its variants only', async () => {
      const byCode = page(await search({ q: 'col-m' }));
      expect(byCode.items).toEqual([
        {
          productId: s.collar.id,
          name: 'Collar',
          variantId: s.collarM.id,
          variantName: 'M',
          sku: 'COL-M',
          barcode: null,
          linked: false,
          stock: 5,
        },
      ]);
      expect(keys(page(await search({ q: 'ROJO' })))).toEqual([
        s.collarRojo.id,
      ]);
      expect(keys(page(await search({ q: '91234' })))).toEqual([
        s.collarRojo.id,
      ]);
      expect(keys(page(await search({ q: 'collar' })))).toEqual([
        s.collarM.id,
        s.collarRojo.id,
      ]);
      expect(keys(page(await search({ q: 'CHAMPU' })))).toEqual([s.champu.id]);
      expect(keys(page(await search({ q: '7501000000001' })))).toEqual([
        s.croq2.id,
      ]);
      // LIKE wildcards are literal.
      expect(page(await search({ q: '%' })).items).toEqual([]);
      expect(page(await search({ q: 'nada-asi' }))).toEqual({
        items: [],
        nextCursor: null,
      });
    });

    it('pages by cursor: every row once, in order, nextCursor null at the end', async () => {
      const full = keys(page(await search({ q: 'croq' })));
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res = await search({
          q: 'croq',
          limit: '1',
          ...(cursor ? { cursor } : {}),
        });
        expect(res.status).toBe(200);
        const p = page(res);
        expect(p.items.length).toBeLessThanOrEqual(1);
        seen.push(...keys(p));
        cursor = p.nextCursor;
        pages += 1;
      } while (cursor && pages < 10);
      expect(seen).toEqual(full);
      const two = page(await search({ q: 'croq', limit: '2' }));
      expect(two.items).toHaveLength(2);
      expect(two.nextCursor).toEqual(expect.any(String));
    });

    it('400 INVALID_ARGUMENT for a blank q, a limit outside 1–50 or a bad cursor; 400 SAME_BRANCH; 400 without a target', async () => {
      for (const query of <Record<string, string>[]>[
        { q: '   ' },
        {},
        { q: 'a', limit: '51' },
        { q: 'a', limit: '0' },
        { q: 'a', cursor: 'not-a-cursor' },
      ]) {
        const res = await search(query);
        expect([res.status, (res.body as { code: string }).code]).toEqual([
          400,
          'INVALID_ARGUMENT',
        ]);
      }
      const same = await search({ q: 'a', targetTenantId: s.centro });
      expect([same.status, (same.body as { code: string }).code]).toEqual([
        400,
        'SAME_BRANCH',
      ]);
      const none = await request(server())
        .get(`/sales/${s.sale.id}/move/target-products`)
        .query({ q: 'a' })
        .set(auth(s.ana.token));
      expect(none.status).toBe(400);
    });

    it('404 SALE_NOT_FOUND for a sale outside the session branch', async () => {
      for (const saleId of [s.norteSale.id, randomUUID()]) {
        const res = await search({ q: 'croq' }, s.ana.token, saleId);
        expect([res.status, (res.body as { code: string }).code]).toEqual([
          404,
          'SALE_NOT_FOUND',
        ]);
      }
    });

    it('403: not a member of the target, no read:Product there, no move:Sale in the origin', async () => {
      const outsider = await search({ q: 'croq', targetTenantId: s.oeste });
      expect([
        outsider.status,
        (outsider.body as { code: string }).code,
      ]).toEqual([403, 'NOT_A_MEMBER']);
      const unknown = await search({
        q: 'croq',
        targetTenantId: randomUUID(),
      });
      expect([unknown.status, (unknown.body as { code: string }).code]).toEqual(
        [403, 'NOT_A_MEMBER'],
      );
      const noRead = await search({ q: 'croq' }, s.beto.token);
      expect([noRead.status, (noRead.body as { code: string }).code]).toEqual([
        403,
        'NO_PERMISSION',
      ]);
      const noMove = await search({ q: 'croq' }, s.caro.token);
      expect(noMove.status).toBe(403);
      expect(JSON.stringify(noMove.body)).not.toContain('Croquetas');
    });

    it('403 TARGET_INACTIVE for an inactive target branch', async () => {
      await prisma.tenant.update({
        where: { id: s.sur },
        data: { isActive: false },
      });
      try {
        const res = await search({ q: 'croq', targetTenantId: s.sur });
        expect([res.status, (res.body as { code: string }).code]).toEqual([
          403,
          'TARGET_INACTIVE',
        ]);
      } finally {
        await prisma.tenant.update({
          where: { id: s.sur },
          data: { isActive: true },
        });
      }
    });

    it('with Sur as the target: only Sur rows (never Norte or Centro)', async () => {
      const res = await search({ q: 'croq', targetTenantId: s.sur });
      expect(res.status).toBe(200);
      expect(keys(page(res))).toEqual([s.surCroq.id]);
    });
  },
);
