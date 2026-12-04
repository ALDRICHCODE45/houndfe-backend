/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- supertest bodies are untyped JSON */
/**
 * pos-manager-approval / T4 (S6) — GET /sales/pos-catalog `inStock` filter and
 * `categoryCounts`, against REAL PostgreSQL with the real JWT → tenant → CASL
 * guard chain and the production route.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BackordersModule } from '../backorders/backorders.module';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../delivery-zones/test-support/delivery-zone-world';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

describeIfDb(
  'GET /sales/pos-catalog inStock + categoryCounts (PostgreSQL)',
  () => {
    const prisma = worldPrisma();
    const world = new ZoneWorld();
    const suffix = randomUUID().slice(0, 8);
    const categoryIds: string[] = [];
    let app: INestApplication;
    let alimentos: string;
    let juguetes: string;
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
                JWT_REFRESH_SECRET: 'pos-catalog-filters-refresh',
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
          BackordersModule,
        ],
      });
      // Categories are global rows (unique name): suffix them, delete them after.
      alimentos = (
        await prisma.category.create({
          data: { name: `Alimentos ${suffix}` },
        })
      ).id;
      juguetes = (
        await prisma.category.create({ data: { name: `Juguetes ${suffix}` } })
      ).id;
      categoryIds.push(alimentos, juguetes);
    });

    afterEach(async () => {
      await world.cleanup();
    });

    afterAll(async () => {
      await world.cleanup();
      await prisma.category.deleteMany({ where: { id: { in: categoryIds } } });
      await app?.close();
      await disconnectWorldPrisma();
    });

    async function tenant(name: string) {
      const tenantId = await world.tenant(name);
      const member = await world.member(tenantId, `Cajero ${name}`, [
        'Sale:read',
      ]);
      return { tenantId, member };
    }

    async function product(
      tenantId: string,
      data: {
        name: string;
        categoryId?: string | null;
        quantity?: number;
        useStock?: boolean;
        sellInPos?: boolean;
        variants?: number[];
      },
    ) {
      const id = randomUUID();
      const variants = data.variants ?? [];
      await prisma.product.create({
        data: {
          id,
          tenantId,
          name: data.name,
          categoryId: data.categoryId ?? null,
          quantity: data.quantity ?? 0,
          useStock: data.useStock ?? true,
          sellInPos: data.sellInPos ?? true,
          hasVariants: variants.length > 0,
        },
      });
      const variantIds: string[] = [];
      for (const [index, quantity] of variants.entries()) {
        const variantId = randomUUID();
        await prisma.variant.create({
          data: {
            id: variantId,
            tenantId,
            productId: id,
            name: `V${index}-${quantity}`,
            quantity,
          },
        });
        variantIds.push(variantId);
      }
      return { id, variantIds };
    }

    /**
     * Tenant A: 6 "Croqueta" POS products (3 in stock + 1 untracked), a hidden
     * (sellInPos=false) and a non-matching product; tenant B: one in-stock
     * "Croqueta" in Alimentos.
     */
    async function scene() {
      const a = await tenant('Centro');
      const b = await tenant('Norte');
      const p = {
        alfa: await product(a.tenantId, {
          name: 'Croqueta Alfa',
          categoryId: alimentos,
          quantity: 5,
        }),
        beta: await product(a.tenantId, {
          name: 'Croqueta Beta',
          categoryId: alimentos,
          quantity: 0,
        }),
        pelota: await product(a.tenantId, {
          name: 'Croqueta Pelota',
          categoryId: juguetes,
          variants: [0, 3],
        }),
        hueso: await product(a.tenantId, {
          name: 'Croqueta Hueso',
          categoryId: juguetes,
          variants: [0, 0],
        }),
        suelta: await product(a.tenantId, {
          name: 'Croqueta Suelta',
          quantity: 2,
        }),
        servicio: await product(a.tenantId, {
          name: 'Croqueta Servicio',
          categoryId: alimentos,
          useStock: false,
          quantity: 0,
        }),
        oculta: await product(a.tenantId, {
          name: 'Croqueta Oculta',
          categoryId: alimentos,
          quantity: 9,
          sellInPos: false,
        }),
        otro: await product(a.tenantId, {
          name: 'Pelota Roja',
          categoryId: juguetes,
          quantity: 4,
        }),
        foranea: await product(b.tenantId, {
          name: 'Croqueta Foranea',
          categoryId: alimentos,
          quantity: 10,
        }),
      };
      return { a, b, p };
    }

    const get = (member: SeededMember, query: string) =>
      request(server())
        .get(`/sales/pos-catalog${query}`)
        .set('Authorization', `Bearer ${member.token}`);

    const names = (body: any) => body.items.map((item: any) => item.name);

    it('without inStock (absent or false) the listing is unchanged; counts honour the search', async () => {
      const { a } = await scene();

      for (const query of ['?q=Croqueta', '?q=Croqueta&inStock=false']) {
        const response = await get(a.member, query);
        expect(response.status).toBe(200);
        expect(names(response.body)).toEqual([
          'Croqueta Alfa',
          'Croqueta Beta',
          'Croqueta Hueso',
          'Croqueta Pelota',
          'Croqueta Servicio',
          'Croqueta Suelta',
        ]);
        expect(response.body.total).toBe(6);
        const pelota = response.body.items.find(
          (item: any) => item.name === 'Croqueta Pelota',
        );
        expect(pelota.variants).toHaveLength(2);
        expect(response.body.categoryCounts).toEqual([
          { categoryId: alimentos, name: `Alimentos ${suffix}`, count: 3 },
          { categoryId: juguetes, name: `Juguetes ${suffix}`, count: 2 },
        ]);
      }
    });

    it('inStock=true: only in-stock (or untracked) products, in-stock variants, total and counts consistent with the items', async () => {
      const { a, p } = await scene();

      const response = await get(a.member, '?q=Croqueta&inStock=true');

      expect(response.status).toBe(200);
      expect(names(response.body)).toEqual([
        'Croqueta Alfa',
        'Croqueta Pelota',
        'Croqueta Servicio',
        'Croqueta Suelta',
      ]);
      expect(response.body.total).toBe(4);
      const pelota = response.body.items.find(
        (item: any) => item.id === p.pelota.id,
      );
      expect(pelota.variants.map((v: any) => v.id)).toEqual([
        p.pelota.variantIds[1],
      ]);
      expect(pelota.variants[0].stock.availableToSell).toBe(3);
      expect(response.body.categoryCounts).toEqual([
        { categoryId: alimentos, name: `Alimentos ${suffix}`, count: 2 },
        { categoryId: juguetes, name: `Juguetes ${suffix}`, count: 1 },
      ]);
      // Counts = items per category (the uncategorized product is omitted).
      const byCategory = new Map<string, number>();
      for (const item of response.body.items) {
        if (!item.category) continue;
        byCategory.set(
          item.category.id,
          (byCategory.get(item.category.id) ?? 0) + 1,
        );
      }
      for (const row of response.body.categoryCounts) {
        expect(byCategory.get(row.categoryId)).toBe(row.count);
      }
    });

    it('selecting a category filters the items but not the counts', async () => {
      const { a, p } = await scene();

      const all = await get(a.member, '?q=Croqueta&inStock=true');
      const selected = await get(
        a.member,
        `?q=Croqueta&inStock=true&categoryId=${juguetes}`,
      );

      expect(selected.status).toBe(200);
      expect(selected.body.items.map((item: any) => item.id)).toEqual([
        p.pelota.id,
      ]);
      expect(selected.body.total).toBe(1);
      expect(selected.body.categoryCounts).toEqual(all.body.categoryCounts);
    });

    it('pagination reflects the filter', async () => {
      const { a } = await scene();

      const page = await get(a.member, '?q=Croqueta&inStock=true&limit=2');
      const next = await get(
        a.member,
        '?q=Croqueta&inStock=true&limit=2&offset=2',
      );

      expect(page.body.total).toBe(4);
      expect(names(page.body)).toEqual(['Croqueta Alfa', 'Croqueta Pelota']);
      expect(names(next.body)).toEqual([
        'Croqueta Servicio',
        'Croqueta Suelta',
      ]);
    });

    it("tenant isolation: items and counts only see the caller's tenant", async () => {
      const { b, p } = await scene();

      const response = await get(b.member, '?inStock=true');

      expect(response.status).toBe(200);
      expect(response.body.items.map((item: any) => item.id)).toEqual([
        p.foranea.id,
      ]);
      expect(response.body.total).toBe(1);
      expect(response.body.categoryCounts).toEqual([
        { categoryId: alimentos, name: `Alimentos ${suffix}`, count: 1 },
      ]);
    });

    it('an invalid inStock value is a 400', async () => {
      const { a } = await scene();

      const response = await get(a.member, '?inStock=yes');

      expect(response.status).toBe(400);
    });
  },
);
