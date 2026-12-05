/**
 * INTEGRATION SPEC: audit-fixes-backend U3 — public catalog on real
 * PostgreSQL (test DB, never dev).
 *
 * - D15 / PRODUCTOS-01 / CHATBOT-CATALOGO-04: a variant without its own price
 *   (no positive price in the default PUBLICO list) takes the parent
 *   product's price in the selected context, so a product with variants and
 *   a product price is listed, its detail offers every public variant, the
 *   cart prices it, the price sort uses it, and the chatbot reads it.
 *   A variant WITH its own price keeps it, and in another context it is
 *   still priced only by its own row in that list (no change).
 * - CHATBOT-CATALOGO-01: the store search matches every word, in any order,
 *   and a plural word also finds the singular.
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { ClsService } from 'nestjs-cls';
import { disconnectIntegrationPrisma } from '../../../test/integration/reset-db';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { ListPublicProductsUseCase } from '../application/use-cases/list-public-products.use-case';
import { GetPublicProductDetailUseCase } from '../application/use-cases/get-public-product-detail.use-case';
import { ValidatePublicCartUseCase } from '../application/use-cases/validate-public-cart.use-case';
import { PrismaPublicCatalogRepository } from './prisma-public-catalog.repository';

const describeIfDb =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL
    ? describe.skip
    : describe;

describeIfDb(
  'public catalog — variant price inheritance and word search (PostgreSQL)',
  () => {
    const tenantId = randomUUID();
    const slug = `pc-inh-${tenantId.slice(0, 8)}`;
    const tenant = { id: tenantId, slug, name: `PC INH ${slug}` };
    const publico = randomUUID();
    const mayoreo = randomUUID();
    let prisma: PrismaClient;
    let repo: PrismaPublicCatalogRepository;
    let list: ListPublicProductsUseCase;
    let detail: GetPublicProductDetailUseCase;
    let cart: ValidatePublicCartUseCase;
    const products = new Map<string, string>();
    const variants = new Map<string, string>();

    async function seed(
      name: string,
      opts: {
        prices: { publico?: number; mayoreo?: number };
        variants?: Array<{
          name: string;
          publico?: number;
          mayoreo?: number;
        }>;
      },
    ): Promise<void> {
      const productId = randomUUID();
      products.set(name, productId);
      await prisma.product.create({
        data: {
          id: productId,
          tenantId,
          name,
          sku: `pc-inh-${productId.slice(0, 8)}`,
          quantity: 10,
          hasVariants: Boolean(opts.variants),
        },
      });
      const rows: Partial<Record<'publico' | 'mayoreo', string>> = {};
      for (const [key, listId] of [
        ['publico', publico],
        ['mayoreo', mayoreo],
      ] as const) {
        const priceCents = opts.prices[key];
        if (priceCents === undefined) continue;
        const row = await prisma.priceList.create({
          data: { tenantId, productId, globalPriceListId: listId, priceCents },
        });
        rows[key] = row.id;
      }
      for (const v of opts.variants ?? []) {
        const variantId = randomUUID();
        variants.set(`${name}/${v.name}`, variantId);
        await prisma.variant.create({
          data: {
            id: variantId,
            tenantId,
            productId,
            name: v.name,
            option: 'Tamaño',
            value: v.name,
            quantity: 5,
          },
        });
        for (const key of ['publico', 'mayoreo'] as const) {
          const priceCents = v[key];
          const priceListId = rows[key];
          if (priceCents === undefined || priceListId === undefined) continue;
          await prisma.variantPrice.create({
            data: { tenantId, variantId, priceListId, priceCents },
          });
        }
      }
    }

    const pid = (name: string) => products.get(name) as string;
    const vid = (key: string) => variants.get(key) as string;

    async function context(priceListId?: string) {
      const resolved = await repo.resolveTenantCatalogContext(
        slug,
        priceListId,
      );
      if (!resolved) throw new Error('context');
      return resolved;
    }

    async function names(q?: string, priceListId?: string, sort = 'newest') {
      const result = await list.executeForContext({
        tenant,
        context: await context(priceListId),
        filters: {
          q,
          sort: sort as 'newest',
          page: 1,
          limit: 50,
        },
      });
      const byId = new Map([...products].map(([n, id]) => [id, n]));
      return result.items.map((item) => byId.get(item.id) ?? item.id);
    }

    beforeAll(async () => {
      prisma = new PrismaClient();
      await prisma.$connect();
      const cls = {
        get: (key: string) => {
          if (key === 'tenantId') return tenantId;
          if (key === 'isSuperAdmin') return false;
          return undefined;
        },
      } as unknown as ClsService<TenantClsStore>;
      const tenantPrisma = new TenantPrismaService(
        prisma as unknown as ConstructorParameters<
          typeof TenantPrismaService
        >[0],
        cls,
      );
      repo = new PrismaPublicCatalogRepository(
        prisma as unknown as ConstructorParameters<
          typeof PrismaPublicCatalogRepository
        >[0],
        tenantPrisma,
      );
      list = new ListPublicProductsUseCase(repo);
      detail = new GetPublicProductDetailUseCase(repo);
      cart = new ValidatePublicCartUseCase(repo);

      await prisma.tenant.create({
        data: {
          id: tenantId,
          name: tenant.name,
          slug,
          isActive: true,
          catalogPublished: true,
        },
      });
      await prisma.globalPriceList.create({
        data: { id: publico, name: `pc-inh-pub-${publico}`, isDefault: true },
      });
      await prisma.globalPriceList.create({
        data: { id: mayoreo, name: `pc-inh-may-${mayoreo}` },
      });
      await prisma.tenantCatalogPriceList.create({
        data: { tenantId, globalPriceListId: publico, isCatalogDefault: true },
      });
      await prisma.tenantCatalogPriceList.create({
        data: { tenantId, globalPriceListId: mayoreo, isCatalogDefault: false },
      });

      // Audit Producto 4 shape: product $120, Chico without price, Grande $150.
      await seed('Arnés Acolchado para Paseo', {
        prices: { publico: 12000, mayoreo: 10000 },
        variants: [{ name: 'Chico' }, { name: 'Grande', publico: 15000 }],
      });
      // Every variant without price: the whole product used to disappear.
      await seed('Collar Ajustable de Nailon', {
        prices: { publico: 20000 },
        variants: [{ name: 'S' }, { name: 'M', publico: 0 }],
      });
      // Own price only — no product price: unchanged (not eligible).
      await seed('Suéter sin precio de producto', {
        prices: {},
        variants: [{ name: 'Único', publico: 9000 }],
      });
      await seed('Croqueta Royal Canin Gastrointestinal para perro 2 kg', {
        prices: { publico: 50000 },
      });
      await seed('Croqueta Eukanuba Raza Grande Perro Adulto 15 kg', {
        prices: { publico: 90000 },
      });
      await seed('Croqueta Gato Senior', { prices: { publico: 40000 } });
    }, 60_000);

    afterAll(async () => {
      try {
        await prisma.variantPrice.deleteMany({ where: { tenantId } });
        await prisma.variant.deleteMany({ where: { tenantId } });
        await prisma.priceList.deleteMany({ where: { tenantId } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.tenantCatalogPriceList.deleteMany({ where: { tenantId } });
        await prisma.tenant.deleteMany({ where: { id: tenantId } });
        await prisma.globalPriceList.deleteMany({
          where: { id: { in: [publico, mayoreo] } },
        });
      } finally {
        await prisma.$disconnect();
        await disconnectIntegrationPrisma();
      }
    });

    describe('D15 — variant without own price inherits the product price', () => {
      it('lists products with variants that have a product price, from the cheapest effective variant price', async () => {
        const result = await list.executeForContext({
          tenant,
          context: await context(),
          filters: { sort: 'newest', page: 1, limit: 50 },
        });
        const card = (name: string) =>
          result.items.find((item) => item.id === pid(name));

        expect(card('Arnés Acolchado para Paseo')?.price).toEqual({
          fromPriceCents: 12000,
          priceCents: 12000,
          hidden: false,
        });
        expect(card('Collar Ajustable de Nailon')?.price).toMatchObject({
          fromPriceCents: 20000,
        });
        // Regression: no product price → still not eligible.
        expect(card('Suéter sin precio de producto')).toBeUndefined();
      });

      it('detail offers every public variant: Chico at the product price, Grande at its own', async () => {
        const body = await detail.executeForContext({
          productId: pid('Arnés Acolchado para Paseo'),
          tenant,
          context: await context(),
        });

        expect(body.variants.map((v) => [v.name, v.price.priceCents])).toEqual(
          expect.arrayContaining([
            ['Chico', 12000],
            ['Grande', 15000],
          ]),
        );
        expect(body.variants).toHaveLength(2);
      });

      it('in another list a variant without own price takes the product price there; a variant with own PUBLICO price but none there stays hidden (unchanged)', async () => {
        const body = await detail.executeForContext({
          productId: pid('Arnés Acolchado para Paseo'),
          tenant,
          context: await context(mayoreo),
        });

        expect(body.variants.map((v) => [v.name, v.price.priceCents])).toEqual([
          ['Chico', 10000],
        ]);
      });

      it('the cart prices a variant without own price at the product price', async () => {
        const result = await cart.executeForContext({
          tenant,
          context: await context(),
          items: [
            {
              productId: pid('Arnés Acolchado para Paseo'),
              variantId: vid('Arnés Acolchado para Paseo/Chico'),
              quantity: 2,
            },
          ],
        });

        expect(result.items[0]).toMatchObject({
          unitPriceCents: 12000,
          lineTotalCents: 24000,
        });
      });

      it('price sort uses the inherited price', async () => {
        const asc = await names(undefined, undefined, 'price_asc');
        expect(asc.indexOf('Arnés Acolchado para Paseo')).toBeLessThan(
          asc.indexOf('Collar Ajustable de Nailon'),
        );
        expect(asc[0]).toBe('Arnés Acolchado para Paseo');
      });

      it('chatbot reads (default list) carry the inherited variant price', async () => {
        const found = await repo.findProductById(
          pid('Arnés Acolchado para Paseo'),
        );
        const price = (name: string) =>
          found?.variants.find((v) => v.name === name)?.variantPrices[0]
            ?.priceCents;
        expect(price('Chico')).toBe(12000);
        expect(price('Grande')).toBe(15000);

        const search = await repo.findProducts({
          q: 'arnes',
          chatbotTokenSearch: true,
          sort: 'relevance',
          page: 1,
          limit: 10,
        });
        const chico = search.items[0]?.variants.find((v) => v.name === 'Chico');
        expect(chico?.variantPrices[0]?.priceCents).toBe(12000);
      });
    });

    describe('CHATBOT-CATALOGO-01 — every word, any order, plural finds singular', () => {
      it('«croqueta perro» finds both dog kibbles, not the cat one', async () => {
        expect((await names('croqueta perro')).sort()).toEqual([
          'Croqueta Eukanuba Raza Grande Perro Adulto 15 kg',
          'Croqueta Royal Canin Gastrointestinal para perro 2 kg',
        ]);
      });

      it('«croquetas perro adulto» (plural, any order) finds the adult dog kibble', async () => {
        expect(await names('croquetas perro adulto')).toEqual([
          'Croqueta Eukanuba Raza Grande Perro Adulto 15 kg',
        ]);
        expect(await names('adulto  CROQUETAS')).toEqual([
          'Croqueta Eukanuba Raza Grande Perro Adulto 15 kg',
        ]);
      });

      it('a word found nowhere still means no result', async () => {
        expect(await names('croqueta caballo')).toEqual([]);
      });
    });
  },
);
