/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- supertest bodies are untyped JSON */
/**
 * multi-axis-variants / T1 (S1-S4, S6) against REAL PostgreSQL with the real
 * JWT → tenant → CASL guard chain and the production validation pipe:
 *
 *  - S1 a product defines ordered axes with free names (max 50, cap 20),
 *    unique per product case- and accent-insensitively;
 *  - S2 each variant carries exactly one value (max 100) per axis — a
 *    missing or extra axis answers 400 with a clear code;
 *  - S3 a combination appears once per product (case/accent-insensitive) —
 *    409 VARIANT_COMBINATION_DUPLICATE;
 *  - S4 the variant name is the values in axis order joined by " / ";
 *  - S6 `option`/`value` stay filled with the first axis; the product gets
 *    `axes` and every variant `options: [{axis, value}]`;
 *  - previous behavior: a product with no axes keeps name-only variants.
 *
 * Every rejected request is checked to leave the stored rows unchanged.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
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
} from '../delivery-zones/test-support/delivery-zone-world';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

describeIfDb('multi-axis variants (PostgreSQL, T1)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  let app: INestApplication;
  let tenantId: string;
  let auth: { Authorization: string };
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
              JWT_REFRESH_SECRET: 'multi-axis-refresh',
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

  beforeEach(async () => {
    tenantId = await world.tenant('Ejes');
    const member = await world.member(tenantId, 'Gerente Ejes', [
      'Product:create',
      'Product:read',
      'Product:update',
    ]);
    auth = { Authorization: `Bearer ${member.token}` };
  });

  afterEach(async () => {
    await world.cleanup();
  });

  afterAll(async () => {
    await app?.close();
    await disconnectWorldPrisma();
  });

  const createProduct = (body: Record<string, unknown>) =>
    request(server()).post('/products').set(auth).send(body);
  const addVariant = (productId: string, body: Record<string, unknown>) =>
    request(server())
      .post(`/products/${productId}/variants`)
      .set(auth)
      .send(body);
  const patchVariant = (
    productId: string,
    variantId: string,
    body: Record<string, unknown>,
  ) =>
    request(server())
      .patch(`/products/${productId}/variants/${variantId}`)
      .set(auth)
      .send(body);

  const productCount = () => prisma.product.count({ where: { tenantId } });
  const storedVariants = (productId: string) =>
    prisma.variant.findMany({
      where: { productId },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, option: true, value: true },
    });

  /** Tamaño + Color with two variants, created through the API. */
  async function sizeColorProduct() {
    const res = await createProduct({
      name: 'Collar',
      hasVariants: true,
      axes: [{ name: 'Tamaño' }, { name: 'Color' }],
      variants: [
        {
          options: [
            { axis: 'Tamaño', value: 'Chico' },
            { axis: 'Color', value: 'Azul' },
          ],
        },
        {
          options: [
            { axis: 'Color', value: 'Rojo' },
            { axis: 'Tamaño', value: 'Grande' },
          ],
        },
      ],
    });
    expect(res.status).toBe(201);
    return res.body;
  }

  // ── S1 ────────────────────────────────────────────────────────────────

  describe('S1 product axes', () => {
    it('creates a product with ordered axes (S1, S6)', async () => {
      const body = await sizeColorProduct();

      expect(body.axes).toEqual([
        { id: expect.any(String), name: 'Tamaño', position: 0 },
        { id: expect.any(String), name: 'Color', position: 1 },
      ]);
      const detail = await request(server())
        .get(`/products/${body.id}`)
        .set(auth);
      expect(detail.status).toBe(200);
      expect(detail.body.axes.map((a: { name: string }) => a.name)).toEqual([
        'Tamaño',
        'Color',
      ]);
    });

    it.each([
      ['case', ['Color', 'color']],
      ['accents', ['Tamaño', 'TAMANO']],
    ])(
      'rejects a repeated axis name (%s) with 400 PRODUCT_AXIS_DUPLICATE and stores nothing',
      async (_label, names) => {
        const res = await createProduct({
          name: 'Collar',
          hasVariants: true,
          axes: names.map((name) => ({ name })),
        });

        expect(res.status).toBe(400);
        expect(res.body.error).toBe('PRODUCT_AXIS_DUPLICATE');
        expect(await productCount()).toBe(0);
      },
    );

    it('rejects more than 20 axes with 400 PRODUCT_AXES_TOO_MANY', async () => {
      const res = await createProduct({
        name: 'Collar',
        hasVariants: true,
        axes: Array.from({ length: 21 }, (_, i) => ({ name: `Eje ${i}` })),
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('PRODUCT_AXES_TOO_MANY');
      expect(await productCount()).toBe(0);
    });

    it('accepts exactly 20 axes', async () => {
      const res = await createProduct({
        name: 'Collar',
        hasVariants: true,
        axes: Array.from({ length: 20 }, (_, i) => ({ name: `Eje ${i}` })),
      });

      expect(res.status).toBe(201);
      expect(res.body.axes).toHaveLength(20);
    });

    it('rejects an axis name longer than 50 characters with 400', async () => {
      const res = await createProduct({
        name: 'Collar',
        hasVariants: true,
        axes: [{ name: 'x'.repeat(51) }],
      });

      expect(res.status).toBe(400);
      expect(await productCount()).toBe(0);
    });

    it('rejects a blank axis name with 400 PRODUCT_AXIS_NAME_REQUIRED', async () => {
      const res = await createProduct({
        name: 'Collar',
        hasVariants: true,
        axes: [{ name: '   ' }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('PRODUCT_AXIS_NAME_REQUIRED');
      expect(await productCount()).toBe(0);
    });

    it('PATCH /products/:id does not accept axes (axis editing is S5)', async () => {
      const product = await sizeColorProduct();

      const res = await request(server())
        .patch(`/products/${product.id}`)
        .set(auth)
        .send({ axes: [{ name: 'Material' }] });

      expect(res.status).toBe(400);
      const axes = await prisma.productAxis.findMany({
        where: { productId: product.id },
      });
      expect(axes.map((a) => a.name).sort()).toEqual(['Color', 'Tamaño']);
    });
  });

  // ── S2 ────────────────────────────────────────────────────────────────

  describe('S2 one value per axis', () => {
    it('inline create: a missing axis value answers 400 VARIANT_AXIS_VALUE_MISSING and stores nothing', async () => {
      const res = await createProduct({
        name: 'Collar',
        hasVariants: true,
        axes: [{ name: 'Tamaño' }, { name: 'Color' }],
        variants: [{ options: [{ axis: 'Tamaño', value: 'Chico' }] }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VARIANT_AXIS_VALUE_MISSING');
      expect(await productCount()).toBe(0);
    });

    it('inline create: a blank value counts as missing', async () => {
      const res = await createProduct({
        name: 'Collar',
        hasVariants: true,
        axes: [{ name: 'Tamaño' }],
        variants: [{ options: [{ axis: 'Tamaño', value: '  ' }] }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VARIANT_AXIS_VALUE_MISSING');
      expect(await productCount()).toBe(0);
    });

    it('inline create: an extra axis answers 400 VARIANT_AXIS_UNKNOWN and stores nothing', async () => {
      const res = await createProduct({
        name: 'Collar',
        hasVariants: true,
        axes: [{ name: 'Tamaño' }],
        variants: [
          {
            options: [
              { axis: 'Tamaño', value: 'Chico' },
              { axis: 'Material', value: 'Piel' },
            ],
          },
        ],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VARIANT_AXIS_UNKNOWN');
      expect(await productCount()).toBe(0);
    });

    it('inline create: the same axis twice answers 400 VARIANT_AXIS_REPEATED', async () => {
      const res = await createProduct({
        name: 'Collar',
        hasVariants: true,
        axes: [{ name: 'Tamaño' }],
        variants: [
          {
            options: [
              { axis: 'Tamaño', value: 'Chico' },
              { axis: 'tamano', value: 'Grande' },
            ],
          },
        ],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VARIANT_AXIS_REPEATED');
      expect(await productCount()).toBe(0);
    });

    it('a value longer than 100 characters answers 400', async () => {
      const res = await createProduct({
        name: 'Collar',
        hasVariants: true,
        axes: [{ name: 'Tamaño' }],
        variants: [{ options: [{ axis: 'Tamaño', value: 'x'.repeat(101) }] }],
      });

      expect(res.status).toBe(400);
      expect(await productCount()).toBe(0);
    });

    it('options on a product without axes answer 400 VARIANT_AXIS_UNKNOWN', async () => {
      const res = await createProduct({
        name: 'Collar',
        hasVariants: true,
        variants: [{ options: [{ axis: 'Color', value: 'Azul' }] }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VARIANT_AXIS_UNKNOWN');
      expect(await productCount()).toBe(0);
    });

    it('POST variant: missing / extra axis answer 400 and add no variant', async () => {
      const product = await sizeColorProduct();
      const before = await storedVariants(product.id);

      const missing = await addVariant(product.id, {
        options: [{ axis: 'Color', value: 'Verde' }],
      });
      expect(missing.status).toBe(400);
      expect(missing.body.error).toBe('VARIANT_AXIS_VALUE_MISSING');

      const extra = await addVariant(product.id, {
        options: [
          { axis: 'Tamaño', value: 'Mediano' },
          { axis: 'Color', value: 'Verde' },
          { axis: 'Estilo', value: 'Clásico' },
        ],
      });
      expect(extra.status).toBe(400);
      expect(extra.body.error).toBe('VARIANT_AXIS_UNKNOWN');

      expect(await storedVariants(product.id)).toEqual(before);
    });

    it('PATCH variant: an unknown axis or a blank value answer 400 and change nothing', async () => {
      const product = await sizeColorProduct();
      const before = await storedVariants(product.id);
      const variantId = before[0].id;

      const unknown = await patchVariant(product.id, variantId, {
        options: [{ axis: 'Estilo', value: 'Clásico' }],
      });
      expect(unknown.status).toBe(400);
      expect(unknown.body.error).toBe('VARIANT_AXIS_UNKNOWN');

      const blank = await patchVariant(product.id, variantId, {
        options: [{ axis: 'Color', value: ' ' }],
      });
      expect(blank.status).toBe(400);
      expect(blank.body.error).toBe('VARIANT_AXIS_VALUE_MISSING');

      expect(await storedVariants(product.id)).toEqual(before);
    });
  });

  // ── S3 ────────────────────────────────────────────────────────────────

  describe('S3 unique combinations', () => {
    it('inline create: a repeated combination (case/accent) answers 409 and stores nothing', async () => {
      const res = await createProduct({
        name: 'Collar',
        hasVariants: true,
        axes: [{ name: 'Tamaño' }, { name: 'Color' }],
        variants: [
          {
            options: [
              { axis: 'Tamaño', value: 'Pequeño' },
              { axis: 'Color', value: 'Azul' },
            ],
          },
          {
            options: [
              { axis: 'Tamaño', value: 'PEQUENO' },
              { axis: 'Color', value: 'azul' },
            ],
          },
        ],
      });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('VARIANT_COMBINATION_DUPLICATE');
      expect(await productCount()).toBe(0);
    });

    it('POST variant: an existing combination answers 409 and adds nothing', async () => {
      const product = await sizeColorProduct();
      const before = await storedVariants(product.id);

      const res = await addVariant(product.id, {
        options: [
          { axis: 'color', value: 'AZUL' },
          { axis: 'tamaño', value: 'chico' },
        ],
      });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('VARIANT_COMBINATION_DUPLICATE');
      expect(await storedVariants(product.id)).toEqual(before);
    });

    it('PATCH variant: moving onto a sibling combination answers 409 and changes nothing', async () => {
      const product = await sizeColorProduct();
      const before = await storedVariants(product.id);

      // Grande / Rojo → Chico / Azul (the first variant's combination).
      const res = await patchVariant(product.id, before[1].id, {
        options: [
          { axis: 'Tamaño', value: 'Chico' },
          { axis: 'Color', value: 'Azul' },
        ],
      });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('VARIANT_COMBINATION_DUPLICATE');
      expect(await storedVariants(product.id)).toEqual(before);
    });

    it('the same value may repeat on one axis when the combination differs', async () => {
      const product = await sizeColorProduct();

      const res = await addVariant(product.id, {
        options: [
          { axis: 'Tamaño', value: 'Chico' },
          { axis: 'Color', value: 'Rojo' },
        ],
      });

      expect(res.status).toBe(201);
    });
  });

  // ── S4 + S6 ───────────────────────────────────────────────────────────

  describe('S4 composed name and S6 compatibility', () => {
    it('composes the name in axis order and keeps option/value on the first axis', async () => {
      const product = await sizeColorProduct();

      expect(
        product.variants.map((v: Record<string, unknown>) => ({
          name: v.name,
          option: v.option,
          value: v.value,
          options: v.options,
        })),
      ).toEqual([
        {
          name: 'Chico / Azul',
          option: 'Tamaño',
          value: 'Chico',
          options: [
            { axis: 'Tamaño', value: 'Chico' },
            { axis: 'Color', value: 'Azul' },
          ],
        },
        {
          name: 'Grande / Rojo',
          option: 'Tamaño',
          value: 'Grande',
          options: [
            { axis: 'Tamaño', value: 'Grande' },
            { axis: 'Color', value: 'Rojo' },
          ],
        },
      ]);
    });

    it('ignores a client-sent name on a product with axes (the name is composed)', async () => {
      const product = await sizeColorProduct();

      const res = await addVariant(product.id, {
        name: 'Otro nombre',
        options: [
          { axis: 'Tamaño', value: 'Mediano' },
          { axis: 'Color', value: 'Verde' },
        ],
      });

      expect(res.status).toBe(201);
      expect(res.body.name).toBe('Mediano / Verde');
      expect(res.body.options).toEqual([
        { axis: 'Tamaño', value: 'Mediano' },
        { axis: 'Color', value: 'Verde' },
      ]);
    });

    it('PATCH variant with one axis value recomposes the name and keeps the other values', async () => {
      const product = await sizeColorProduct();
      const variantId = product.variants[0].id;

      const res = await patchVariant(product.id, variantId, {
        options: [{ axis: 'Color', value: 'Negro' }],
      });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        name: 'Chico / Negro',
        option: 'Tamaño',
        value: 'Chico',
        options: [
          { axis: 'Tamaño', value: 'Chico' },
          { axis: 'Color', value: 'Negro' },
        ],
      });
      const stored = await prisma.variant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(stored.name).toBe('Chico / Negro');
    });

    it('PATCH variant changing the first axis value moves option/value too', async () => {
      const product = await sizeColorProduct();
      const variantId = product.variants[0].id;

      const res = await patchVariant(product.id, variantId, {
        options: [{ axis: 'Tamaño', value: 'Mediano' }],
      });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        name: 'Mediano / Azul',
        option: 'Tamaño',
        value: 'Mediano',
      });
    });

    it('legacy option/value on a one-axis product maps to that axis', async () => {
      const created = await createProduct({
        name: 'Pelota',
        hasVariants: true,
        axes: [{ name: 'Color' }],
        variants: [{ option: 'Color', value: 'Azul' }],
      });
      expect(created.status).toBe(201);
      expect(created.body.variants[0]).toMatchObject({
        name: 'Azul',
        option: 'Color',
        value: 'Azul',
        options: [{ axis: 'Color', value: 'Azul' }],
      });

      const added = await addVariant(created.body.id, {
        option: 'Color',
        value: 'Rojo',
      });
      expect(added.status).toBe(201);
      expect(added.body.options).toEqual([{ axis: 'Color', value: 'Rojo' }]);

      const patched = await patchVariant(created.body.id, added.body.id, {
        value: 'Verde',
      });
      expect(patched.status).toBe(200);
      expect(patched.body).toMatchObject({
        name: 'Verde',
        value: 'Verde',
        options: [{ axis: 'Color', value: 'Verde' }],
      });

      const dup = await addVariant(created.body.id, {
        option: 'Color',
        value: 'azul',
      });
      expect(dup.status).toBe(409);
      expect(dup.body.error).toBe('VARIANT_COMBINATION_DUPLICATE');
    });

    it('GET /products/:id/variants carries options in axis order', async () => {
      const product = await sizeColorProduct();

      const res = await request(server())
        .get(`/products/${product.id}/variants`)
        .set(auth);

      expect(res.status).toBe(200);
      expect(res.body.map((v: { options: unknown }) => v.options)).toEqual([
        [
          { axis: 'Tamaño', value: 'Chico' },
          { axis: 'Color', value: 'Azul' },
        ],
        [
          { axis: 'Tamaño', value: 'Grande' },
          { axis: 'Color', value: 'Rojo' },
        ],
      ]);
    });
  });

  // ── T3 S8 — product word search (GET /products; the POS catalog
  // `searchForPOS` shares the same `productWordSearchWhere`) ─────────────
  // No query change: the WHERE matches every word against the variant name,
  // and with axes that name is composed from every axis value (S4).

  describe('S8 product search matches any axis value', () => {
    const searchIds = async (search: string) => {
      const res = await request(server())
        .get('/products')
        .query({ search })
        .set(auth);
      expect(res.status).toBe(200);
      return (res.body as Array<{ id: string }>).map((p) => p.id);
    };

    it('finds the product by its second-axis value, alone or with other words', async () => {
      const collar = await sizeColorProduct();
      const other = await createProduct({
        name: 'Croqueta',
        hasVariants: true,
        variants: [{ name: '1 kg' }],
      });
      expect(other.status).toBe(201);

      expect(await searchIds('Rojo')).toEqual([collar.id]);
      expect(await searchIds('azul')).toEqual([collar.id]);
      expect(await searchIds('collar grande rojo')).toEqual([collar.id]);
      // Previous behavior: a name-only variant still matches by its name.
      expect(await searchIds('1 kg')).toEqual([other.body.id]);
    });
  });

  // ── Previous behavior: no axes ───────────────────────────────────────

  describe('a product without axes behaves as before', () => {
    it('creates, adds and updates name-only variants exactly as today', async () => {
      const created = await createProduct({
        name: 'Croqueta',
        hasVariants: true,
        variants: [{ name: '1 kg' }, { option: 'Peso', value: '5 kg' }],
      });
      expect(created.status).toBe(201);
      expect(created.body.axes).toEqual([]);
      expect(
        created.body.variants.map((v: Record<string, unknown>) => ({
          name: v.name,
          option: v.option,
          value: v.value,
          options: v.options,
        })),
      ).toEqual([
        { name: '1 kg', option: null, value: null, options: [] },
        { name: '5 kg', option: 'Peso', value: '5 kg', options: [] },
      ]);

      const added = await addVariant(created.body.id, { name: '10 kg' });
      expect(added.status).toBe(201);
      expect(added.body).toMatchObject({
        name: '10 kg',
        option: null,
        value: null,
        options: [],
      });

      // Name-only variants may repeat names, as before (no combination rule).
      const twin = await addVariant(created.body.id, { name: '10 kg' });
      expect(twin.status).toBe(201);

      const patched = await patchVariant(created.body.id, added.body.id, {
        name: '10 kilos',
      });
      expect(patched.status).toBe(200);
      expect(patched.body).toMatchObject({ name: '10 kilos', options: [] });

      const missingName = await addVariant(created.body.id, {});
      expect(missingName.status).toBe(400);

      const productPatch = await request(server())
        .patch(`/products/${created.body.id}`)
        .set(auth)
        .send({ name: 'Croqueta premium' });
      expect(productPatch.status).toBe(200);
      expect(productPatch.body.axes).toEqual([]);
      expect(productPatch.body.variants).toHaveLength(4);
      expect(
        await prisma.productAxis.count({
          where: { productId: created.body.id },
        }),
      ).toBe(0);
    });
  });
});
