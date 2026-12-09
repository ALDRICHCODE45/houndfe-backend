/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped JSON */
/**
 * bulk-selling / T2 (S4, S5 lines, S6, S8 BXGY guard, S9) against REAL
 * PostgreSQL through the production routes (JWT → tenant → CASL, production
 * pipe + filters):
 *
 *  - POS add-item / quantity of a bulk product by `quantityKg` ("0.4" →
 *    400 g) or `amountCents` ($20 at $100/kg → 200 g, total $20.00; 0 g →
 *    422 BULK_AMOUNT_TOO_SMALL); lines expose quantityScale / displayUnit /
 *    quantityDisplay / requestedAmountCents; totals use round(price × g /
 *    1000);
 *  - presentation lines (`presentationId`): quantity = packs, price per pack,
 *    stock drawn = packs × baseQuantity from the parent bucket; archived
 *    presentations refused;
 *  - charge writes SALE in grams; cancel restores the grams;
 *  - non-bulk products keep integer quantities: quantityKg / amountCents /
 *    fractional quantity → 400; integer behavior unchanged;
 *  - quotations follow the same rules and convert to a sale in grams;
 *  - BUY_X_GET_Y promotions cannot target a bulk product (400
 *    PROMOTION_BULK_NOT_SUPPORTED); a percentage discount works on scaled
 *    totals.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BackordersModule } from '../backorders/backorders.module';
import { PromotionsModule } from '../promotions/promotions.module';
import { QuotationsModule } from '../quotations/quotations.module';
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
const GRANTS = [
  'Sale:create',
  'Sale:read',
  'Sale:update',
  'Sale:delete',
  'Product:read',
  'Product:update',
  'Quotation:create',
  'Quotation:read',
  'Quotation:update',
  'Promotion:create',
  'Promotion:read',
  'Promotion:update',
  'InventoryJournal:read',
];

describeIfDb(
  'bulk selling: POS and quotations by kg / amount (PostgreSQL)',
  () => {
    const prisma = worldPrisma();
    const world = new ZoneWorld();
    const createdPriceListIds: string[] = [];
    let app: INestApplication;
    let publicListId: string;
    const server = () => app.getHttpServer() as App;

    beforeAll(async () => {
      const existingDefault = await prisma.globalPriceList.findFirst({
        where: { isDefault: true },
      });
      if (existingDefault) {
        publicListId = existingDefault.id;
      } else {
        const created = await prisma.globalPriceList.create({
          data: { name: `PUBLICO-bulk-pos-${randomUUID()}`, isDefault: true },
        });
        createdPriceListIds.push(created.id);
        publicListId = created.id;
      }
      app = await createZoneTestApp({
        imports: [
          ConfigModule.forRoot({
            isGlobal: true,
            ignoreEnvFile: true,
            load: [
              () => ({
                PROMOTIONS_BUSINESS_TIMEZONE: 'America/Mexico_City',
                JWT_SECRET: TEST_JWT_SECRET,
                JWT_REFRESH_SECRET: 'bulk-pos-refresh',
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
          QuotationsModule,
          PromotionsModule,
        ],
      });
    });

    afterEach(async () => {
      await world.cleanup();
    });

    afterAll(async () => {
      await app?.close();
      if (createdPriceListIds.length > 0) {
        await prisma.globalPriceList.deleteMany({
          where: { id: { in: createdPriceListIds } },
        });
      }
      await disconnectWorldPrisma();
    });

    // ---------------------------------------------------------------------------
    // Fixtures
    // ---------------------------------------------------------------------------

    interface Ctx {
      tenantId: string;
      member: SeededMember;
    }

    async function ctx(): Promise<Ctx> {
      const tenantId = await world.tenant('Granel POS');
      const member = await world.member(tenantId, 'Cajera Granel', GRANTS);
      return { tenantId, member };
    }

    const auth = (c: Ctx) => `Bearer ${c.member.token}`;

    /** Bulk KILOGRAMO product, `grams` in stock, PUBLICO `pricePerKg`. */
    async function bulkProduct(
      c: Ctx,
      options: { grams?: number; pricePerKg?: number } = {},
    ): Promise<string> {
      const id = randomUUID();
      await prisma.product.create({
        data: {
          id,
          tenantId: c.tenantId,
          name: 'Croqueta granel',
          unit: 'KILOGRAMO',
          soldInBulk: true,
          quantityScale: 1000,
          useStock: true,
          quantity: options.grams ?? 5000,
        },
      });
      await prisma.priceList.create({
        data: {
          tenantId: c.tenantId,
          productId: id,
          globalPriceListId: publicListId,
          priceCents: options.pricePerKg ?? 10000,
        },
      });
      return id;
    }

    /** Ordinary product (scale 1), 10 units at $10.00. */
    async function unitProduct(c: Ctx): Promise<string> {
      const id = randomUUID();
      await prisma.product.create({
        data: {
          id,
          tenantId: c.tenantId,
          name: 'Collar',
          useStock: true,
          quantity: 10,
        },
      });
      await prisma.priceList.create({
        data: {
          tenantId: c.tenantId,
          productId: id,
          globalPriceListId: publicListId,
          priceCents: 1000,
        },
      });
      return id;
    }

    async function presentation(
      c: Ctx,
      productId: string,
      options: {
        baseQuantity?: number;
        fixedPriceCents?: number | null;
        archived?: boolean;
      } = {},
    ): Promise<string> {
      const row = await prisma.bulkPresentation.create({
        data: {
          tenantId: c.tenantId,
          productId,
          name: 'Bolsa 400 g',
          baseQuantity: options.baseQuantity ?? 400,
          fixedPriceCents: options.fixedPriceCents ?? null,
          archivedAt: options.archived ? new Date() : null,
        },
      });
      return row.id;
    }

    async function openDraft(c: Ctx): Promise<string> {
      const res = await request(server())
        .post('/sales/drafts')
        .set('Authorization', auth(c));
      expect(res.status).toBe(201);
      return res.body.id as string;
    }

    const addItem = (c: Ctx, saleId: string, body: Record<string, unknown>) =>
      request(server())
        .post(`/sales/drafts/${saleId}/items`)
        .set('Authorization', auth(c))
        .send(body);

    const patchQuantity = (
      c: Ctx,
      saleId: string,
      itemId: string,
      body: Record<string, unknown>,
    ) =>
      request(server())
        .patch(`/sales/drafts/${saleId}/items/${itemId}`)
        .set('Authorization', auth(c))
        .send(body);

    const charge = (c: Ctx, saleId: string, amountCents: number) =>
      request(server())
        .post(`/sales/drafts/${saleId}/charge`)
        .set('Authorization', auth(c))
        .set('Idempotency-Key', randomUUID())
        .send({ method: 'cash', amountCents });

    const cancel = (c: Ctx, saleId: string) =>
      request(server())
        .post(`/sales/${saleId}/cancel`)
        .set('Authorization', auth(c))
        .send({ reason: 'CUSTOMER_REQUEST' });

    async function kardex(saleId: string) {
      const rows = await prisma.stockMovement.findMany({
        where: { groupType: 'SALE', groupId: saleId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      return rows.map((row) => ({
        type: row.type,
        delta: row.delta,
        quantityScale: row.quantityScale,
      }));
    }

    const quantityOf = async (productId: string) =>
      (await prisma.product.findUniqueOrThrow({ where: { id: productId } }))
        .quantity;

    // ---------------------------------------------------------------------------
    // POS by kg / amount
    // ---------------------------------------------------------------------------

    describe('POS: bulk lines by kg or amount (S4, S6)', () => {
      it('adds 0.4 kg: 400 g at $100.00/kg = $40.00, display fields on the line', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const saleId = await openDraft(c);

        const res = await addItem(c, saleId, { productId, quantityKg: '0.4' });

        expect(res.status).toBe(200);
        expect(res.body.items).toHaveLength(1);
        expect(res.body.items[0]).toMatchObject({
          quantity: 400,
          quantityScale: 1000,
          displayUnit: 'kg',
          quantityDisplay: '0.400',
          unitPriceCents: 10000,
          subtotalCents: 4000,
          requestedAmountCents: null,
          presentation: null,
        });
        expect(res.body.totalCents).toBe(4000);
        const row = await prisma.saleItem.findFirstOrThrow({
          where: { saleId },
        });
        expect(row).toMatchObject({
          quantity: 400,
          quantityScale: 1000,
          quantityUnit: 'kg',
        });
      });

      it('adds $20 at $100/kg: 200 g, total exactly $20.00; a second kg add stacks onto the kg line, not the amount line', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const saleId = await openDraft(c);

        const res = await addItem(c, saleId, { productId, amountCents: 2000 });

        expect(res.status).toBe(200);
        expect(res.body.items[0]).toMatchObject({
          quantity: 200,
          quantityDisplay: '0.200',
          requestedAmountCents: 2000,
          subtotalCents: 2000,
        });
        expect(res.body.totalCents).toBe(2000);

        const kg = await addItem(c, saleId, { productId, quantityKg: '0.25' });
        expect(kg.status).toBe(200);
        expect(kg.body.items).toHaveLength(2);
        const again = await addItem(c, saleId, {
          productId,
          quantityKg: '0.25',
        });
        expect(again.body.items).toHaveLength(2);
        const kgLine = again.body.items.find(
          (i: any) => i.requestedAmountCents === null,
        );
        expect(kgLine).toMatchObject({ quantity: 500, subtotalCents: 5000 });
        expect(again.body.totalCents).toBe(7000);
      });

      it('$20 at $70/kg = 285 g ($19.95): rounds the grams down, never above the amount', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c, { pricePerKg: 7000 });
        const saleId = await openDraft(c);

        const res = await addItem(c, saleId, { productId, amountCents: 2000 });

        expect(res.status).toBe(200);
        expect(res.body.items[0]).toMatchObject({
          quantity: 285,
          subtotalCents: 1995,
          requestedAmountCents: 2000,
        });
      });

      it('an amount below one gram is 422 BULK_AMOUNT_TOO_SMALL and adds nothing', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const saleId = await openDraft(c);

        const res = await addItem(c, saleId, { productId, amountCents: 5 });

        expect(res.status).toBe(422);
        expect(res.body.code).toBe('BULK_AMOUNT_TOO_SMALL');
        expect(await prisma.saleItem.count({ where: { saleId } })).toBe(0);
      });

      it('integer `quantity` on a bulk product means grams; quantity, kg and amount are exclusive', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const saleId = await openDraft(c);

        const grams = await addItem(c, saleId, { productId, quantity: 750 });
        expect(grams.status).toBe(200);
        expect(grams.body.items[0]).toMatchObject({
          quantity: 750,
          quantityDisplay: '0.750',
          subtotalCents: 7500,
        });

        const both = await addItem(c, saleId, {
          productId,
          quantityKg: '1',
          amountCents: 2000,
        });
        expect(both.status).toBe(400);
        expect(both.body.code).toBe('QUANTITY_AMBIGUOUS');

        const none = await addItem(c, saleId, { productId });
        expect(none.status).toBe(400);
        expect(none.body.code).toBe('QUANTITY_REQUIRED');

        const decimals = await addItem(c, saleId, {
          productId,
          quantityKg: '0.0001',
        });
        expect(decimals.status).toBe(400);
      });

      it('PATCH quantity by kg and by amount recomputes grams and total', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const saleId = await openDraft(c);
        const added = await addItem(c, saleId, {
          productId,
          quantityKg: '0.4',
        });
        const itemId = added.body.items[0].id as string;

        const kg = await patchQuantity(c, saleId, itemId, {
          quantityKg: '1.25',
        });
        expect(kg.status).toBe(200);
        expect(kg.body.items[0]).toMatchObject({
          quantity: 1250,
          quantityDisplay: '1.250',
          subtotalCents: 12500,
          requestedAmountCents: null,
        });

        const amount = await patchQuantity(c, saleId, itemId, {
          amountCents: 3000,
        });
        expect(amount.status).toBe(200);
        expect(amount.body.items[0]).toMatchObject({
          quantity: 300,
          subtotalCents: 3000,
          requestedAmountCents: 3000,
        });
      });

      it('charge writes SALE in grams; cancel restores the grams', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const saleId = await openDraft(c);
        await addItem(c, saleId, { productId, quantityKg: '0.4' });

        const charged = await charge(c, saleId, 4000);
        expect(charged.status).toBe(201);
        expect(await kardex(saleId)).toEqual([
          { type: 'SALE', delta: -400, quantityScale: 1000 },
        ]);
        expect(await quantityOf(productId)).toBe(4600);
        const line = await prisma.saleItem.findFirstOrThrow({
          where: { saleId },
        });
        expect(line).toMatchObject({ quantity: 400, quantityScale: 1000 });

        const canceled = await cancel(c, saleId);
        expect(canceled.status).toBe(200);
        expect(await quantityOf(productId)).toBe(5000);
      });

      it('a percentage discount works on the scaled total; BXGY never applies to a bulk line', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const promo = await request(server())
          .post('/promotions')
          .set('Authorization', auth(c))
          .send({
            title: '10% croqueta',
            type: 'PRODUCT_DISCOUNT',
            method: 'AUTOMATIC',
            discountType: 'PERCENTAGE',
            discountValue: 10,
            appliesTo: 'PRODUCTS',
            targetItems: [{ targetType: 'PRODUCTS', targetId: productId }],
          });
        expect(promo.status).toBe(201);
        const saleId = await openDraft(c);

        const res = await addItem(c, saleId, { productId, quantityKg: '0.4' });

        expect(res.status).toBe(200);
        expect(res.body.items[0]).toMatchObject({
          unitPriceCents: 9000,
          subtotalCents: 3600,
        });
        expect(res.body.subtotalCents).toBe(4000);
        expect(res.body.discountCents).toBe(400);
        expect(res.body.totalCents).toBe(3600);
      });
    });

    // ---------------------------------------------------------------------------
    // Presentations
    // ---------------------------------------------------------------------------

    describe('POS: presentation lines (S5)', () => {
      it('2 × «Bolsa 400 g» = 2 packs at $40.00, draws 800 g at the charge; cancel restores', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const presentationId = await presentation(c, productId);
        const saleId = await openDraft(c);

        const res = await addItem(c, saleId, {
          productId,
          presentationId,
          quantity: 2,
        });

        expect(res.status).toBe(200);
        expect(res.body.items[0]).toMatchObject({
          quantity: 2,
          quantityScale: 1,
          displayUnit: null,
          quantityDisplay: '2',
          unitPriceCents: 4000,
          subtotalCents: 8000,
          stockQuantity: 800,
          stockQuantityDisplay: '0.800',
          presentation: {
            id: presentationId,
            name: 'Bolsa 400 g',
            baseQuantity: 400,
            baseQuantityDisplay: '0.400',
            displayUnit: 'kg',
          },
        });

        const kgLine = await addItem(c, saleId, {
          productId,
          quantityKg: '0.1',
        });
        expect(kgLine.body.items).toHaveLength(2);
        expect(kgLine.body.totalCents).toBe(9000);

        const charged = await charge(c, saleId, 9000);
        expect(charged.status).toBe(201);
        expect(
          (await kardex(saleId)).map((m) => m.delta).sort((a, b) => a - b),
        ).toEqual([-800, -100]);
        expect(await quantityOf(productId)).toBe(4100);

        expect((await cancel(c, saleId)).status).toBe(200);
        expect(await quantityOf(productId)).toBe(5000);
      });

      it('a fixed-price presentation charges its fixed price per pack; quantity PATCH counts packs', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const presentationId = await presentation(c, productId, {
          baseQuantity: 1000,
          fixedPriceCents: 9500,
        });
        const saleId = await openDraft(c);
        const added = await addItem(c, saleId, {
          productId,
          presentationId,
          quantity: 1,
        });
        expect(added.body.items[0]).toMatchObject({
          unitPriceCents: 9500,
          subtotalCents: 9500,
        });

        const patched = await patchQuantity(
          c,
          saleId,
          added.body.items[0].id as string,
          { quantity: 3 },
        );
        expect(patched.status).toBe(200);
        expect(patched.body.items[0]).toMatchObject({
          quantity: 3,
          subtotalCents: 28500,
          stockQuantity: 3000,
        });

        const kg = await patchQuantity(
          c,
          saleId,
          added.body.items[0].id as string,
          { quantityKg: '1' },
        );
        expect(kg.status).toBe(400);
      });

      it('more packs than the parent stock are refused like any stock shortage', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c, { grams: 1000 });
        const presentationId = await presentation(c, productId);
        const saleId = await openDraft(c);

        const res = await addItem(c, saleId, {
          productId,
          presentationId,
          quantity: 3,
        });

        expect(res.status).toBe(422);
      });

      it('an archived presentation cannot be added (422 PRESENTATION_ARCHIVED); another product’s is 404', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const other = await bulkProduct(c);
        const archived = await presentation(c, productId, { archived: true });
        const foreign = await presentation(c, other);
        const saleId = await openDraft(c);

        const res = await addItem(c, saleId, {
          productId,
          presentationId: archived,
          quantity: 1,
        });
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('PRESENTATION_ARCHIVED');

        const wrong = await addItem(c, saleId, {
          productId,
          presentationId: foreign,
          quantity: 1,
        });
        expect(wrong.status).toBe(404);
        expect(wrong.body.code).toBe('PRESENTATION_NOT_FOUND');
      });
    });

    // ---------------------------------------------------------------------------
    // Non-bulk products: unchanged integers
    // ---------------------------------------------------------------------------

    describe('non-bulk products keep whole units', () => {
      it('quantityKg / amountCents → 400 PRODUCT_NOT_BULK; fractional quantity → 400', async () => {
        const c = await ctx();
        const productId = await unitProduct(c);
        const saleId = await openDraft(c);

        const kg = await addItem(c, saleId, { productId, quantityKg: '1' });
        expect(kg.status).toBe(400);
        expect(kg.body.code).toBe('PRODUCT_NOT_BULK');

        const amount = await addItem(c, saleId, {
          productId,
          amountCents: 500,
        });
        expect(amount.status).toBe(400);
        expect(amount.body.code).toBe('PRODUCT_NOT_BULK');

        const fraction = await addItem(c, saleId, { productId, quantity: 1.5 });
        expect(fraction.status).toBe(400);

        expect(await prisma.saleItem.count({ where: { saleId } })).toBe(0);
      });

      it('integer quantity: same totals as before plus scale-1 display fields; stacking unchanged', async () => {
        const c = await ctx();
        const productId = await unitProduct(c);
        const saleId = await openDraft(c);

        await addItem(c, saleId, { productId, quantity: 2 });
        const res = await addItem(c, saleId, { productId, quantity: 1 });

        expect(res.status).toBe(200);
        expect(res.body.items).toHaveLength(1);
        expect(res.body.items[0]).toMatchObject({
          quantity: 3,
          quantityScale: 1,
          displayUnit: null,
          quantityDisplay: '3',
          subtotalCents: 3000,
          presentation: null,
        });
        expect(res.body.totalCents).toBe(3000);

        const patched = await patchQuantity(
          c,
          saleId,
          res.body.items[0].id as string,
          { quantity: 2.5 },
        );
        expect(patched.status).toBe(400);

        const charged = await charge(c, saleId, 3000);
        expect(charged.status).toBe(201);
        expect(await kardex(saleId)).toEqual([
          { type: 'SALE', delta: -3, quantityScale: 1 },
        ]);
      });
    });

    // ---------------------------------------------------------------------------
    // Quotations (S9)
    // ---------------------------------------------------------------------------

    describe('quotations (S9)', () => {
      const q = (c: Ctx) => ({
        post: (path: string, body: Record<string, unknown> = {}) =>
          request(server()).post(path).set('Authorization', auth(c)).send(body),
        patch: (path: string, body: Record<string, unknown>) =>
          request(server())
            .patch(path)
            .set('Authorization', auth(c))
            .send(body),
      });

      it('kg, amount and presentation lines; conversion keeps grams and packs', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const presentationId = await presentation(c, productId);
        const created = await q(c).post('/quotations/drafts');
        expect(created.status).toBe(201);
        const quotationId = created.body.id as string;

        const kg = await q(c).post(`/quotations/drafts/${quotationId}/items`, {
          productId,
          quantityKg: '0.4',
        });
        expect(kg.status).toBe(201);
        const amount = await q(c).post(
          `/quotations/drafts/${quotationId}/items`,
          { productId, amountCents: 2000 },
        );
        expect(amount.status).toBe(201);
        const pack = await q(c).post(
          `/quotations/drafts/${quotationId}/items`,
          {
            productId,
            presentationId,
            quantity: 2,
          },
        );
        expect(pack.status).toBe(201);
        const items = pack.body.items as any[];
        expect(items).toHaveLength(3);
        expect(items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              quantity: 400,
              quantityScale: 1000,
              displayUnit: 'kg',
              quantityDisplay: '0.400',
              subtotalCents: 4000,
            }),
            expect.objectContaining({
              quantity: 200,
              requestedAmountCents: 2000,
              subtotalCents: 2000,
            }),
            expect.objectContaining({
              quantity: 2,
              quantityScale: 1,
              subtotalCents: 8000,
              presentation: expect.objectContaining({
                id: presentationId,
                name: 'Bolsa 400 g',
                baseQuantity: 400,
              }),
            }),
          ]),
        );
        expect(pack.body.totalCents).toBe(14000);

        const kgItemId = items.find((i) => i.quantity === 400).id as string;
        const patched = await q(c).patch(
          `/quotations/drafts/${quotationId}/items/${kgItemId}/quantity`,
          { quantityKg: '0.5' },
        );
        expect(patched.status).toBe(200);
        expect(patched.body.totalCents).toBe(15000);

        const nonBulk = await unitProduct(c);
        const rejected = await q(c).post(
          `/quotations/drafts/${quotationId}/items`,
          { productId: nonBulk, quantityKg: '1' },
        );
        expect(rejected.status).toBe(400);
        expect(rejected.body.code).toBe('PRODUCT_NOT_BULK');

        const converted = await request(server())
          .post(`/quotations/${quotationId}/convert-to-sale`)
          .set('Authorization', auth(c))
          .set('Idempotency-Key', randomUUID())
          .send({});
        expect(converted.status).toBe(201);
        const saleId = (converted.body.saleId ??
          converted.body.sale?.id ??
          converted.body.id) as string;
        const lines = await prisma.saleItem.findMany({ where: { saleId } });
        expect(
          lines
            .map((l) => ({
              quantity: l.quantity,
              quantityScale: l.quantityScale,
              presentationId: l.presentationId,
              requestedAmountCents: l.requestedAmountCents,
            }))
            .sort((a, b) => a.quantity - b.quantity),
        ).toEqual([
          {
            quantity: 2,
            quantityScale: 1,
            presentationId,
            requestedAmountCents: null,
          },
          {
            quantity: 200,
            quantityScale: 1000,
            presentationId: null,
            requestedAmountCents: 2000,
          },
          {
            quantity: 500,
            quantityScale: 1000,
            presentationId: null,
            requestedAmountCents: null,
          },
        ]);

        const charged = await charge(c, saleId, 15000);
        expect(charged.status).toBe(201);
        expect(await quantityOf(productId)).toBe(5000 - 800 - 200 - 500);
      });
    });

    // ---------------------------------------------------------------------------
    // bulk-read-gaps (FE report 2-4)
    // ---------------------------------------------------------------------------

    describe('read gaps: POS catalog presentations, sale-line and kardex display texts', () => {
      it('a cashier with only read:Sale gets the active presentations in the POS catalog and finds one by barcode (UPC-A ↔ EAN-13) or SKU', async () => {
        const c = await ctx();
        const cashier = await world.member(c.tenantId, 'Cajero sin productos', [
          'Sale:read',
        ]);
        const asCashier = { Authorization: `Bearer ${cashier.token}` };
        const productId = await bulkProduct(c);
        const plainId = await unitProduct(c);
        const bag = await prisma.bulkPresentation.create({
          data: {
            tenantId: c.tenantId,
            productId,
            name: 'Bolsa 400 g',
            baseQuantity: 400,
            sku: 'CROQ-400',
            barcode: '0012345678912',
            position: 1,
          },
        });
        const sack = await prisma.bulkPresentation.create({
          data: {
            tenantId: c.tenantId,
            productId,
            name: 'Costal 1 kg',
            baseQuantity: 1000,
            fixedPriceCents: 9000,
            position: 0,
          },
        });
        await prisma.bulkPresentation.create({
          data: {
            tenantId: c.tenantId,
            productId,
            name: 'Costal viejo',
            baseQuantity: 2000,
            sku: 'CROQ-OLD',
            barcode: '7509999999994',
            archivedAt: new Date(),
          },
        });

        const detail = await request(server())
          .get(`/sales/pos-catalog/${productId}`)
          .set(asCashier);
        expect(detail.status).toBe(200);
        expect(detail.body.soldInBulk).toBe(true);
        expect(detail.body.matchedPresentation).toBeNull();
        expect(detail.body.presentations).toEqual([
          expect.objectContaining({
            id: sack.id,
            productId,
            variantId: null,
            name: 'Costal 1 kg',
            baseQuantity: 1000,
            baseQuantityDisplay: '1.000',
            displayUnit: 'kg',
            fixedPriceCents: 9000,
            priceCents: 9000,
            priceSource: 'FIXED',
            sku: null,
            barcode: null,
          }),
          expect.objectContaining({
            id: bag.id,
            name: 'Bolsa 400 g',
            baseQuantity: 400,
            baseQuantityDisplay: '0.400',
            priceCents: 4000,
            priceSource: 'COMPUTED',
            sku: 'CROQ-400',
            barcode: '0012345678912',
          }),
        ]);

        for (const q of ['012345678912', '0012345678912', 'croq-400']) {
          const scan = await request(server())
            .get('/sales/pos-catalog')
            .query({ q })
            .set(asCashier);
          expect(scan.status).toBe(200);
          expect(scan.body.items).toHaveLength(1);
          expect(scan.body.items[0]).toMatchObject({
            id: productId,
            soldInBulk: true,
            quantityScale: 1000,
            displayUnit: 'kg',
            matchedPresentation: {
              id: bag.id,
              productId,
              name: 'Bolsa 400 g',
              baseQuantity: 400,
              baseQuantityDisplay: '0.400',
              priceCents: 4000,
            },
          });
        }

        // Archived presentations: neither listed nor found.
        for (const q of ['7509999999994', 'croq-old']) {
          const archived = await request(server())
            .get('/sales/pos-catalog')
            .query({ q })
            .set(asCashier);
          expect(archived.status).toBe(200);
          expect(archived.body.items).toEqual([]);
        }

        // A name search lists the product without a matched presentation.
        const byName = await request(server())
          .get('/sales/pos-catalog')
          .query({ q: 'croqueta' })
          .set(asCashier);
        expect(byName.body.items[0]).toMatchObject({
          id: productId,
          matchedPresentation: null,
        });
        expect(byName.body.items[0].presentations).toHaveLength(2);

        const plain = await request(server())
          .get(`/sales/pos-catalog/${plainId}`)
          .set(asCashier);
        expect(plain.body).toMatchObject({
          soldInBulk: false,
          presentations: [],
          matchedPresentation: null,
        });

        // The presentations endpoint itself still needs read:Product.
        const denied = await request(server())
          .get(`/products/${productId}/presentations`)
          .set(asCashier);
        expect(denied.status).toBe(403);
      });

      it('sale lines carry reservedQuantityDisplay / stockShortageQuantityDisplay; kardex rows carry balanceAfterDisplay / productBalanceAfterDisplay', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const plainId = await unitProduct(c);
        const presentationId = await presentation(c, productId);
        const saleId = await openDraft(c);
        await addItem(c, saleId, { productId, quantityKg: '0.4' });
        await addItem(c, saleId, { productId, presentationId, quantity: 2 });
        await addItem(c, saleId, { productId: plainId, quantity: 1 });
        const charged = await charge(c, saleId, 4000 + 8000 + 1000);
        expect(charged.status).toBe(201);

        const detail = await request(server())
          .get(`/sales/${saleId}`)
          .set('Authorization', auth(c));
        expect(detail.status).toBe(200);
        const lines = detail.body.items.map(
          (item: Record<string, unknown>) => ({
            quantityDisplay: item.quantityDisplay,
            reservedQuantity: item.reservedQuantity,
            reservedQuantityDisplay: item.reservedQuantityDisplay,
            stockShortageQuantity: item.stockShortageQuantity,
            stockShortageQuantityDisplay: item.stockShortageQuantityDisplay,
          }),
        );
        expect(lines).toEqual(
          expect.arrayContaining([
            {
              quantityDisplay: '0.400',
              reservedQuantity: 0,
              reservedQuantityDisplay: '0.000',
              stockShortageQuantity: 0,
              stockShortageQuantityDisplay: '0.000',
            },
            {
              quantityDisplay: '2',
              reservedQuantity: 0,
              reservedQuantityDisplay: '0.000',
              stockShortageQuantity: 0,
              stockShortageQuantityDisplay: '0.000',
            },
            {
              quantityDisplay: '1',
              reservedQuantity: 0,
              reservedQuantityDisplay: '0',
              stockShortageQuantity: 0,
              stockShortageQuantityDisplay: '0',
            },
          ]),
        );

        const bulkKardex = await request(server())
          .get(`/inventory/movements?productId=${productId}`)
          .set('Authorization', auth(c));
        expect(bulkKardex.status).toBe(200);
        expect(bulkKardex.body.items.length).toBe(2);
        for (const row of bulkKardex.body.items as Array<{
          quantityScale: number;
          balanceAfter: number;
          balanceAfterDisplay: string;
          productBalanceAfter: number;
          productBalanceAfterDisplay: string;
        }>) {
          expect(row.quantityScale).toBe(1000);
          expect(row.balanceAfterDisplay).toBe(
            (row.balanceAfter / 1000).toFixed(3),
          );
          expect(row.productBalanceAfterDisplay).toBe(
            (row.productBalanceAfter / 1000).toFixed(3),
          );
        }
        // 5.000 kg − 0.400 kg − 2 × 0.400 kg = 3.800 kg after the last row.
        expect(
          bulkKardex.body.items.map(
            (row: { balanceAfterDisplay: string }) => row.balanceAfterDisplay,
          ),
        ).toContain('3.800');

        const plainKardex = await request(server())
          .get(`/inventory/movements?productId=${plainId}`)
          .set('Authorization', auth(c));
        expect(plainKardex.body.items[0]).toMatchObject({
          quantityScale: 1,
          balanceAfter: 9,
          balanceAfterDisplay: '9',
          productBalanceAfterDisplay: '9',
        });
      });
    });

    // ---------------------------------------------------------------------------
    // L4 (owner 2026-12-09, 9b-a) — packs priced with the sale's price list
    // ---------------------------------------------------------------------------

    /** A non-default global list; `productPricePerKg` = the product's row. */
    async function priceList(
      c: Ctx,
      productId: string,
      productPricePerKg: number | null,
    ): Promise<string> {
      const list = await prisma.globalPriceList.create({
        data: { name: `MAYOREO-bulk-${randomUUID()}` },
      });
      createdPriceListIds.push(list.id);
      if (productPricePerKg !== null) {
        await prisma.priceList.create({
          data: {
            tenantId: c.tenantId,
            productId,
            globalPriceListId: list.id,
            priceCents: productPricePerKg,
          },
        });
      }
      return list.id;
    }

    async function customerWithList(c: Ctx, listId: string): Promise<string> {
      const row = await prisma.customer.create({
        data: {
          tenantId: c.tenantId,
          firstName: 'Cliente Mayoreo',
          globalPriceListId: listId,
        },
      });
      return row.id;
    }

    const packPrices = (body: any) =>
      Object.fromEntries(
        (body.items as any[])
          .filter((i) => i.presentation)
          .map((i) => [i.presentation.id as string, i.unitPriceCents]),
      );

    describe('L4: packs priced with the price list of the sale / customer', () => {
      it('a computed pack takes the customer list price per kg × base quantity; a fixed pack stays fixed; clearing the customer goes back to PUBLICO', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c); // PUBLICO $100.00/kg
        const computed = await presentation(c, productId); // 400 g
        const fixed = await presentation(c, productId, {
          fixedPriceCents: 3500,
        });
        const listId = await priceList(c, productId, 8000); // $80.00/kg
        const customerId = await customerWithList(c, listId);
        const saleId = await openDraft(c);

        await addItem(c, saleId, {
          productId,
          presentationId: computed,
          quantity: 2,
        });
        const before = await addItem(c, saleId, {
          productId,
          presentationId: fixed,
          quantity: 1,
        });
        expect(packPrices(before.body)).toEqual({
          [computed]: 4000,
          [fixed]: 3500,
        });

        const assigned = await request(server())
          .put(`/sales/drafts/${saleId}/customer`)
          .set('Authorization', auth(c))
          .send({ customerId });
        expect(assigned.status).toBe(200);
        expect(packPrices(assigned.body)).toEqual({
          [computed]: 3200,
          [fixed]: 3500,
        });
        expect(assigned.body.totalCents).toBe(2 * 3200 + 3500);

        const cleared = await request(server())
          .delete(`/sales/drafts/${saleId}/customer`)
          .set('Authorization', auth(c));
        expect(cleared.status).toBe(204);
        const draft = await request(server())
          .get(`/sales/drafts/${saleId}`)
          .set('Authorization', auth(c));
        expect(packPrices(draft.body)).toEqual({
          [computed]: 4000,
          [fixed]: 3500,
        });
      });

      it('a list selected on the draft prices new and existing packs; the charge validates against the list price; a list without a price for the product falls back to PUBLICO', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const computed = await presentation(c, productId);
        const listId = await priceList(c, productId, 8000);
        const emptyListId = await priceList(c, productId, null);
        const saleId = await openDraft(c);
        const setList = (globalPriceListId: string | null) =>
          request(server())
            .put(`/sales/drafts/${saleId}/price-list`)
            .set('Authorization', auth(c))
            .send({ globalPriceListId });

        expect((await setList(listId)).status).toBe(200);
        const added = await addItem(c, saleId, {
          productId,
          presentationId: computed,
          quantity: 2,
        });
        expect(added.status).toBe(200);
        expect(added.body.items[0]).toMatchObject({
          unitPriceCents: 3200,
          subtotalCents: 6400,
        });

        const empty = await setList(emptyListId);
        expect(packPrices(empty.body)).toEqual({ [computed]: 4000 });

        const back = await setList(listId);
        expect(packPrices(back.body)).toEqual({ [computed]: 3200 });

        const charged = await charge(c, saleId, 6400);
        expect(charged.status).toBe(201);
        expect(await quantityOf(productId)).toBe(5000 - 800);
      });

      it('a variant pack takes the variant price in the list (or the product row when the variant has no own price)', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        await prisma.product.update({
          where: { id: productId },
          data: { hasVariants: true },
        });
        const own = await prisma.variant.create({
          data: {
            tenantId: c.tenantId,
            productId,
            name: 'Pollo',
            quantity: 5000,
          },
        });
        const inherited = await prisma.variant.create({
          data: {
            tenantId: c.tenantId,
            productId,
            name: 'Res',
            quantity: 5000,
          },
        });
        const listId = await priceList(c, productId, 8000);
        const rows = await prisma.priceList.findMany({
          where: { productId },
        });
        const publicRow = rows.find(
          (r) => r.globalPriceListId === publicListId,
        )!;
        const listRow = rows.find((r) => r.globalPriceListId === listId)!;
        await prisma.variantPrice.createMany({
          data: [
            {
              tenantId: c.tenantId,
              variantId: own.id,
              priceListId: publicRow.id,
              priceCents: 12000,
            },
            {
              tenantId: c.tenantId,
              variantId: own.id,
              priceListId: listRow.id,
              priceCents: 9000,
            },
          ],
        });
        const ownPack = (
          await prisma.bulkPresentation.create({
            data: {
              tenantId: c.tenantId,
              productId,
              variantId: own.id,
              name: 'Bolsa 400 g Pollo',
              baseQuantity: 400,
            },
          })
        ).id;
        const inheritedPack = (
          await prisma.bulkPresentation.create({
            data: {
              tenantId: c.tenantId,
              productId,
              variantId: inherited.id,
              name: 'Bolsa 400 g Res',
              baseQuantity: 400,
            },
          })
        ).id;
        const saleId = await openDraft(c);
        await request(server())
          .put(`/sales/drafts/${saleId}/price-list`)
          .set('Authorization', auth(c))
          .send({ globalPriceListId: listId });

        await addItem(c, saleId, {
          productId,
          presentationId: ownPack,
          quantity: 1,
        });
        const res = await addItem(c, saleId, {
          productId,
          presentationId: inheritedPack,
          quantity: 1,
        });

        expect(packPrices(res.body)).toEqual({
          [ownPack]: 3600, // $90.00/kg × 0.4
          [inheritedPack]: 3200, // product row $80.00/kg × 0.4
        });
      });

      it('quotations price packs with their list and convert to a sale at the same price', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const computed = await presentation(c, productId);
        const fixed = await presentation(c, productId, {
          fixedPriceCents: 3500,
        });
        const listId = await priceList(c, productId, 8000);
        const created = await request(server())
          .post('/quotations/drafts')
          .set('Authorization', auth(c));
        const quotationId = created.body.id as string;
        const add = (body: Record<string, unknown>) =>
          request(server())
            .post(`/quotations/drafts/${quotationId}/items`)
            .set('Authorization', auth(c))
            .send(body);

        await add({ productId, presentationId: computed, quantity: 2 });
        const publicQuote = await add({
          productId,
          presentationId: fixed,
          quantity: 1,
        });
        expect(packPrices(publicQuote.body)).toEqual({
          [computed]: 4000,
          [fixed]: 3500,
        });

        const listed = await request(server())
          .put(`/quotations/drafts/${quotationId}/price-list`)
          .set('Authorization', auth(c))
          .send({ globalPriceListId: listId });
        expect(listed.status).toBe(200);
        expect(packPrices(listed.body)).toEqual({
          [computed]: 3200,
          [fixed]: 3500,
        });
        expect(listed.body.totalCents).toBe(2 * 3200 + 3500);

        const converted = await request(server())
          .post(`/quotations/${quotationId}/convert-to-sale`)
          .set('Authorization', auth(c))
          .set('Idempotency-Key', randomUUID())
          .send({});
        expect(converted.status).toBe(201);
        const saleId = (converted.body.saleId ??
          converted.body.sale?.id ??
          converted.body.id) as string;
        const lines = await prisma.saleItem.findMany({ where: { saleId } });
        expect(
          Object.fromEntries(
            lines.map((l) => [l.presentationId, l.unitPriceCents]),
          ),
        ).toEqual({ [computed]: 3200, [fixed]: 3500 });
        const charged = await charge(c, saleId, 2 * 3200 + 3500);
        expect(charged.status).toBe(201);
      });
    });

    // ---------------------------------------------------------------------------
    // L4 (owner 2026-12-09, 9b-b) — BUY_X_GET_Y / ADVANCED on packs
    // ---------------------------------------------------------------------------

    describe('L4: promotions on packs (presentationId targets)', () => {
      const promo = (c: Ctx, body: Record<string, unknown>) =>
        request(server())
          .post('/promotions')
          .set('Authorization', auth(c))
          .send({ method: 'AUTOMATIC', ...body });

      it('2×1 on «Bolsa 400 g»: packs count as pieces; by-weight lines and other packs of the product are ignored', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c, { grams: 10000 });
        const bolsa = await presentation(c, productId); // $40.00
        const costal = await presentation(c, productId, {
          baseQuantity: 1000,
        }); // $100.00
        const created = await promo(c, {
          title: '2×1 Bolsa 400 g',
          type: 'BUY_X_GET_Y',
          buyQuantity: 1,
          getQuantity: 1,
          getDiscountPercent: 100,
          appliesTo: 'PRODUCTS',
          targetItems: [
            {
              targetType: 'PRODUCTS',
              targetId: productId,
              presentationId: bolsa,
            },
          ],
        });
        expect(created.status).toBe(201);
        expect(created.body.targetItems).toEqual([
          expect.objectContaining({
            targetType: 'PRODUCTS',
            targetId: productId,
            presentationId: bolsa,
            presentationName: 'Bolsa 400 g',
          }),
        ]);
        const read = await request(server())
          .get(`/promotions/${created.body.id}`)
          .set('Authorization', auth(c));
        expect(read.body.targetItems[0].presentationId).toBe(bolsa);

        const saleId = await openDraft(c);
        const weight = await addItem(c, saleId, {
          productId,
          quantityKg: '0.8',
        });
        expect(weight.body.discountCents).toBe(0);
        const other = await addItem(c, saleId, {
          productId,
          presentationId: costal,
          quantity: 2,
        });
        expect(other.body.discountCents).toBe(0);
        const packs = await addItem(c, saleId, {
          productId,
          presentationId: bolsa,
          quantity: 2,
        });

        expect(packs.status).toBe(200);
        // 0.8 kg $80 + 2 costales $200 + 2 bolsas $80, one bolsa free.
        expect(packs.body.subtotalCents).toBe(8000 + 20000 + 8000);
        expect(packs.body.discountCents).toBe(4000);
        expect(packs.body.totalCents).toBe(32000);
        const bolsaLine = (packs.body.items as any[]).find(
          (i) => i.presentation?.id === bolsa,
        );
        expect(bolsaLine.promotionId).toBe(created.body.id);

        const charged = await charge(c, saleId, 32000);
        expect(charged.status).toBe(201);
      });

      it('BXGY on a bulk product without presentationId stays 400 PROMOTION_BULK_NOT_SUPPORTED; presentationId on the wrong product / type / promotion type is 400 PROMOTION_PRESENTATION_TARGET_INVALID', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c);
        const other = await bulkProduct(c);
        const bolsa = await presentation(c, productId);
        const archived = await presentation(c, productId, { archived: true });
        const bxgy = (targetItems: unknown[]) => ({
          title: '2×1',
          type: 'BUY_X_GET_Y',
          buyQuantity: 1,
          getQuantity: 1,
          getDiscountPercent: 100,
          appliesTo: 'PRODUCTS',
          targetItems,
        });

        const plain = await promo(
          c,
          bxgy([{ targetType: 'PRODUCTS', targetId: productId }]),
        );
        expect(plain.status).toBe(400);
        expect(plain.body.error).toBe('PROMOTION_BULK_NOT_SUPPORTED');

        // A pack target next to a by-weight (no presentationId) target is
        // still refused: the by-weight one is ambiguous.
        const mixed = await promo(
          c,
          bxgy([
            {
              targetType: 'PRODUCTS',
              targetId: productId,
              presentationId: bolsa,
            },
            { targetType: 'PRODUCTS', targetId: other },
          ]),
        );
        expect(mixed.status).toBe(400);
        expect(mixed.body.error).toBe('PROMOTION_BULK_NOT_SUPPORTED');

        for (const targetItems of [
          [{ targetType: 'PRODUCTS', targetId: other, presentationId: bolsa }],
          [
            {
              targetType: 'PRODUCTS',
              targetId: productId,
              presentationId: archived,
            },
          ],
          [
            {
              targetType: 'PRODUCTS',
              targetId: productId,
              presentationId: randomUUID(),
            },
          ],
        ]) {
          const res = await promo(c, bxgy(targetItems));
          expect(res.status).toBe(400);
          expect(res.body.error).toBe('PROMOTION_PRESENTATION_TARGET_INVALID');
        }

        const discount = await promo(c, {
          title: '10% bolsa',
          type: 'PRODUCT_DISCOUNT',
          discountType: 'PERCENTAGE',
          discountValue: 10,
          appliesTo: 'PRODUCTS',
          targetItems: [
            {
              targetType: 'PRODUCTS',
              targetId: productId,
              presentationId: bolsa,
            },
          ],
        });
        expect(discount.status).toBe(400);
        expect(discount.body.error).toBe(
          'PROMOTION_PRESENTATION_TARGET_INVALID',
        );

        // PATCH keeps the stored pack target when targetItems is omitted.
        const ok = await promo(
          c,
          bxgy([
            {
              targetType: 'PRODUCTS',
              targetId: productId,
              presentationId: bolsa,
            },
          ]),
        );
        expect(ok.status).toBe(201);
        const renamed = await request(server())
          .patch(`/promotions/${ok.body.id}`)
          .set('Authorization', auth(c))
          .send({ title: '2×1 bolsa' });
        expect(renamed.status).toBe(200);
        expect(renamed.body.targetItems[0].presentationId).toBe(bolsa);
        const dropped = await request(server())
          .patch(`/promotions/${ok.body.id}`)
          .set('Authorization', auth(c))
          .send({
            targetItems: [{ targetType: 'PRODUCTS', targetId: productId }],
          });
        expect(dropped.status).toBe(400);
        expect(dropped.body.error).toBe('PROMOTION_BULK_NOT_SUPPORTED');
      });

      it('ADVANCED: buy 2 «Bolsa 400 g», get a collar free; grams of the same product never count', async () => {
        const c = await ctx();
        const productId = await bulkProduct(c, { grams: 10000 });
        const bolsa = await presentation(c, productId);
        const collar = await unitProduct(c); // $10.00
        const created = await promo(c, {
          title: 'Compra 2 bolsas, collar gratis',
          type: 'ADVANCED',
          buyQuantity: 2,
          getQuantity: 1,
          getDiscountPercent: 100,
          buyTargetType: 'PRODUCTS',
          getTargetType: 'PRODUCTS',
          buyTargetItems: [{ targetId: productId, presentationId: bolsa }],
          getTargetItems: [{ targetId: collar }],
        });
        expect(created.status).toBe(201);
        expect(
          (created.body.targetItems as any[]).find((t) => t.side === 'BUY'),
        ).toMatchObject({ targetId: productId, presentationId: bolsa });

        const saleId = await openDraft(c);
        await addItem(c, saleId, { productId: collar, quantity: 1 });
        const grams = await addItem(c, saleId, {
          productId,
          quantityKg: '2',
        });
        expect(grams.body.discountCents).toBe(0);
        const one = await addItem(c, saleId, {
          productId,
          presentationId: bolsa,
          quantity: 1,
        });
        expect(one.body.discountCents).toBe(0);
        const two = await addItem(c, saleId, {
          productId,
          presentationId: bolsa,
          quantity: 1,
        });
        expect(two.body.discountCents).toBe(1000);
        expect(two.body.totalCents).toBe(20000 + 8000);
      });
    });

    // ---------------------------------------------------------------------------
    // Promotions guard (S8)
    // ---------------------------------------------------------------------------

    describe('BUY_X_GET_Y guard (S8)', () => {
      it('creating or retargeting a BXGY promotion onto a bulk product is 400 PROMOTION_BULK_NOT_SUPPORTED', async () => {
        const c = await ctx();
        const bulk = await bulkProduct(c);
        const plain = await unitProduct(c);
        const bxgy = (targetId: string) => ({
          title: 'Lleva 2 paga 1',
          type: 'BUY_X_GET_Y',
          method: 'AUTOMATIC',
          buyQuantity: 1,
          getQuantity: 1,
          getDiscountPercent: 100,
          appliesTo: 'PRODUCTS',
          targetItems: [{ targetType: 'PRODUCTS', targetId }],
        });

        const refused = await request(server())
          .post('/promotions')
          .set('Authorization', auth(c))
          .send(bxgy(bulk));
        expect(refused.status).toBe(400);
        expect(refused.body.error ?? refused.body.code).toBe(
          'PROMOTION_BULK_NOT_SUPPORTED',
        );

        const ok = await request(server())
          .post('/promotions')
          .set('Authorization', auth(c))
          .send(bxgy(plain));
        expect(ok.status).toBe(201);

        const retarget = await request(server())
          .patch(`/promotions/${ok.body.id}`)
          .set('Authorization', auth(c))
          .send({ targetItems: [{ targetType: 'PRODUCTS', targetId: bulk }] });
        expect(retarget.status).toBe(400);
        expect(retarget.body.error ?? retarget.body.code).toBe(
          'PROMOTION_BULK_NOT_SUPPORTED',
        );
      });
    });
  },
);
