/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- supertest bodies are untyped JSON */
/**
 * bulk-selling / T1 (S1, S2, S3, S5, S6) against REAL PostgreSQL with the
 * real JWT → tenant → CASL guard chain and the production routes:
 *
 *  - POST /products/:id/bulk converts every bucket (untracked, lots,
 *    variants) ×1000 / ÷1000 in one transaction, plus minQuantity, tiers and
 *    the online custom quantity; kardex `UNIT_CONVERSION` rows stamped with
 *    the new `quantityScale`; back to units only when whole (409
 *    BULK_CONVERSION_NOT_WHOLE); refused while drafts / quotations /
 *    backorders / deferred-sale holds exist (409 BULK_CONVERSION_BLOCKED);
 *    only KILOGRAMO / LITRO products (422 BULK_UNIT_NOT_ALLOWED);
 *  - presentations CRUD under /products/:id/presentations with SKU and
 *    barcode (UPC/EAN twins) uniqueness shared with products and variants;
 *  - reads expose `soldInBulk`, `quantityScale`, `displayUnit` and the
 *    `*Display` strings; integer products keep their previous values.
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
const DAY = 86_400_000;
const GRANTS = [
  'Product:read',
  'Product:create',
  'Product:update',
  'Sale:read',
  'InventoryJournal:read',
];

describeIfDb(
  'bulk selling: conversion, presentations, reads (PostgreSQL)',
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
          data: { name: `PUBLICO-bulk-${randomUUID()}`, isDefault: true },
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
                JWT_REFRESH_SECRET: 'products-bulk-refresh',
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
      auth: { Authorization: string };
    }

    async function ctx(name: string, grants = GRANTS): Promise<Ctx> {
      const tenantId = await world.tenant(name);
      const member = await world.member(tenantId, `Gerente ${name}`, grants);
      return {
        tenantId,
        member,
        auth: { Authorization: `Bearer ${member.token}` },
      };
    }

    /** Non-variant KILOGRAMO product: 12 units = untracked 5 + lot 7. */
    async function lotProduct(c: Ctx, over: { unit?: string } = {}) {
      const id = randomUUID();
      await prisma.product.create({
        data: {
          id,
          tenantId: c.tenantId,
          name: 'Croqueta Adulto granel',
          unit: (over.unit ?? 'KILOGRAMO') as 'KILOGRAMO',
          sku: `CROQ-${id.slice(0, 8)}`.toUpperCase(),
          useStock: true,
          useLotsAndExpirations: true,
          quantity: 12,
          minQuantity: 2,
          onlineStockPresentation: 'CUSTOM_QUANTITY',
          onlineStockPresentationCustomQty: 3,
        },
      });
      const lotId = randomUUID();
      await prisma.lot.create({
        data: {
          id: lotId,
          tenantId: c.tenantId,
          productId: id,
          lotNumber: 'L-1',
          quantity: 7,
          expirationDate: new Date(Date.now() + 90 * DAY),
        },
      });
      const priceList = await prisma.priceList.create({
        data: {
          tenantId: c.tenantId,
          productId: id,
          globalPriceListId: publicListId,
          priceCents: 8000,
        },
      });
      await prisma.tierPrice.create({
        data: {
          tenantId: c.tenantId,
          priceListId: priceList.id,
          minQuantity: 5,
          priceCents: 7500,
        },
      });
      return { id, lotId, priceListId: priceList.id };
    }

    async function variantProduct(c: Ctx) {
      const id = randomUUID();
      await prisma.product.create({
        data: {
          id,
          tenantId: c.tenantId,
          name: 'Alimento húmedo granel',
          unit: 'LITRO',
          useStock: true,
          hasVariants: true,
        },
      });
      const priceList = await prisma.priceList.create({
        data: {
          tenantId: c.tenantId,
          productId: id,
          globalPriceListId: publicListId,
          priceCents: 6000,
        },
      });
      const variantIds: string[] = [];
      for (const [name, quantity] of [
        ['Res', 3],
        ['Pollo', 0],
      ] as const) {
        const variantId = randomUUID();
        await prisma.variant.create({
          data: {
            id: variantId,
            tenantId: c.tenantId,
            productId: id,
            name,
            quantity,
            minQuantity: 1,
            barcode: name === 'Res' ? '4006381333931' : null,
          },
        });
        const vp = await prisma.variantPrice.create({
          data: {
            tenantId: c.tenantId,
            variantId,
            priceListId: priceList.id,
            priceCents: 6000,
          },
        });
        await prisma.variantTierPrice.create({
          data: {
            tenantId: c.tenantId,
            variantPriceId: vp.id,
            minQuantity: 2,
            priceCents: 5500,
          },
        });
        variantIds.push(variantId);
      }
      return { id, variantIds };
    }

    const convert = (c: Ctx, productId: string, body: object) =>
      request(server())
        .post(`/products/${productId}/bulk`)
        .set(c.auth)
        .send(body);

    // ---------------------------------------------------------------------------
    // S2 — conversion
    // ---------------------------------------------------------------------------

    it('converts a lot-tracked product to bulk: buckets, minimums, tiers, custom qty and kardex ×1000', async () => {
      const c = await ctx('Granel conversión');
      const p = await lotProduct(c);

      const res = await convert(c, p.id, { soldInBulk: true });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: p.id,
        soldInBulk: true,
        quantityScale: 1000,
        displayUnit: 'kg',
        quantity: 12000,
        quantityDisplay: '12.000',
        minQuantity: 2000,
        minQuantityDisplay: '2.000',
        stockOnHandDisplay: '12.000',
        availableToSellDisplay: '12.000',
        reservedTotalDisplay: '0.000',
      });
      expect(res.body.lots).toEqual([
        expect.objectContaining({
          id: p.lotId,
          quantity: 7000,
          quantityDisplay: '7.000',
        }),
      ]);

      const row = await prisma.product.findUniqueOrThrow({
        where: { id: p.id },
      });
      expect(row).toMatchObject({
        soldInBulk: true,
        quantityScale: 1000,
        quantity: 12000,
        minQuantity: 2000,
        onlineStockPresentationCustomQty: 3000,
      });
      const tier = await prisma.tierPrice.findFirstOrThrow({
        where: { priceListId: p.priceListId },
      });
      expect(tier.minQuantity).toBe(5000);
      expect(
        (await prisma.lot.findUniqueOrThrow({ where: { id: p.lotId } }))
          .quantity,
      ).toBe(7000);

      const movements = await prisma.stockMovement.findMany({
        where: { tenantId: c.tenantId, productId: p.id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      expect(
        movements.map((m) => ({
          type: m.type,
          bucketKind: m.bucketKind,
          delta: m.delta,
          balanceAfter: m.balanceAfter,
          productBalanceAfter: m.productBalanceAfter,
          quantityScale: m.quantityScale,
          groupType: m.groupType,
          groupId: m.groupId,
        })),
      ).toEqual([
        {
          type: 'UNIT_CONVERSION',
          bucketKind: 'LOT',
          delta: 6993,
          balanceAfter: 7000,
          productBalanceAfter: 7005,
          quantityScale: 1000,
          groupType: 'PRODUCT',
          groupId: p.id,
        },
        {
          type: 'UNIT_CONVERSION',
          bucketKind: 'PRODUCT_UNTRACKED',
          delta: 4995,
          balanceAfter: 5000,
          productBalanceAfter: 12000,
          quantityScale: 1000,
          groupType: 'PRODUCT',
          groupId: p.id,
        },
      ]);

      // The kardex read exposes the scale of each row.
      const kardex = await request(server())
        .get(`/inventory/movements?productId=${p.id}`)
        .set(c.auth);
      expect(kardex.status).toBe(200);
      expect(kardex.body.items[0]).toMatchObject({
        type: 'UNIT_CONVERSION',
        quantityScale: 1000,
      });

      // Converting again to the same state is a no-op (no new rows).
      const again = await convert(c, p.id, { soldInBulk: true });
      expect(again.status).toBe(200);
      expect(
        await prisma.stockMovement.count({ where: { productId: p.id } }),
      ).toBe(2);
    });

    it('converts variants (quantity, minQuantity, tiers) and back to units when whole', async () => {
      const c = await ctx('Granel variantes');
      const p = await variantProduct(c);

      const toBulk = await convert(c, p.id, { soldInBulk: true });
      expect(toBulk.status).toBe(200);
      expect(toBulk.body).toMatchObject({
        displayUnit: 'l',
        quantityScale: 1000,
      });
      const res = toBulk.body.variants.find(
        (v: { id: string }) => v.id === p.variantIds[0],
      );
      expect(res).toMatchObject({
        quantity: 3000,
        quantityDisplay: '3.000',
        minQuantity: 1000,
        minQuantityDisplay: '1.000',
      });
      const variants = await prisma.variant.findMany({
        where: { productId: p.id },
        orderBy: { name: 'desc' },
      });
      expect(variants.map((v) => [v.quantity, v.minQuantity])).toEqual([
        [3000, 1000],
        [0, 1000],
      ]);
      const tiers = await prisma.variantTierPrice.findMany({
        where: { tenantId: c.tenantId },
      });
      expect(tiers.map((t) => t.minQuantity)).toEqual([2000, 2000]);
      // Only the non-zero bucket is journaled.
      const conversionRows = await prisma.stockMovement.findMany({
        where: { productId: p.id, type: 'UNIT_CONVERSION' },
      });
      expect(conversionRows).toHaveLength(1);
      expect(conversionRows[0]).toMatchObject({
        bucketKind: 'VARIANT',
        variantId: p.variantIds[0],
        delta: 2997,
        balanceAfter: 3000,
        quantityScale: 1000,
      });

      const back = await convert(c, p.id, { soldInBulk: false });
      expect(back.status).toBe(200);
      expect(back.body).toMatchObject({
        soldInBulk: false,
        quantityScale: 1,
        displayUnit: null,
      });
      const after = await prisma.variant.findUniqueOrThrow({
        where: { id: p.variantIds[0] },
      });
      expect([after.quantity, after.minQuantity]).toEqual([3, 1]);
      const lastRow = await prisma.stockMovement.findFirstOrThrow({
        where: { productId: p.id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      expect(lastRow).toMatchObject({
        type: 'UNIT_CONVERSION',
        delta: -2997,
        balanceAfter: 3,
        quantityScale: 1,
      });
    });

    it('409 BULK_CONVERSION_NOT_WHOLE when a bucket is not a whole number of units; nothing changes', async () => {
      const c = await ctx('Granel no entero');
      const p = await lotProduct(c);
      expect((await convert(c, p.id, { soldInBulk: true })).status).toBe(200);
      // 400 g leave the lot: 6.600 kg is not a whole number of kg.
      await prisma.lot.update({
        where: { id: p.lotId },
        data: { quantity: 6600 },
      });
      await prisma.product.update({
        where: { id: p.id },
        data: { quantity: 11600 },
      });

      const res = await convert(c, p.id, { soldInBulk: false });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        statusCode: 409,
        code: 'BULK_CONVERSION_NOT_WHOLE',
      });
      expect(res.body.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'LOT',
            id: p.lotId,
            quantity: 6600,
            quantityDisplay: '6.600',
          }),
        ]),
      );
      const row = await prisma.product.findUniqueOrThrow({
        where: { id: p.id },
      });
      expect(row).toMatchObject({ soldInBulk: true, quantityScale: 1000 });
    });

    it('only KILOGRAMO / LITRO products, never services (422); 409 on a stale expectedVersion', async () => {
      const c = await ctx('Granel unidades');
      for (const unit of ['UNIDAD', 'GRAMO']) {
        const p = await lotProduct(c, { unit });
        const res = await convert(c, p.id, { soldInBulk: true });
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('BULK_UNIT_NOT_ALLOWED');
      }
      const serviceId = randomUUID();
      await prisma.product.create({
        data: {
          id: serviceId,
          tenantId: c.tenantId,
          name: 'Baño',
          type: 'SERVICE',
          unit: 'KILOGRAMO',
          useStock: false,
        },
      });
      const service = await convert(c, serviceId, { soldInBulk: true });
      expect(service.status).toBe(422);
      expect(service.body.code).toBe('BULK_NOT_ALLOWED_FOR_SERVICE');

      const p = await lotProduct(c);
      const stale = await convert(c, p.id, {
        soldInBulk: true,
        expectedVersion: 99,
      });
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({
        code: 'BULK_VERSION_CONFLICT',
        currentVersion: 0,
      });
      const bad = await convert(c, p.id, { soldInBulk: 'yes' });
      expect(bad.status).toBe(400);
      const missing = await request(server())
        .post(`/products/${randomUUID()}/bulk`)
        .set(c.auth)
        .send({ soldInBulk: true });
      expect(missing.status).toBe(404);
    });

    it('409 BULK_CONVERSION_BLOCKED while drafts, quotations, deferred holds or backorders reference the product', async () => {
      const c = await ctx('Granel bloqueos');
      const p = await lotProduct(c);

      // Draft sale with a line of the product.
      const sale = await prisma.sale.create({
        data: { tenantId: c.tenantId, userId: c.member.userId },
      });
      await prisma.saleItem.create({
        data: {
          tenantId: c.tenantId,
          saleId: sale.id,
          productId: p.id,
          productName: 'Croqueta',
          quantity: 1,
          unitPriceCents: 8000,
        },
      });
      // Open quotation.
      const quotation = await prisma.quotation.create({
        data: {
          tenantId: c.tenantId,
          sellerUserId: c.member.userId,
          status: 'SENT',
        },
      });
      await prisma.quotationItem.create({
        data: {
          tenantId: c.tenantId,
          quotationId: quotation.id,
          productId: p.id,
          productName: 'Croqueta',
          quantity: 2,
          unitPriceCents: 8000,
        },
      });
      // Deferred-sale hold (SALE_RESERVE not released).
      await prisma.stockMovement.create({
        data: {
          tenantId: c.tenantId,
          productId: p.id,
          productName: 'Croqueta',
          bucketKind: 'PRODUCT_UNTRACKED',
          type: 'SALE_RESERVE',
          delta: -1,
          balanceAfter: 4,
          productBalanceAfter: 11,
          groupType: 'SALE',
          groupId: randomUUID(),
          actorDisplayName: 'Caja',
        },
      });
      // Active backorder.
      const customer = await prisma.customer.create({
        data: { tenantId: c.tenantId, firstName: 'Ana' },
      });
      const decision = await prisma.humanDecision.create({
        data: {
          tenantId: c.tenantId,
          source: 'houndfe-chatbot',
          sourceRequestId: randomUUID(),
          type: 'RESTOCK',
          canonicalRequestHash: 'h'.repeat(64),
          submittedCredentialId: 'cred',
          branchId: c.tenantId,
          branchName: 'Centro',
          productId: p.id,
          productName: 'Croqueta',
          variantId: null,
          status: 'RESOLVED',
          version: 2,
          resolutionAction: 'PROVIDE_RESTOCK_ESTIMATE',
          restockDays: 7,
          resolutionRequestId: randomUUID(),
          resolvedAt: new Date(Date.now() - DAY),
          resolvedByActorId: 'actor',
          resolvedByDisplayName: 'Gerente',
        },
      });
      await prisma.backorder.create({
        data: {
          tenantId: c.tenantId,
          folio: 'BO-990001',
          customerId: customer.id,
          productId: p.id,
          quantity: 1,
          referencePriceCents: 8000,
          scheduledAt: new Date(),
          estimatedArrivalDays: 7,
          estimatedAt: new Date(Date.now() + 7 * DAY),
          sourceDecisionId: decision.id,
          idempotencyKey: randomUUID(),
          requestHash: 'a'.repeat(64),
        },
      });

      const res = await convert(c, p.id, { soldInBulk: true });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('BULK_CONVERSION_BLOCKED');
      const kinds = (
        res.body.blockers as Array<{ kind: string; count: number }>
      )
        .map((b) => [b.kind, b.count])
        .sort();
      expect(kinds).toEqual([
        ['ACTIVE_BACKORDERS', 1],
        ['DEFERRED_SALE_HOLDS', 1],
        ['DRAFT_SALES', 1],
        ['OPEN_QUOTATIONS', 1],
      ]);
      const row = await prisma.product.findUniqueOrThrow({
        where: { id: p.id },
      });
      expect(row).toMatchObject({ soldInBulk: false, quantity: 12 });
      expect(
        await prisma.stockMovement.count({
          where: { productId: p.id, type: 'UNIT_CONVERSION' },
        }),
      ).toBe(0);
    });

    it('403 without update:Product; nothing written', async () => {
      const c = await ctx('Granel lectura', ['Product:read']);
      const p = await lotProduct(c);
      const res = await convert(c, p.id, { soldInBulk: true });
      expect(res.status).toBe(403);
      expect(
        (await prisma.product.findUniqueOrThrow({ where: { id: p.id } }))
          .quantityScale,
      ).toBe(1);
    });

    // ---------------------------------------------------------------------------
    // S5 — presentations
    // ---------------------------------------------------------------------------

    it('presentations CRUD: computed / fixed price, archive and restore, detail lists the active ones', async () => {
      const c = await ctx('Granel presentaciones');
      const p = await lotProduct(c);
      const base = `/products/${p.id}/presentations`;

      const notBulk = await request(server())
        .post(base)
        .set(c.auth)
        .send({ name: 'Bolsa 400 g', baseQuantityKg: '0.4' });
      expect(notBulk.status).toBe(422);
      expect(notBulk.body.code).toBe('PRODUCT_NOT_BULK');

      expect((await convert(c, p.id, { soldInBulk: true })).status).toBe(200);

      const created = await request(server())
        .post(base)
        .set(c.auth)
        .send({ name: '  Bolsa 400 g ', baseQuantityKg: '0.4' });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        productId: p.id,
        variantId: null,
        name: 'Bolsa 400 g',
        baseQuantity: 400,
        baseQuantityDisplay: '0.400',
        displayUnit: 'kg',
        fixedPriceCents: null,
        priceCents: 3200,
        priceSource: 'COMPUTED',
        archivedAt: null,
        position: 0,
      });

      const fixed = await request(server()).post(base).set(c.auth).send({
        name: 'Costal 1 kg',
        baseQuantity: 1000,
        fixedPriceCents: 7800,
        sku: 'croq-1kg',
        barcode: '036000291452',
      });
      expect(fixed.status).toBe(201);
      expect(fixed.body).toMatchObject({
        baseQuantity: 1000,
        priceCents: 7800,
        priceSource: 'FIXED',
        sku: 'CROQ-1KG',
        barcode: '036000291452',
        position: 1,
      });

      for (const body of [
        { name: 'Sin cantidad' },
        { name: 'Ambas', baseQuantity: 400, baseQuantityKg: '0.4' },
        { name: 'Decimales', baseQuantityKg: '0.0004' },
        { name: 'x'.repeat(61), baseQuantity: 400 },
        { name: 'Cero', baseQuantity: 0 },
        { name: 'Precio', baseQuantity: 400, fixedPriceCents: 0 },
      ]) {
        const res = await request(server()).post(base).set(c.auth).send(body);
        expect(res.status).toBe(400);
      }

      const patched = await request(server())
        .patch(`${base}/${fixed.body.id}`)
        .set(c.auth)
        .send({ fixedPriceCents: null, name: 'Costal 1 kg (precio lista)' });
      expect(patched.status).toBe(200);
      expect(patched.body).toMatchObject({
        name: 'Costal 1 kg (precio lista)',
        priceCents: 8000,
        priceSource: 'COMPUTED',
      });

      const archived = await request(server())
        .delete(`${base}/${created.body.id}`)
        .set(c.auth);
      expect(archived.status).toBe(200);
      expect(archived.body.archivedAt).toEqual(expect.any(String));

      const list = await request(server()).get(base).set(c.auth);
      expect(list.status).toBe(200);
      expect(list.body.map((x: { id: string }) => x.id)).toEqual([
        fixed.body.id,
      ]);
      const all = await request(server())
        .get(`${base}?archived=include`)
        .set(c.auth);
      expect(all.body).toHaveLength(2);

      const restored = await request(server())
        .patch(`${base}/${created.body.id}`)
        .set(c.auth)
        .send({ archived: false });
      expect(restored.status).toBe(200);
      expect(restored.body.archivedAt).toBeNull();

      const detail = await request(server())
        .get(`/products/${p.id}`)
        .set(c.auth);
      expect(detail.status).toBe(200);
      expect(
        detail.body.presentations.map((x: { name: string }) => x.name),
      ).toEqual(['Bolsa 400 g', 'Costal 1 kg (precio lista)']);

      // Going back to units is blocked while active presentations exist.
      const back = await convert(c, p.id, { soldInBulk: false });
      expect(back.status).toBe(409);
      expect(back.body.code).toBe('BULK_CONVERSION_BLOCKED');
      expect(back.body.blockers).toEqual([
        { kind: 'ACTIVE_PRESENTATIONS', count: 2 },
      ]);

      const otherProduct = await request(server())
        .patch(`/products/${randomUUID()}/presentations/${created.body.id}`)
        .set(c.auth)
        .send({ name: 'x' });
      expect(otherProduct.status).toBe(404);
    });

    it('presentation of a variant product requires a variant of that product', async () => {
      const c = await ctx('Granel presentación variante');
      const p = await variantProduct(c);
      expect((await convert(c, p.id, { soldInBulk: true })).status).toBe(200);
      const base = `/products/${p.id}/presentations`;

      const noVariant = await request(server())
        .post(base)
        .set(c.auth)
        .send({ name: 'Litro', baseQuantity: 1000 });
      expect(noVariant.status).toBe(422);
      expect(noVariant.body.code).toBe('PRESENTATION_VARIANT_REQUIRED');

      const ok = await request(server()).post(base).set(c.auth).send({
        name: 'Litro',
        baseQuantity: 1000,
        variantId: p.variantIds[0],
      });
      expect(ok.status).toBe(201);
      expect(ok.body).toMatchObject({
        variantId: p.variantIds[0],
        priceCents: 6000,
        displayUnit: 'l',
      });
    });

    it('SKU and barcode (UPC/EAN twins) are unique across presentations, products and variants', async () => {
      const c = await ctx('Granel códigos');
      const p = await lotProduct(c);
      const v = await variantProduct(c);
      expect((await convert(c, p.id, { soldInBulk: true })).status).toBe(200);
      const base = `/products/${p.id}/presentations`;
      const productRow = await prisma.product.findUniqueOrThrow({
        where: { id: p.id },
      });

      const skuOfProduct = await request(server()).post(base).set(c.auth).send({
        name: 'Bolsa',
        baseQuantity: 400,
        sku: productRow.sku?.toLowerCase(),
      });
      expect(skuOfProduct.status).toBe(409);
      expect(skuOfProduct.body.code).toBe('SKU_IN_USE');

      const barcodeOfVariant = await request(server())
        .post(base)
        .set(c.auth)
        .send({ name: 'Bolsa', baseQuantity: 400, barcode: '4006381333931' });
      expect(barcodeOfVariant.status).toBe(409);
      expect(barcodeOfVariant.body).toMatchObject({
        code: 'BARCODE_IN_USE',
        owner: { productId: v.id, variantId: v.variantIds[0] },
      });

      const invalid = await request(server())
        .post(base)
        .set(c.auth)
        .send({ name: 'Bolsa', baseQuantity: 400, barcode: '4006381333932' });
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe('BARCODE_INVALID');

      const held = await request(server()).post(base).set(c.auth).send({
        name: 'Bolsa',
        baseQuantity: 400,
        sku: 'BOLSA-400',
        barcode: '036000291452',
      });
      expect(held.status).toBe(201);

      // A second presentation cannot take the code or its EAN-13 twin.
      const twin = await request(server())
        .post(base)
        .set(c.auth)
        .send({ name: 'Otra', baseQuantity: 500, barcode: '0036000291452' });
      expect(twin.status).toBe(409);
      expect(twin.body.owner).toMatchObject({
        productId: p.id,
        presentationId: held.body.id,
      });
      const sameSku = await request(server())
        .post(base)
        .set(c.auth)
        .send({ name: 'Otra', baseQuantity: 500, sku: 'bolsa-400' });
      expect(sameSku.status).toBe(409);

      // Products and variants cannot take a presentation's codes either.
      const productBarcode = await request(server())
        .patch(`/products/${v.id}/variants/${v.variantIds[1]}/barcode`)
        .set(c.auth)
        .send({ barcode: '036000291452' });
      expect(productBarcode.status).toBe(409);
      expect(productBarcode.body.owner).toMatchObject({
        presentationId: held.body.id,
      });
      const productSku = await request(server())
        .post('/products')
        .set(c.auth)
        .send({ name: 'Otro', sku: 'bolsa-400' });
      expect(productSku.status).toBe(409);

      // Updating a presentation keeps its own codes.
      const own = await request(server())
        .patch(`${base}/${held.body.id}`)
        .set(c.auth)
        .send({ sku: 'BOLSA-400', barcode: '036000291452', name: 'Bolsa 400' });
      expect(own.status).toBe(200);
    });

    // ---------------------------------------------------------------------------
    // S6 — reads
    // ---------------------------------------------------------------------------

    it('reads expose the display fields; integer products keep their previous values', async () => {
      const c = await ctx('Granel lecturas');
      const bulk = await lotProduct(c);
      expect((await convert(c, bulk.id, { soldInBulk: true })).status).toBe(
        200,
      );
      const plainId = randomUUID();
      await prisma.product.create({
        data: {
          id: plainId,
          tenantId: c.tenantId,
          name: 'Arena para gato',
          useStock: true,
          quantity: 7,
          minQuantity: 2,
        },
      });
      const variant = await variantProduct(c);

      const list = await request(server()).get('/products').set(c.auth);
      expect(list.status).toBe(200);
      const byId = (id: string) =>
        list.body.find((row: { id: string }) => row.id === id);
      expect(byId(bulk.id)).toMatchObject({
        soldInBulk: true,
        quantityScale: 1000,
        displayUnit: 'kg',
        quantity: 12000,
        quantityDisplay: '12.000',
        minQuantityDisplay: '2.000',
        stockOnHandDisplay: '12.000',
      });
      expect(byId(plainId)).toMatchObject({
        soldInBulk: false,
        quantityScale: 1,
        displayUnit: null,
        quantity: 7,
        quantityDisplay: '7',
        minQuantity: 2,
        minQuantityDisplay: '2',
        stockOnHand: 7,
        stockOnHandDisplay: '7',
        availableToSellDisplay: '7',
        reservedTotalDisplay: '0',
      });
      expect(byId(variant.id)).toMatchObject({
        soldInBulk: false,
        variantStockTotal: 3,
        variantStockTotalDisplay: '3',
        quantityDisplay: '0',
      });

      const variants = await request(server())
        .get(`/products/${variant.id}/variants`)
        .set(c.auth);
      expect(variants.status).toBe(200);
      expect(variants.body[0]).toMatchObject({
        quantityScale: 1,
        displayUnit: null,
        quantityDisplay: expect.any(String),
      });

      const pos = await request(server())
        .get('/sales/pos-catalog?limit=50')
        .set(c.auth);
      expect(pos.status).toBe(200);
      const posBulk = pos.body.items.find(
        (item: { id: string }) => item.id === bulk.id,
      );
      expect(posBulk).toMatchObject({
        soldInBulk: true,
        quantityScale: 1000,
        displayUnit: 'kg',
        stock: {
          quantity: 12000,
          quantityDisplay: '12.000',
          minQuantityDisplay: '2.000',
          stockOnHandDisplay: '12.000',
          availableToSellDisplay: '12.000',
          reservedTotalDisplay: '0.000',
        },
      });
      const posPlain = pos.body.items.find(
        (item: { id: string }) => item.id === plainId,
      );
      expect(posPlain).toMatchObject({
        soldInBulk: false,
        quantityScale: 1,
        displayUnit: null,
        stock: { quantity: 7, quantityDisplay: '7' },
      });
      const posVariant = pos.body.items.find(
        (item: { id: string }) => item.id === variant.id,
      );
      expect(posVariant.variants[0].stock).toMatchObject({
        quantityDisplay: expect.any(String),
      });

      const posOne = await request(server())
        .get(`/sales/pos-catalog/${bulk.id}`)
        .set(c.auth);
      expect(posOne.status).toBe(200);
      expect(posOne.body.stock.quantityDisplay).toBe('12.000');

      const stock = await request(server())
        .get(`/inventory/products/${bulk.id}/stock`)
        .set(c.auth);
      expect(stock.status).toBe(200);
      expect(stock.body.product).toMatchObject({
        quantity: 12000,
        soldInBulk: true,
        quantityScale: 1000,
        displayUnit: 'kg',
        quantityDisplay: '12.000',
        stockOnHandDisplay: '12.000',
        sellableDisplay: '12.000',
        untracked: { quantity: 5000, quantityDisplay: '5.000' },
      });
      expect(stock.body.lots[0]).toMatchObject({
        quantity: 7000,
        quantityDisplay: '7.000',
      });
      const plainStock = await request(server())
        .get(`/inventory/products/${plainId}/stock`)
        .set(c.auth);
      expect(plainStock.body.product).toMatchObject({
        quantity: 7,
        quantityScale: 1,
        displayUnit: null,
        quantityDisplay: '7',
      });
    });
  },
);
