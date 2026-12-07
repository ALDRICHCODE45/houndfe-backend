/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- supertest bodies are untyped JSON */
/**
 * barcode-assignment / T1 (S1–S4) against REAL PostgreSQL through the real
 * JWT → tenant → CASL chain and the production validation pipe:
 *
 *  - S1: update:ProductBarcode OR update:Product; the narrow permission never
 *    opens PATCH /products/:id nor any other field;
 *  - S2: PATCH /products/:id/barcode and /products/:id/variants/:variantId/
 *    barcode, format rule, 409 BARCODE_IN_USE with the owner (also a
 *    UPC-A ↔ EAN-13 twin), race-safe under a concurrent double assign
 *    (product vs product AND product vs variant), GET /search exact finds the
 *    code right away, tenant isolation (404);
 *  - S3: GET /products/barcode-queue;
 *  - S4: {barcode: null} removes the code;
 *  - the product form (POST/PATCH products and variants) keeps its trim-only
 *    format and its error contract, but shares the advisory lock and the
 *    twin-aware owner check (race-safe against these endpoints).
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BackordersModule } from '../../backorders/backorders.module';
import { SearchModule } from '../../search/search.module';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../../delivery-zones/test-support/delivery-zone-world';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

// Valid GS1 codes (check digit verified).
const EAN13_A = '7501000000012';
const EAN13_B = '7501000000029';
const EAN13_C = '7501000000036';
const UPCA = '036000291452';
const UPCA_AS_EAN13 = '0036000291452';

describeIfDb('product barcode assignment (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const categoryIds: string[] = [];
  let app: INestApplication;
  const server = () => app.getHttpServer() as App;
  const auth = (m: SeededMember) => ({ Authorization: `Bearer ${m.token}` });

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
              JWT_REFRESH_SECRET: 'product-barcode-refresh',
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
        SearchModule,
      ],
    });
  });

  afterEach(async () => {
    await world.cleanup();
    if (categoryIds.length > 0) {
      await prisma.category.deleteMany({ where: { id: { in: categoryIds } } });
      categoryIds.length = 0;
    }
  });

  afterAll(async () => {
    await app?.close();
    await disconnectWorldPrisma();
  });

  // ── fixtures ──────────────────────────────────────────────────────────
  const simple = async (
    tenantId: string,
    name: string,
    data: Record<string, unknown> = {},
  ) => {
    const id = randomUUID();
    await prisma.product.create({ data: { id, tenantId, name, ...data } });
    return id;
  };
  const withVariants = async (
    tenantId: string,
    name: string,
    variants: Array<{ name: string; sku?: string; barcode?: string }>,
    data: Record<string, unknown> = {},
  ) => {
    const id = randomUUID();
    await prisma.product.create({
      data: { id, tenantId, name, hasVariants: true, ...data },
    });
    const variantIds: string[] = [];
    for (const v of variants) {
      const variantId = randomUUID();
      await prisma.variant.create({
        data: { id: variantId, tenantId, productId: id, ...v },
      });
      variantIds.push(variantId);
    }
    return { id, variantIds };
  };
  const productBarcode = async (id: string) =>
    (await prisma.product.findUniqueOrThrow({ where: { id } })).barcode;
  const variantBarcode = async (id: string) =>
    (await prisma.variant.findUniqueOrThrow({ where: { id } })).barcode;
  const assign = (m: SeededMember, productId: string, barcode: unknown) =>
    request(server())
      .patch(`/products/${productId}/barcode`)
      .set(auth(m))
      .send({ barcode });
  const assignVariant = (
    m: SeededMember,
    productId: string,
    variantId: string,
    barcode: unknown,
  ) =>
    request(server())
      .patch(`/products/${productId}/variants/${variantId}/barcode`)
      .set(auth(m))
      .send({ barcode });
  const searchExact = async (m: SeededMember, q: string) =>
    (await request(server()).get('/search').query({ q }).set(auth(m))).body
      .exact;

  const cashierGrants = ['Product:read', 'ProductBarcode:update'];

  // ── S1 + S2: assignment ───────────────────────────────────────────────
  it('S2: a cashier (read:Product + update:ProductBarcode) assigns a trimmed EAN-13; GET /search exact finds it right away', async () => {
    const tenantId = await world.tenant('Barcode A');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const productId = await simple(tenantId, 'Croquetas Gato', { sku: 'CRQ-1' });

    expect(await searchExact(cashier, EAN13_A)).toBeNull();

    const res = await assign(cashier, productId, `  ${EAN13_A}\t`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      productId,
      variantId: null,
      name: 'Croquetas Gato',
      variantName: null,
      sku: 'CRQ-1',
      barcode: EAN13_A,
      format: 'EAN_13',
    });
    expect(await productBarcode(productId)).toBe(EAN13_A);

    const exact = await searchExact(cashier, EAN13_A);
    expect(exact).toEqual({
      scope: 'products',
      item: expect.objectContaining({
        id: productId,
        match: { field: 'barcode', value: EAN13_A },
      }),
    });
  });

  it('S2: assigns a variant barcode; search exact returns the variant row', async () => {
    const tenantId = await world.tenant('Barcode V');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const { id, variantIds } = await withVariants(tenantId, 'Arena', [
      { name: '10 kg', sku: 'AR-10' },
      { name: '5 kg' },
    ]);

    const res = await assignVariant(cashier, id, variantIds[0], 'ARENA-10KG');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      productId: id,
      variantId: variantIds[0],
      name: 'Arena',
      variantName: '10 kg',
      sku: 'AR-10',
      barcode: 'ARENA-10KG',
      format: 'FREE',
    });
    expect(await variantBarcode(variantIds[0])).toBe('ARENA-10KG');
    expect(await variantBarcode(variantIds[1])).toBeNull();
    expect(await productBarcode(id)).toBeNull();

    const exact = await searchExact(cashier, 'ARENA-10KG');
    expect(exact).toEqual({
      scope: 'products',
      item: expect.objectContaining({
        id: variantIds[0],
        meta: expect.objectContaining({ productId: id, variantId: variantIds[0] }),
      }),
    });
  });

  it('S1: the writes need read:Product AND (update:ProductBarcode OR update:Product), as the queue; a denied write writes nothing', async () => {
    const tenantId = await world.tenant('Barcode perms');
    const productId = await simple(tenantId, 'Collar');
    const { id, variantIds } = await withVariants(tenantId, 'Arena', [{ name: 'Chico' }]);
    const cases: Array<[string[], number]> = [
      [['Product:read'], 403],
      // R1-001: the 409 discloses the owner → read:Product is required too.
      [['ProductBarcode:update'], 403],
      [['Product:update'], 403],
      [['Product:read', 'Product:update'], 200],
      [['Product:read', 'ProductBarcode:update'], 200],
    ];
    for (const [grants, status] of cases) {
      const m = await world.member(tenantId, `M ${grants.join(' ')}`, grants);
      const code = status === 200 ? `PERM-${grants.join('-')}` : EAN13_A;
      const res = await assign(m, productId, code);
      const resV = await assignVariant(m, id, variantIds[0], `${code}-V`);
      expect([grants, res.status, resV.status]).toEqual([grants, status, status]);
      if (status === 403) {
        expect(await productBarcode(productId)).not.toBe(EAN13_A);
        expect(await variantBarcode(variantIds[0])).not.toBe(`${EAN13_A}-V`);
      }
    }
  });

  it('S1: update:ProductBarcode never opens PATCH /products/:id nor any other field of the barcode route', async () => {
    const tenantId = await world.tenant('Barcode narrow');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const productId = await simple(tenantId, 'Correa', { sku: 'COR-1' });

    const edit = await request(server())
      .patch(`/products/${productId}`)
      .set(auth(cashier))
      .send({ barcode: EAN13_A });
    expect(edit.status).toBe(403);

    const smuggled = await request(server())
      .patch(`/products/${productId}/barcode`)
      .set(auth(cashier))
      .send({ barcode: EAN13_A, name: 'Hackeado', sku: 'X' });
    expect(smuggled.status).toBe(400);

    const row = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
    expect(row).toMatchObject({ name: 'Correa', sku: 'COR-1', barcode: null });
  });

  // ── S2: target mismatch ───────────────────────────────────────────────
  it('S2: product-level code on a product with variants → 422 PRODUCT_HAS_VARIANTS; nothing written', async () => {
    const tenantId = await world.tenant('Barcode mismatch');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const { id, variantIds } = await withVariants(tenantId, 'Arena', [{ name: '10 kg' }]);

    const res = await assign(cashier, id, EAN13_A);
    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      statusCode: 422,
      code: 'PRODUCT_HAS_VARIANTS',
      message:
        'This product has variants: assign the barcode to each variant (PATCH /products/:id/variants/:variantId/barcode)',
    });
    expect(await productBarcode(id)).toBeNull();
    expect(await variantBarcode(variantIds[0])).toBeNull();
  });

  it('S2: variant route on a product without variants → 422 PRODUCT_HAS_NO_VARIANTS; nothing written', async () => {
    const tenantId = await world.tenant('Barcode no variants');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const productId = await simple(tenantId, 'Pelota');
    // A leftover variant row under a product that no longer has variants.
    const variantId = randomUUID();
    await prisma.variant.create({
      data: { id: variantId, tenantId, productId, name: 'Roja' },
    });

    const res = await assignVariant(cashier, productId, variantId, EAN13_A);
    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      statusCode: 422,
      code: 'PRODUCT_HAS_NO_VARIANTS',
      message:
        'This product has no variants: assign the barcode to the product (PATCH /products/:id/barcode)',
    });
    expect(await variantBarcode(variantId)).toBeNull();
  });

  it('S2: a SERVICE cannot have a barcode → 422 SERVICE_CANNOT_HAVE_BARCODE', async () => {
    const tenantId = await world.tenant('Barcode service');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const productId = await simple(tenantId, 'Baño', {
      type: 'SERVICE',
      useStock: false,
    });

    const res = await assign(cashier, productId, EAN13_A);
    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      statusCode: 422,
      code: 'SERVICE_CANNOT_HAVE_BARCODE',
      message: 'SERVICE products cannot have a barcode',
    });
    expect(await productBarcode(productId)).toBeNull();
  });

  it('R3-002: the variant route on a SERVICE parent → 422 SERVICE_CANNOT_HAVE_BARCODE, as the product route', async () => {
    const tenantId = await world.tenant('Barcode service variant');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    // A leftover variant row under a SERVICE (whatever its hasVariants flag).
    const { id, variantIds } = await withVariants(tenantId, 'Baño', [{ name: 'Chico' }], {
      type: 'SERVICE',
      useStock: false,
    });

    const res = await assignVariant(cashier, id, variantIds[0], EAN13_A);
    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      statusCode: 422,
      code: 'SERVICE_CANNOT_HAVE_BARCODE',
      message: 'SERVICE products cannot have a barcode',
    });
    expect(await variantBarcode(variantIds[0])).toBeNull();
  });

  it('R3-003: {barcode: null} removes a leftover code under a SERVICE (both routes); assigning stays 422', async () => {
    const tenantId = await world.tenant('Barcode service removal');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    // Leftovers written below the app rules (old data).
    const serviceId = await simple(tenantId, 'Corte', {
      type: 'SERVICE',
      useStock: false,
      barcode: EAN13_A,
    });
    const { id, variantIds } = await withVariants(
      tenantId,
      'Baño',
      [{ name: 'Chico', barcode: UPCA }],
      { type: 'SERVICE', useStock: false, hasVariants: false },
    );

    const product = await assign(cashier, serviceId, null);
    expect(product.status).toBe(200);
    expect(product.body).toMatchObject({ barcode: null, format: null });
    expect(await productBarcode(serviceId)).toBeNull();

    const variant = await assignVariant(cashier, id, variantIds[0], null);
    expect(variant.status).toBe(200);
    expect(variant.body).toMatchObject({
      variantId: variantIds[0],
      barcode: null,
      format: null,
    });
    expect(await variantBarcode(variantIds[0])).toBeNull();

    const again = await assignVariant(cashier, id, variantIds[0], EAN13_A);
    expect(again.status).toBe(422);
    expect(again.body.code).toBe('SERVICE_CANNOT_HAVE_BARCODE');
    expect(await variantBarcode(variantIds[0])).toBeNull();
  });

  // ── S2: format ────────────────────────────────────────────────────────
  it.each([
    ['7501000000013', 'CHECKSUM', 'Invalid barcode: wrong GS1 check digit'],
    ['AB\u0007C', 'CONTROL_CHARACTER', 'Invalid barcode: control characters are not allowed'],
    ['CAFÉ', 'NON_ASCII', 'Invalid barcode: only printable ASCII characters are allowed'],
    ['   ', 'EMPTY', 'Invalid barcode: empty (send null to remove it)'],
    ['A'.repeat(49), 'TOO_LONG', 'Invalid barcode: at most 48 characters'],
  ])('S2: %j → 400 BARCODE_INVALID %s; nothing written', async (code, reason, message) => {
    const tenantId = await world.tenant('Barcode format');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const productId = await simple(tenantId, 'Plato', { barcode: EAN13_C });

    const res = await assign(cashier, productId, code);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ statusCode: 400, code: 'BARCODE_INVALID', reason, message });
    expect(await productBarcode(productId)).toBe(EAN13_C);
  });

  it('S2: a missing or non-string barcode → 400 (validation pipe); nothing written', async () => {
    const tenantId = await world.tenant('Barcode dto');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const productId = await simple(tenantId, 'Plato');
    for (const body of [{}, { barcode: 7501000000012 }]) {
      const res = await request(server())
        .patch(`/products/${productId}/barcode`)
        .set(auth(cashier))
        .send(body);
      expect(res.status).toBe(400);
    }
    expect(await productBarcode(productId)).toBeNull();
  });

  // ── S2: uniqueness ────────────────────────────────────────────────────
  it('S2: a code held by another product → 409 BARCODE_IN_USE with the owner; nothing written', async () => {
    const tenantId = await world.tenant('Barcode dup');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const owner = await simple(tenantId, 'Croquetas Perro', { barcode: EAN13_A });
    const target = await simple(tenantId, 'Croquetas Gato', { barcode: EAN13_C });

    const res = await assign(cashier, target, EAN13_A);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      statusCode: 409,
      code: 'BARCODE_IN_USE',
      message: 'This barcode is already assigned to another product or variant',
      owner: {
        productId: owner,
        variantId: null,
        name: 'Croquetas Perro',
        variantName: null,
      },
    });
    expect(await productBarcode(target)).toBe(EAN13_C);
    expect(await productBarcode(owner)).toBe(EAN13_A);
  });

  it('S2: a code held by a variant → 409 with the variant owner; assigning it to a sibling variant too', async () => {
    const tenantId = await world.tenant('Barcode dup variant');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const { id, variantIds } = await withVariants(tenantId, 'Arena', [
      { name: '10 kg', barcode: EAN13_A },
      { name: '5 kg' },
    ]);
    const simpleId = await simple(tenantId, 'Pala');
    const owner = { productId: id, variantId: variantIds[0], name: 'Arena', variantName: '10 kg' };

    const fromProduct = await assign(cashier, simpleId, EAN13_A);
    expect(fromProduct.status).toBe(409);
    expect(fromProduct.body.owner).toEqual(owner);

    const fromSibling = await assignVariant(cashier, id, variantIds[1], EAN13_A);
    expect(fromSibling.status).toBe(409);
    expect(fromSibling.body.code).toBe('BARCODE_IN_USE');
    expect(fromSibling.body.owner).toEqual(owner);

    expect(await productBarcode(simpleId)).toBeNull();
    expect(await variantBarcode(variantIds[1])).toBeNull();
  });

  it('S2: a UPC-A ↔ EAN-13 twin (what GET /search exact treats as the same code) → 409', async () => {
    const tenantId = await world.tenant('Barcode twin');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const owner = await simple(tenantId, 'Juguete', { barcode: UPCA });
    const target = await simple(tenantId, 'Juguete 2');

    const res = await assign(cashier, target, UPCA_AS_EAN13);
    expect(res.status).toBe(409);
    expect(res.body.owner).toEqual({
      productId: owner,
      variantId: null,
      name: 'Juguete',
      variantName: null,
    });
    expect(await productBarcode(target)).toBeNull();
  });

  it('S2: re-assigning the code a product already holds is idempotent (200, unchanged)', async () => {
    const tenantId = await world.tenant('Barcode same');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const productId = await simple(tenantId, 'Plato', { barcode: EAN13_A });

    const res = await assign(cashier, productId, EAN13_A);
    expect(res.status).toBe(200);
    expect(res.body.barcode).toBe(EAN13_A);
    expect(await productBarcode(productId)).toBe(EAN13_A);
  });

  it('S2: the same code in ANOTHER tenant is allowed (uniqueness is per tenant)', async () => {
    const tenantA = await world.tenant('Barcode tenant A');
    const tenantB = await world.tenant('Barcode tenant B');
    const cashierB = await world.member(tenantB, 'Cajero B', cashierGrants);
    await simple(tenantA, 'Croquetas', { barcode: EAN13_A });
    const productB = await simple(tenantB, 'Croquetas');

    const res = await assign(cashierB, productB, EAN13_A);
    expect(res.status).toBe(200);
    expect(await productBarcode(productB)).toBe(EAN13_A);
  });

  it('S2: concurrent double assign to two products → exactly one 200 and one 409; one holder', async () => {
    const tenantId = await world.tenant('Barcode race');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const p1 = await simple(tenantId, 'Uno');
    const p2 = await simple(tenantId, 'Dos');

    const results = await Promise.all([
      assign(cashier, p1, EAN13_B),
      assign(cashier, p2, EAN13_B),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const loser = results.find((r) => r.status === 409)!;
    const winner = results.find((r) => r.status === 200)!;
    expect(loser.body.code).toBe('BARCODE_IN_USE');
    expect(loser.body.owner.productId).toBe(winner.body.productId);
    expect(
      await prisma.product.count({ where: { tenantId, barcode: EAN13_B } }),
    ).toBe(1);
  });

  it('S2: concurrent double assign to a product and a variant (two tables) → one 200, one 409; one holder', async () => {
    const tenantId = await world.tenant('Barcode race x');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const p1 = await simple(tenantId, 'Uno');
    const { id, variantIds } = await withVariants(tenantId, 'Dos', [{ name: 'Azul' }]);

    const results = await Promise.all([
      assign(cashier, p1, UPCA),
      // The EAN-13 twin: the lock key is shared too.
      assignVariant(cashier, id, variantIds[0], UPCA_AS_EAN13),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const holders =
      (await prisma.product.count({
        where: { tenantId, barcode: { in: [UPCA, UPCA_AS_EAN13] } },
      })) +
      (await prisma.variant.count({
        where: { tenantId, barcode: { in: [UPCA, UPCA_AS_EAN13] } },
      }));
    expect(holders).toBe(1);
  });

  // ── S2: tenant isolation ──────────────────────────────────────────────
  it('S2: a product or variant of another tenant → 404; nothing written', async () => {
    const tenantA = await world.tenant('Barcode iso A');
    const tenantB = await world.tenant('Barcode iso B');
    const cashierB = await world.member(tenantB, 'Cajero B', cashierGrants);
    const productA = await simple(tenantA, 'Ajeno');
    const { id, variantIds } = await withVariants(tenantA, 'Ajeno V', [{ name: 'Rojo' }]);

    const res = await assign(cashierB, productA, EAN13_A);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      statusCode: 404,
      code: 'PRODUCT_NOT_FOUND',
      message: 'Product not found',
    });
    const resV = await assignVariant(cashierB, id, variantIds[0], EAN13_A);
    expect(resV.status).toBe(404);
    expect(resV.body.code).toBe('PRODUCT_NOT_FOUND');
    // Unknown variant of an own product.
    const own = await withVariants(tenantB, 'Propio', [{ name: 'Azul' }]);
    const resOwn = await assignVariant(cashierB, own.id, variantIds[0], EAN13_A);
    expect(resOwn.status).toBe(404);
    expect(resOwn.body).toEqual({
      statusCode: 404,
      code: 'VARIANT_NOT_FOUND',
      message: 'Variant not found',
    });

    expect(await productBarcode(productA)).toBeNull();
    expect(await variantBarcode(variantIds[0])).toBeNull();
  });

  // ── S4: remove ────────────────────────────────────────────────────────
  it('S4: {barcode: null} removes the code (product and variant); search exact no longer finds it', async () => {
    const tenantId = await world.tenant('Barcode remove');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const reader = await world.member(tenantId, 'Lector', ['Product:read']);
    const productId = await simple(tenantId, 'Plato', { barcode: EAN13_A });
    const { id, variantIds } = await withVariants(tenantId, 'Arena', [
      { name: '10 kg', barcode: EAN13_B },
    ]);

    const denied = await assign(reader, productId, null);
    expect(denied.status).toBe(403);
    expect(await productBarcode(productId)).toBe(EAN13_A);

    const res = await assign(cashier, productId, null);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      productId,
      variantId: null,
      name: 'Plato',
      variantName: null,
      sku: null,
      barcode: null,
      format: null,
    });
    expect(await productBarcode(productId)).toBeNull();
    expect(await searchExact(cashier, EAN13_A)).toBeNull();

    const resV = await assignVariant(cashier, id, variantIds[0], null);
    expect(resV.status).toBe(200);
    expect(resV.body.barcode).toBeNull();
    expect(await variantBarcode(variantIds[0])).toBeNull();

    // The freed code can be assigned elsewhere.
    const other = await simple(tenantId, 'Otro');
    expect((await assign(cashier, other, EAN13_A)).status).toBe(200);
  });

  // ── S3: quick-load queue ──────────────────────────────────────────────
  it('S3: GET /products/barcode-queue lists products and variants WITHOUT a barcode (no archived, no services), paginated, by name and category', async () => {
    const tenantId = await world.tenant('Barcode queue');
    const otherTenant = await world.tenant('Barcode queue other');
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    const categoryId = randomUUID();
    await prisma.category.create({
      data: { id: categoryId, name: `Gatos-${categoryId}` },
    });
    categoryIds.push(categoryId);

    const collar = await simple(tenantId, 'Collar Gato', {
      sku: 'COL-1',
      categoryId,
    });
    await prisma.productImage.create({
      data: { tenantId, productId: collar, url: 'https://cdn.test/collar-2.jpg', sortOrder: 1 },
    });
    await prisma.productImage.create({
      data: { tenantId, productId: collar, url: 'https://cdn.test/collar.jpg', isMain: true },
    });
    const { id: arena, variantIds } = await withVariants(
      tenantId,
      'Arena',
      [
        { name: 'Grande', sku: 'AR-10' },
        { name: 'Mediano', barcode: EAN13_B },
        { name: 'Chico' },
      ],
    );
    await prisma.productImage.create({
      data: { tenantId, productId: arena, url: 'https://cdn.test/arena.jpg', isMain: true },
    });
    await prisma.productImage.create({
      data: {
        tenantId,
        productId: arena,
        variantId: variantIds[2],
        url: 'https://cdn.test/arena-chico.jpg',
      },
    });
    await simple(tenantId, 'Con código', { barcode: EAN13_A });
    await simple(tenantId, 'Archivado', { archivedAt: new Date() });
    await simple(tenantId, 'Baño', { type: 'SERVICE', useStock: false });
    await simple(otherTenant, 'Ajeno sin código');

    const queue = (query: Record<string, string | number>) =>
      request(server()).get('/products/barcode-queue').query(query).set(auth(cashier));

    const res = await queue({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      items: [
        {
          productId: arena,
          variantId: variantIds[2],
          name: 'Arena',
          variantName: 'Chico',
          sku: null,
          imageUrl: 'https://cdn.test/arena-chico.jpg',
          categoryId: null,
          categoryName: null,
        },
        {
          productId: arena,
          variantId: variantIds[0],
          name: 'Arena',
          variantName: 'Grande',
          sku: 'AR-10',
          // No own image: the product's main image.
          imageUrl: 'https://cdn.test/arena.jpg',
          categoryId: null,
          categoryName: null,
        },
        {
          productId: collar,
          variantId: null,
          name: 'Collar Gato',
          variantName: null,
          sku: 'COL-1',
          imageUrl: 'https://cdn.test/collar.jpg',
          categoryId,
          categoryName: `Gatos-${categoryId}`,
        },
      ],
      total: 3,
      page: 1,
      limit: 50,
    });

    const page2 = await queue({ page: 2, limit: 2 });
    expect(page2.status).toBe(200);
    expect(page2.body.items.map((i: any) => i.productId)).toEqual([collar]);
    expect(page2.body).toMatchObject({ total: 3, page: 2, limit: 2 });

    const byName = await queue({ search: 'gato collar' });
    expect(byName.body.items.map((i: any) => i.productId)).toEqual([collar]);
    const byVariant = await queue({ search: 'grande' });
    expect(byVariant.body.items.map((i: any) => i.variantId)).toEqual([variantIds[0]]);
    const bySku = await queue({ search: 'ar-10' });
    expect(bySku.body.items.map((i: any) => i.variantId)).toEqual([variantIds[0]]);
    const literal = await queue({ search: '100%' });
    expect(literal.body).toMatchObject({ items: [], total: 0 });

    const byCategory = await queue({ categoryId });
    expect(byCategory.body.items.map((i: any) => i.productId)).toEqual([collar]);
    expect(byCategory.body.total).toBe(1);

    // Assigning a code takes the row out of the queue right away.
    expect((await assignVariant(cashier, arena, variantIds[0], EAN13_C)).status).toBe(200);
    const after = await queue({});
    expect(after.body.total).toBe(2);
    expect(after.body.items.map((i: any) => i.variantId)).toEqual([variantIds[2], null]);
  });

  it('S3: the queue needs read:Product AND (update:ProductBarcode OR update:Product); bad query → 400', async () => {
    const tenantId = await world.tenant('Barcode queue perms');
    const cases: Array<[string[], number]> = [
      [['Product:read', 'ProductBarcode:update'], 200],
      [['Product:read', 'Product:update'], 200],
      [['Product:read'], 403],
      [['ProductBarcode:update'], 403],
    ];
    for (const [grants, status] of cases) {
      const m = await world.member(tenantId, `M ${grants.join(' ')}`, grants);
      const res = await request(server()).get('/products/barcode-queue').set(auth(m));
      expect([grants, res.status]).toEqual([grants, status]);
    }
    const m = await world.member(tenantId, 'Bad query', cashierGrants);
    for (const query of [{ limit: 101 }, { page: 0 }, { categoryId: 'nope' }, { foo: 'x' }]) {
      const res = await request(server())
        .get('/products/barcode-queue')
        .query(query)
        .set(auth(m));
      expect([query, res.status]).toEqual([query, 400]);
    }
  });

  // ── existing edit path ────────────────────────────────────────────────
  it('the existing PATCH /products/:id keeps its barcode behavior (trim only, no format rule; duplicate → 409 Barcode already exists)', async () => {
    const tenantId = await world.tenant('Barcode legacy');
    const manager = await world.member(tenantId, 'Gerente', [
      'Product:read',
      'Product:update',
    ]);
    const productId = await simple(tenantId, 'Legacy');
    await simple(tenantId, 'Otro', { barcode: 'TAKEN-1' });

    // Wrong GS1 check digit: still accepted by the product edit path.
    const res = await request(server())
      .patch(`/products/${productId}`)
      .set(auth(manager))
      .send({ barcode: ' 7501234567890 ' });
    expect(res.status).toBe(200);
    expect(res.body.barcode).toBe('7501234567890');
    expect(await productBarcode(productId)).toBe('7501234567890');

    const dup = await request(server())
      .patch(`/products/${productId}`)
      .set(auth(manager))
      .send({ barcode: 'TAKEN-1' });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ statusCode: 409 });
    expect(await productBarcode(productId)).toBe('7501234567890');
  });

  // ── legacy writers share the lock and the twin-aware owner check ──────
  const editorGrants = ['Product:read', 'Product:create', 'Product:update'];
  const legacyEdit = (m: SeededMember, productId: string, body: object) =>
    request(server()).patch(`/products/${productId}`).set(auth(m)).send(body);
  const legacyEditVariant = (
    m: SeededMember,
    productId: string,
    variantId: string,
    body: object,
  ) =>
    request(server())
      .patch(`/products/${productId}/variants/${variantId}`)
      .set(auth(m))
      .send(body);
  const legacyAddVariant = (m: SeededMember, productId: string, body: object) =>
    request(server()).post(`/products/${productId}/variants`).set(auth(m)).send(body);
  const legacyCreate = (m: SeededMember, body: object) =>
    request(server()).post('/products').set(auth(m)).send(body);
  const holders = async (tenantId: string, codes: string[]) =>
    (await prisma.product.count({ where: { tenantId, barcode: { in: codes } } })) +
    (await prisma.variant.count({ where: { tenantId, barcode: { in: codes } } }));

  it('legacy vs new endpoint race across tables (product vs variant, both directions): exactly one wins every round', async () => {
    const tenantId = await world.tenant('Barcode legacy race');
    const manager = await world.member(tenantId, 'Gerente', editorGrants);
    const cashier = await world.member(tenantId, 'Cajero', cashierGrants);
    for (let round = 0; round < 6; round += 1) {
      const p1 = await simple(tenantId, `Simple ${round}`);
      const { id, variantIds } = await withVariants(tenantId, `Var ${round}`, [
        { name: 'Azul' },
      ]);
      // Even rounds: legacy product edit vs new variant route; odd rounds:
      // legacy variant edit vs new product route. Round 0 races twins.
      const code = round === 0 ? UPCA : `RACE-${round}`;
      const twin = round === 0 ? UPCA_AS_EAN13 : code;
      const results =
        round % 2 === 0
          ? await Promise.all([
              legacyEdit(manager, p1, { barcode: code }),
              assignVariant(cashier, id, variantIds[0], twin),
            ])
          : await Promise.all([
              legacyEditVariant(manager, id, variantIds[0], { barcode: code }),
              assign(cashier, p1, twin),
            ]);
      expect([round, results.map((r) => r.status).sort()]).toEqual([
        round,
        [200, 409],
      ]);
      expect([round, await holders(tenantId, [code, twin])]).toEqual([round, 1]);
    }
  });

  it('legacy writers reject a UPC-A ↔ EAN-13 twin held in the other table (409 Barcode already exists, as before)', async () => {
    const tenantId = await world.tenant('Barcode legacy twin');
    const manager = await world.member(tenantId, 'Gerente', editorGrants);
    await simple(tenantId, 'Juguete', { barcode: UPCA });
    const target = await simple(tenantId, 'Juguete 2', { barcode: 'KEEP-1' });
    const { id, variantIds } = await withVariants(tenantId, 'Arena', [
      { name: 'Chico', barcode: EAN13_A },
      { name: 'Grande', barcode: 'KEEP-2' },
    ]);

    // Product edit: EAN-13 twin of a product's UPC-A.
    const edit = await legacyEdit(manager, target, { barcode: UPCA_AS_EAN13 });
    expect(edit.status).toBe(409);
    expect(edit.body).toMatchObject({
      statusCode: 409,
      error: 'ENTITY_ALREADY_EXISTS',
      message: `Barcode "${UPCA_AS_EAN13}" already exists`,
    });
    // Variant edit: twin held by a product (cross-table).
    const editV = await legacyEditVariant(manager, id, variantIds[1], {
      barcode: UPCA_AS_EAN13,
    });
    expect(editV.status).toBe(409);
    expect(editV.body.message).toBe(`Barcode "${UPCA_AS_EAN13}" already exists`);
    // Add variant: twin held by a product.
    const add = await legacyAddVariant(manager, id, {
      name: 'Mediano',
      barcode: UPCA_AS_EAN13,
    });
    expect(add.status).toBe(409);
    // Create: product-level twin → 409; inline variant twin → 400 (as before).
    const created = await legacyCreate(manager, { name: 'Nuevo', barcode: UPCA_AS_EAN13 });
    expect(created.status).toBe(409);
    expect(created.body.message).toBe(`Barcode "${UPCA_AS_EAN13}" already exists`);
    const createdV = await legacyCreate(manager, {
      name: 'Nuevo V',
      hasVariants: true,
      variants: [{ name: 'Uno', barcode: UPCA_AS_EAN13 }],
    });
    expect(createdV.status).toBe(400);
    expect(createdV.body.error).toBe('INVALID_ARGUMENT');
    expect(createdV.body.message).toBe(
      `variants[0].barcode: Barcode "${UPCA_AS_EAN13}" already exists`,
    );
    // Product edit: code held by a variant (cross-table, exact).
    const cross = await legacyEdit(manager, target, { barcode: EAN13_A });
    expect(cross.status).toBe(409);

    expect(await productBarcode(target)).toBe('KEEP-1');
    expect(await variantBarcode(variantIds[1])).toBe('KEEP-2');
    expect(await holders(tenantId, [UPCA, UPCA_AS_EAN13])).toBe(1);
    expect(await prisma.product.count({ where: { tenantId, name: { startsWith: 'Nuevo' } } })).toBe(0);
  });

  it('legacy writers keep their behavior for non-conflicting codes (trim only, no format rule, own twin allowed, twins within one create rejected)', async () => {
    const tenantId = await world.tenant('Barcode legacy ok');
    const manager = await world.member(tenantId, 'Gerente', editorGrants);

    const created = await legacyCreate(manager, { name: 'Nuevo', barcode: ' 7501234567890 ' });
    expect(created.status).toBe(201);
    expect(await productBarcode(created.body.id)).toBe('7501234567890');
    // Whitespace only → stored null, no conflict check.
    const blank = await legacyEdit(manager, created.body.id, { barcode: '   ' });
    expect(blank.status).toBe(200);
    expect(await productBarcode(created.body.id)).toBeNull();
    // Its own UPC-A → EAN-13 twin: not a conflict with itself.
    expect((await legacyEdit(manager, created.body.id, { barcode: UPCA })).status).toBe(200);
    expect((await legacyEdit(manager, created.body.id, { barcode: UPCA_AS_EAN13 })).status).toBe(200);
    expect(await productBarcode(created.body.id)).toBe(UPCA_AS_EAN13);

    const withV = await legacyCreate(manager, {
      name: 'Con variantes',
      hasVariants: true,
      variants: [
        { name: 'Uno', barcode: ' LIBRE 1 ' },
        { name: 'Dos', barcode: '04252615' },
      ],
    });
    expect(withV.status).toBe(201);
    const variants = await prisma.variant.findMany({
      where: { productId: withV.body.id },
      orderBy: { name: 'asc' },
    });
    expect(variants.map((v) => v.barcode)).toEqual(['04252615', 'LIBRE 1']);
    const added = await legacyAddVariant(manager, withV.body.id, {
      name: 'Tres',
      barcode: ' 123 ',
    });
    expect(added.status).toBe(201);
    expect(added.body.barcode).toBe('123');
    const editV = await legacyEditVariant(manager, withV.body.id, added.body.id, {
      barcode: '123',
    });
    expect(editV.status).toBe(200);

    // Twins within ONE create request → the same 400 as an exact duplicate.
    const twins = await legacyCreate(manager, {
      name: 'Gemelos',
      hasVariants: true,
      variants: [
        { name: 'A', barcode: '042100005264' },
        { name: 'B', barcode: '0042100005264' },
      ],
    });
    expect(twins.status).toBe(400);
    expect(twins.body.message).toBe(
      'variants[1].barcode: Duplicate barcode "0042100005264" within the same request',
    );
  });
});
