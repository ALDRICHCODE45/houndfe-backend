/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument -- supertest bodies are untyped JSON */
/**
 * multi-axis-variants / T2 (S5, with the S4/S6 recomposition it implies)
 * against REAL PostgreSQL with the real JWT → tenant → CASL guard chain and
 * the production validation pipe:
 *
 *  - POST   /products/:id/axes           adds an axis (last position); every
 *    existing variant must get exactly one value;
 *  - PATCH  /products/:id/axes/:axisId   renames an axis;
 *  - PUT    /products/:id/axes/order     reorders the axes (full permutation);
 *  - DELETE /products/:id/axes/:axisId   removes an axis only if the remaining
 *    combinations stay unique (removing the last axis returns the product to
 *    name-only variants).
 *
 * After every mutation each variant's name is its values in axis order
 * (S4), `option`/`value` mirror the first axis (S6) and `combinationKey`
 * matches the app fold. Every rejected request leaves axes, option values,
 * names and combination keys unchanged. Snapshot copies (stock movements)
 * keep their original text.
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
import { variantCombinationKey } from './domain/variant-axes';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

describeIfDb('multi-axis variants — axis editing (PostgreSQL, T2)', () => {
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
              JWT_REFRESH_SECRET: 'axis-editing-refresh',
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
    tenantId = await world.tenant('Ejes T2');
    const member = await world.member(tenantId, 'Gerente Ejes T2', [
      'Product:create',
      'Product:read',
      'Product:update',
      'Product:delete',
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

  // ── HTTP helpers ──────────────────────────────────────────────────────

  const createProduct = (body: Record<string, unknown>) =>
    request(server()).post('/products').set(auth).send(body);
  const addAxis = (productId: string, body: Record<string, unknown>) =>
    request(server()).post(`/products/${productId}/axes`).set(auth).send(body);
  const renameAxis = (
    productId: string,
    axisId: string,
    body: Record<string, unknown>,
  ) =>
    request(server())
      .patch(`/products/${productId}/axes/${axisId}`)
      .set(auth)
      .send(body);
  const reorderAxes = (productId: string, axisIds: unknown) =>
    request(server())
      .put(`/products/${productId}/axes/order`)
      .set(auth)
      .send({ axisIds });
  const removeAxis = (productId: string, axisId: string) =>
    request(server()).delete(`/products/${productId}/axes/${axisId}`).set(auth);

  // ── DB snapshots ──────────────────────────────────────────────────────

  /** Everything an axis edit may touch, in a stable order. */
  async function snapshot(productId: string) {
    const [axes, variants, values] = await Promise.all([
      prisma.productAxis.findMany({
        where: { productId },
        orderBy: { position: 'asc' },
        select: { id: true, name: true, position: true },
      }),
      prisma.variant.findMany({
        where: { productId },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          name: true,
          option: true,
          value: true,
          combinationKey: true,
        },
      }),
      prisma.variantOptionValue.findMany({
        where: { variant: { productId } },
        orderBy: [{ variantId: 'asc' }, { axisId: 'asc' }],
        select: { variantId: true, axisId: true, value: true },
      }),
    ]);
    return { axes, variants, values };
  }

  /** Tamaño + Color with two variants, created through the API. */
  async function sizeColorProduct(
    rows: Array<[string, string]> = [
      ['Chico', 'Azul'],
      ['Grande', 'Rojo'],
    ],
  ) {
    const res = await createProduct({
      name: 'Collar',
      hasVariants: true,
      axes: [{ name: 'Tamaño' }, { name: 'Color' }],
      variants: rows.map(([size, color]) => ({
        options: [
          { axis: 'Tamaño', value: size },
          { axis: 'Color', value: color },
        ],
      })),
    });
    expect(res.status).toBe(201);
    return res.body as {
      id: string;
      axes: Array<{ id: string; name: string }>;
      variants: Array<{ id: string; name: string }>;
    };
  }

  /** Name-only legacy product (no axes). */
  async function nameOnlyProduct(names: string[]) {
    const res = await createProduct({
      name: 'Croqueta',
      hasVariants: true,
      variants: names.map((name) => ({ name })),
    });
    expect(res.status).toBe(201);
    expect(res.body.axes).toEqual([]);
    return res.body as {
      id: string;
      variants: Array<{ id: string; name: string }>;
    };
  }

  const variantShape = (v: Record<string, unknown>) => ({
    name: v.name,
    option: v.option,
    value: v.value,
    options: v.options,
  });

  // ── Add ───────────────────────────────────────────────────────────────

  describe('POST /products/:id/axes', () => {
    it('adds an axis at the end with a value for every variant and recomposes the names', async () => {
      const product = await sizeColorProduct();
      const [chico, grande] = product.variants;

      const res = await addAxis(product.id, {
        name: 'Material',
        values: [
          { variantId: grande.id, value: 'Tela' },
          { variantId: chico.id, value: ' Piel ' },
        ],
      });

      expect(res.status).toBe(201);
      expect(res.body.axes.map((a: { name: string }) => a.name)).toEqual([
        'Tamaño',
        'Color',
        'Material',
      ]);
      expect(
        res.body.axes.map((a: { position: number }) => a.position),
      ).toEqual([0, 1, 2]);
      expect(res.body.variants.map(variantShape)).toEqual([
        {
          name: 'Chico / Azul / Piel',
          option: 'Tamaño',
          value: 'Chico',
          options: [
            { axis: 'Tamaño', value: 'Chico' },
            { axis: 'Color', value: 'Azul' },
            { axis: 'Material', value: 'Piel' },
          ],
        },
        {
          name: 'Grande / Rojo / Tela',
          option: 'Tamaño',
          value: 'Grande',
          options: [
            { axis: 'Tamaño', value: 'Grande' },
            { axis: 'Color', value: 'Rojo' },
            { axis: 'Material', value: 'Tela' },
          ],
        },
      ]);
      const stored = await snapshot(product.id);
      expect(stored.variants.map((v) => v.combinationKey)).toEqual([
        variantCombinationKey(['Chico', 'Azul', 'Piel']),
        variantCombinationKey(['Grande', 'Rojo', 'Tela']),
      ]);
      expect(stored.values).toHaveLength(6);
    });

    it.each([
      [
        'a variant without a value',
        (ids: string[]) => [{ variantId: ids[0], value: 'Piel' }],
        'VARIANT_AXIS_VALUE_MISSING',
      ],
      [
        'a blank value',
        (ids: string[]) => [
          { variantId: ids[0], value: 'Piel' },
          { variantId: ids[1], value: '   ' },
        ],
        'VARIANT_AXIS_VALUE_MISSING',
      ],
      [
        'the same variant twice',
        (ids: string[]) => [
          { variantId: ids[0], value: 'Piel' },
          { variantId: ids[0], value: 'Tela' },
          { variantId: ids[1], value: 'Tela' },
        ],
        'VARIANT_AXIS_REPEATED',
      ],
      [
        'a variant of another product',
        (ids: string[]) => [
          { variantId: ids[0], value: 'Piel' },
          { variantId: ids[1], value: 'Tela' },
          { variantId: '00000000-0000-4000-8000-000000000000', value: 'Lona' },
        ],
        'PRODUCT_AXIS_VARIANT_UNKNOWN',
      ],
    ])(
      'rejects %s with 400 and changes nothing',
      async (_label, values, code) => {
        const product = await sizeColorProduct();
        const before = await snapshot(product.id);

        const res = await addAxis(product.id, {
          name: 'Material',
          values: values(product.variants.map((v) => v.id)),
        });

        expect(res.status).toBe(400);
        expect(res.body.error).toBe(code);
        expect(await snapshot(product.id)).toEqual(before);
      },
    );

    it('rejects an axis name already on the product (case/accent) with 400 PRODUCT_AXIS_DUPLICATE', async () => {
      const product = await sizeColorProduct();
      const before = await snapshot(product.id);

      const res = await addAxis(product.id, {
        name: 'TAMANO',
        values: product.variants.map((v) => ({ variantId: v.id, value: 'x' })),
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('PRODUCT_AXIS_DUPLICATE');
      expect(await snapshot(product.id)).toEqual(before);
    });

    it('rejects a blank axis name with 400 PRODUCT_AXIS_NAME_REQUIRED', async () => {
      const product = await sizeColorProduct();
      const before = await snapshot(product.id);

      const res = await addAxis(product.id, {
        name: '  ',
        values: product.variants.map((v) => ({ variantId: v.id, value: 'x' })),
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('PRODUCT_AXIS_NAME_REQUIRED');
      expect(await snapshot(product.id)).toEqual(before);
    });

    it('rejects the 21st axis with 400 PRODUCT_AXES_TOO_MANY', async () => {
      const created = await createProduct({
        name: 'Collar',
        hasVariants: true,
        axes: Array.from({ length: 20 }, (_, i) => ({ name: `Eje ${i}` })),
      });
      expect(created.status).toBe(201);
      const before = await snapshot(created.body.id);

      const res = await addAxis(created.body.id, {
        name: 'Eje 20',
        values: [],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('PRODUCT_AXES_TOO_MANY');
      expect(await snapshot(created.body.id)).toEqual(before);
    });

    it('rejects a name longer than 50 characters with 400', async () => {
      const product = await sizeColorProduct();
      const before = await snapshot(product.id);

      const res = await addAxis(product.id, {
        name: 'x'.repeat(51),
        values: product.variants.map((v) => ({ variantId: v.id, value: 'x' })),
      });

      expect(res.status).toBe(400);
      expect(await snapshot(product.id)).toEqual(before);
    });

    it('adds the first axis to a name-only product: values become names and option/value', async () => {
      const product = await nameOnlyProduct(['1 kg', '5 kg']);
      const [one, five] = product.variants;

      const res = await addAxis(product.id, {
        name: 'Peso',
        values: [
          { variantId: one.id, value: '1 kg' },
          { variantId: five.id, value: '5 kilos' },
        ],
      });

      expect(res.status).toBe(201);
      expect(res.body.axes).toEqual([
        { id: expect.any(String), name: 'Peso', position: 0 },
      ]);
      expect(res.body.variants.map(variantShape)).toEqual([
        {
          name: '1 kg',
          option: 'Peso',
          value: '1 kg',
          options: [{ axis: 'Peso', value: '1 kg' }],
        },
        {
          name: '5 kilos',
          option: 'Peso',
          value: '5 kilos',
          options: [{ axis: 'Peso', value: '5 kilos' }],
        },
      ]);
      const stored = await snapshot(product.id);
      expect(stored.variants.map((v) => v.combinationKey)).toEqual([
        variantCombinationKey(['1 kg']),
        variantCombinationKey(['5 kilos']),
      ]);
    });

    it('the first axis on a name-only product needs unique values (case/accent): 409 and nothing changes', async () => {
      const product = await nameOnlyProduct(['Café', 'Cafe oscuro']);
      const before = await snapshot(product.id);

      const res = await addAxis(product.id, {
        name: 'Color',
        values: [
          { variantId: product.variants[0].id, value: 'Café' },
          { variantId: product.variants[1].id, value: 'CAFE' },
        ],
      });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('VARIANT_COMBINATION_DUPLICATE');
      expect(await snapshot(product.id)).toEqual(before);
    });

    it('a product with variants enabled but no variants takes an axis with no values', async () => {
      const created = await createProduct({ name: 'Arnés', hasVariants: true });
      expect(created.status).toBe(201);

      const res = await addAxis(created.body.id, { name: 'Talla' });

      expect(res.status).toBe(201);
      expect(res.body.axes.map((a: { name: string }) => a.name)).toEqual([
        'Talla',
      ]);
      expect(res.body.variants).toEqual([]);
    });

    it('a product without variants enabled rejects axes with 400 PRODUCT_AXES_REQUIRE_VARIANTS', async () => {
      const created = await createProduct({ name: 'Arnés' });
      expect(created.status).toBe(201);

      const res = await addAxis(created.body.id, { name: 'Talla', values: [] });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('PRODUCT_AXES_REQUIRE_VARIANTS');
      expect(
        await prisma.productAxis.count({
          where: { productId: created.body.id },
        }),
      ).toBe(0);
    });

    it('answers 404 for an unknown product', async () => {
      const res = await addAxis('00000000-0000-4000-8000-000000000000', {
        name: 'Talla',
        values: [],
      });
      expect(res.status).toBe(404);
    });
  });

  // ── Rename ────────────────────────────────────────────────────────────

  describe('PATCH /products/:id/axes/:axisId', () => {
    it('renaming the first axis moves `option` on every variant; names stay composed from the values', async () => {
      const product = await sizeColorProduct();
      const [size] = product.axes;

      const res = await renameAxis(product.id, size.id, { name: ' Talla ' });

      expect(res.status).toBe(200);
      expect(res.body.axes.map((a: { name: string }) => a.name)).toEqual([
        'Talla',
        'Color',
      ]);
      expect(res.body.variants.map(variantShape)).toEqual([
        {
          name: 'Chico / Azul',
          option: 'Talla',
          value: 'Chico',
          options: [
            { axis: 'Talla', value: 'Chico' },
            { axis: 'Color', value: 'Azul' },
          ],
        },
        {
          name: 'Grande / Rojo',
          option: 'Talla',
          value: 'Grande',
          options: [
            { axis: 'Talla', value: 'Grande' },
            { axis: 'Color', value: 'Rojo' },
          ],
        },
      ]);
      const stored = await snapshot(product.id);
      expect(stored.variants.map((v) => v.option)).toEqual(['Talla', 'Talla']);
    });

    it('renaming a later axis keeps option/value and keys', async () => {
      const product = await sizeColorProduct();
      const before = await snapshot(product.id);

      const res = await renameAxis(product.id, product.axes[1].id, {
        name: 'Colores',
      });

      expect(res.status).toBe(200);
      const after = await snapshot(product.id);
      expect(after.variants).toEqual(before.variants);
      expect(after.axes.map((a) => a.name)).toEqual(['Tamaño', 'Colores']);
    });

    it('allows a case-only rename of the same axis', async () => {
      const product = await sizeColorProduct();

      const res = await renameAxis(product.id, product.axes[1].id, {
        name: 'COLOR',
      });

      expect(res.status).toBe(200);
      expect(res.body.axes[1].name).toBe('COLOR');
    });

    it('rejects the name of a sibling axis (case/accent) with 400 PRODUCT_AXIS_DUPLICATE and changes nothing', async () => {
      const product = await sizeColorProduct();
      const before = await snapshot(product.id);

      const res = await renameAxis(product.id, product.axes[1].id, {
        name: 'tamano',
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('PRODUCT_AXIS_DUPLICATE');
      expect(await snapshot(product.id)).toEqual(before);
    });

    it('rejects a blank name with 400 PRODUCT_AXIS_NAME_REQUIRED', async () => {
      const product = await sizeColorProduct();
      const before = await snapshot(product.id);

      const res = await renameAxis(product.id, product.axes[0].id, {
        name: ' ',
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('PRODUCT_AXIS_NAME_REQUIRED');
      expect(await snapshot(product.id)).toEqual(before);
    });

    it('answers 404 for an axis of another product', async () => {
      const product = await sizeColorProduct();
      const other = await sizeColorProduct();
      const before = await snapshot(other.id);

      const res = await renameAxis(product.id, other.axes[0].id, {
        name: 'Talla',
      });

      expect(res.status).toBe(404);
      expect(await snapshot(other.id)).toEqual(before);
    });
  });

  // ── Reorder ───────────────────────────────────────────────────────────

  describe('PUT /products/:id/axes/order', () => {
    it('reorders the axes and recomposes names, keys and option/value from the new first axis', async () => {
      const product = await sizeColorProduct();
      const [size, color] = product.axes;

      const res = await reorderAxes(product.id, [color.id, size.id]);

      expect(res.status).toBe(200);
      expect(res.body.axes).toEqual([
        { id: color.id, name: 'Color', position: 0 },
        { id: size.id, name: 'Tamaño', position: 1 },
      ]);
      expect(res.body.variants.map(variantShape)).toEqual([
        {
          name: 'Azul / Chico',
          option: 'Color',
          value: 'Azul',
          options: [
            { axis: 'Color', value: 'Azul' },
            { axis: 'Tamaño', value: 'Chico' },
          ],
        },
        {
          name: 'Rojo / Grande',
          option: 'Color',
          value: 'Rojo',
          options: [
            { axis: 'Color', value: 'Rojo' },
            { axis: 'Tamaño', value: 'Grande' },
          ],
        },
      ]);
      const stored = await snapshot(product.id);
      expect(stored.variants.map((v) => v.combinationKey)).toEqual([
        variantCombinationKey(['Azul', 'Chico']),
        variantCombinationKey(['Rojo', 'Grande']),
      ]);
    });

    it('swaps mirrored combinations without tripping the unique key (A/B ↔ B/A)', async () => {
      const product = await sizeColorProduct([
        ['Rojo', 'Azul'],
        ['Azul', 'Rojo'],
      ]);
      const [size, color] = product.axes;

      const res = await reorderAxes(product.id, [color.id, size.id]);

      expect(res.status).toBe(200);
      expect(res.body.variants.map((v: { name: string }) => v.name)).toEqual([
        'Azul / Rojo',
        'Rojo / Azul',
      ]);
    });

    it.each([
      ['a missing axis', (ids: string[]) => [ids[0]]],
      ['a repeated axis', (ids: string[]) => [ids[0], ids[0]]],
      [
        'a foreign axis',
        (ids: string[]) => [ids[0], '00000000-0000-4000-8000-000000000000'],
      ],
      ['an extra axis', (ids: string[]) => [...ids, ids[0]]],
    ])(
      'rejects %s with 400 PRODUCT_AXIS_ORDER_INVALID and changes nothing',
      async (_label, order) => {
        const product = await sizeColorProduct();
        const before = await snapshot(product.id);

        const res = await reorderAxes(
          product.id,
          order(product.axes.map((a) => a.id)),
        );

        expect(res.status).toBe(400);
        expect(res.body.error).toBe('PRODUCT_AXIS_ORDER_INVALID');
        expect(await snapshot(product.id)).toEqual(before);
      },
    );

    it('keeps stock movement snapshots with their original variant label', async () => {
      const created = await createProduct({
        name: 'Collar',
        hasVariants: true,
        useStock: true,
        axes: [{ name: 'Tamaño' }, { name: 'Color' }],
      });
      expect(created.status).toBe(201);
      const variant = await request(server())
        .post(`/products/${created.body.id}/variants`)
        .set(auth)
        .send({
          quantity: 3,
          options: [
            { axis: 'Tamaño', value: 'Chico' },
            { axis: 'Color', value: 'Azul' },
          ],
        });
      expect(variant.status).toBe(201);
      const movementsBefore = await prisma.stockMovement.findMany({
        where: { productId: created.body.id },
        select: { id: true, variantLabel: true, productName: true },
        orderBy: { id: 'asc' },
      });
      expect(movementsBefore.map((m) => m.variantLabel)).toContain(
        'Chico / Azul',
      );
      const [size, color] = created.body.axes;

      const res = await reorderAxes(created.body.id, [color.id, size.id]);

      expect(res.status).toBe(200);
      expect(res.body.variants[0].name).toBe('Azul / Chico');
      expect(
        await prisma.stockMovement.findMany({
          where: { productId: created.body.id },
          select: { id: true, variantLabel: true, productName: true },
          orderBy: { id: 'asc' },
        }),
      ).toEqual(movementsBefore);
    });
  });

  // ── Remove ────────────────────────────────────────────────────────────

  describe('DELETE /products/:id/axes/:axisId', () => {
    it('removes a later axis when combinations stay unique and recomposes', async () => {
      const product = await sizeColorProduct();
      const [size, color] = product.axes;

      const res = await removeAxis(product.id, color.id);

      expect(res.status).toBe(200);
      expect(res.body.axes).toEqual([
        { id: size.id, name: 'Tamaño', position: 0 },
      ]);
      expect(res.body.variants.map(variantShape)).toEqual([
        {
          name: 'Chico',
          option: 'Tamaño',
          value: 'Chico',
          options: [{ axis: 'Tamaño', value: 'Chico' }],
        },
        {
          name: 'Grande',
          option: 'Tamaño',
          value: 'Grande',
          options: [{ axis: 'Tamaño', value: 'Grande' }],
        },
      ]);
      const stored = await snapshot(product.id);
      expect(stored.values.every((v) => v.axisId === size.id)).toBe(true);
      expect(stored.variants.map((v) => v.combinationKey)).toEqual([
        variantCombinationKey(['Chico']),
        variantCombinationKey(['Grande']),
      ]);
    });

    it('removing the first axis moves option/value to the new first axis and compacts positions', async () => {
      const product = await sizeColorProduct();
      const [size, color] = product.axes;

      const res = await removeAxis(product.id, size.id);

      expect(res.status).toBe(200);
      expect(res.body.axes).toEqual([
        { id: color.id, name: 'Color', position: 0 },
      ]);
      expect(res.body.variants.map(variantShape)).toEqual([
        {
          name: 'Azul',
          option: 'Color',
          value: 'Azul',
          options: [{ axis: 'Color', value: 'Azul' }],
        },
        {
          name: 'Rojo',
          option: 'Color',
          value: 'Rojo',
          options: [{ axis: 'Color', value: 'Rojo' }],
        },
      ]);
    });

    it('answers 409 VARIANT_COMBINATION_DUPLICATE naming the collision and changes nothing', async () => {
      const product = await sizeColorProduct([
        ['Chico', 'Azul'],
        ['chico', 'Rojo'],
        ['Grande', 'Azul'],
      ]);
      const before = await snapshot(product.id);

      const res = await removeAxis(product.id, product.axes[1].id);

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('VARIANT_COMBINATION_DUPLICATE');
      expect(res.body.message).toContain('Chico');
      expect(res.body.message).toContain('Chico / Azul');
      expect(res.body.message).toContain('chico / Rojo');
      expect(await snapshot(product.id)).toEqual(before);
    });

    it('removing the last axis returns the product to name-only variants', async () => {
      const created = await createProduct({
        name: 'Pelota',
        hasVariants: true,
        axes: [{ name: 'Color' }],
        variants: [
          { options: [{ axis: 'Color', value: 'Azul' }] },
          { options: [{ axis: 'Color', value: 'Rojo' }] },
        ],
      });
      expect(created.status).toBe(201);

      const res = await removeAxis(created.body.id, created.body.axes[0].id);

      expect(res.status).toBe(200);
      expect(res.body.axes).toEqual([]);
      expect(res.body.variants.map(variantShape)).toEqual([
        { name: 'Azul', option: null, value: null, options: [] },
        { name: 'Rojo', option: null, value: null, options: [] },
      ]);
      const stored = await snapshot(created.body.id);
      expect(stored.values).toEqual([]);
      expect(stored.variants.every((v) => v.combinationKey === null)).toBe(
        true,
      );

      // Name-only behavior again: a repeated name is allowed.
      const twin = await request(server())
        .post(`/products/${created.body.id}/variants`)
        .set(auth)
        .send({ name: 'Azul' });
      expect(twin.status).toBe(201);
    });

    it('answers 404 for an axis of another product', async () => {
      const product = await sizeColorProduct();
      const other = await sizeColorProduct();
      const before = await snapshot(other.id);

      const res = await removeAxis(product.id, other.axes[0].id);

      expect(res.status).toBe(404);
      expect(await snapshot(other.id)).toEqual(before);
    });
  });

  // ── Permissions ───────────────────────────────────────────────────────

  it('every axis endpoint answers 403 without Product:update and changes nothing', async () => {
    const product = await sizeColorProduct();
    const before = await snapshot(product.id);
    const reader = await world.member(tenantId, 'Lector Ejes', [
      'Product:read',
    ]);
    const readOnly = { Authorization: `Bearer ${reader.token}` };
    const [size, color] = product.axes;

    const statuses = [
      (
        await request(server())
          .post(`/products/${product.id}/axes`)
          .set(readOnly)
          .send({ name: 'Material', values: [] })
      ).status,
      (
        await request(server())
          .patch(`/products/${product.id}/axes/${size.id}`)
          .set(readOnly)
          .send({ name: 'Talla' })
      ).status,
      (
        await request(server())
          .put(`/products/${product.id}/axes/order`)
          .set(readOnly)
          .send({ axisIds: [color.id, size.id] })
      ).status,
      (
        await request(server())
          .delete(`/products/${product.id}/axes/${color.id}`)
          .set(readOnly)
      ).status,
    ];

    expect(statuses).toEqual([403, 403, 403, 403]);
    expect(await snapshot(product.id)).toEqual(before);
  });

  // ── Axes follow hasVariants (T1 verify follow-ups) ────────────────────

  describe('axes require variants', () => {
    it('create: axes with hasVariants=false answer 400 PRODUCT_AXES_REQUIRE_VARIANTS and store nothing', async () => {
      const res = await createProduct({
        name: 'Arnés',
        hasVariants: false,
        axes: [{ name: 'Talla' }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('PRODUCT_AXES_REQUIRE_VARIANTS');
      expect(await prisma.product.count({ where: { tenantId } })).toBe(0);
      expect(await prisma.productAxis.count({ where: { tenantId } })).toBe(0);
    });

    it('deleting the last variant (hasVariants → false) also deletes the axes', async () => {
      const created = await createProduct({
        name: 'Pelota',
        hasVariants: true,
        axes: [{ name: 'Color' }],
        variants: [{ options: [{ axis: 'Color', value: 'Azul' }] }],
      });
      expect(created.status).toBe(201);

      const res = await request(server())
        .delete(
          `/products/${created.body.id}/variants/${created.body.variants[0].id}`,
        )
        .set(auth);

      expect(res.status).toBe(204);
      const product = await prisma.product.findUniqueOrThrow({
        where: { id: created.body.id },
      });
      expect(product.hasVariants).toBe(false);
      expect(
        await prisma.productAxis.count({
          where: { productId: created.body.id },
        }),
      ).toBe(0);
    });

    it('deleting a variant that is not the last keeps the axes', async () => {
      const product = await sizeColorProduct();

      const res = await request(server())
        .delete(`/products/${product.id}/variants/${product.variants[0].id}`)
        .set(auth);

      expect(res.status).toBe(204);
      expect(
        await prisma.productAxis.count({ where: { productId: product.id } }),
      ).toBe(2);
    });

    it('PATCH hasVariants=false on a product with axes and no variants also deletes the axes', async () => {
      const created = await createProduct({
        name: 'Arnés',
        hasVariants: true,
        axes: [{ name: 'Talla' }],
      });
      expect(created.status).toBe(201);

      const res = await request(server())
        .patch(`/products/${created.body.id}`)
        .set(auth)
        .send({ hasVariants: false });

      expect(res.status).toBe(200);
      expect(res.body.axes).toEqual([]);
      expect(
        await prisma.productAxis.count({
          where: { productId: created.body.id },
        }),
      ).toBe(0);
    });
  });
});
