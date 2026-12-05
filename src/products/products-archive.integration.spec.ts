/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped JSON */
/**
 * audit-fixes PRODUCTOS-08 (W3b2) against REAL PostgreSQL with the real
 * JWT → tenant → CASL guard chain:
 *
 *  - POST /products/:id/archive (update:Product) stamps archivedAt/archivedBy,
 *    idempotently; POST /products/:id/restore clears them;
 *  - an archived product leaves GET /products (default), the POS catalog
 *    (GET /sales/pos-catalog[/:id]) and is listed by ?archived=only|include;
 *  - without update:Product → 403.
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
} from '../delivery-zones/test-support/delivery-zone-world';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

describeIfDb('product archive / restore (PostgreSQL, PRODUCTOS-08)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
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
              JWT_REFRESH_SECRET: 'products-archive-refresh',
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
    await disconnectWorldPrisma();
  });

  it('archives (idempotent), hides from GET /products and the POS catalog, lists with ?archived, and restores', async () => {
    const tenantId = await world.tenant('Archivo');
    const member = await world.member(tenantId, 'Gerente Archivo', [
      'Product:read',
      'Product:update',
      'Sale:read',
    ]);
    const productId = randomUUID();
    await prisma.product.create({
      data: { id: productId, tenantId, name: 'Pelota archivada' },
    });
    const auth = { Authorization: `Bearer ${member.token}` };
    const ids = (body: Array<{ id: string }>) => body.map((p) => p.id);

    const archived = await request(server())
      .post(`/products/${productId}/archive`)
      .set(auth);
    expect(archived.status).toBe(200);
    expect(archived.body.archivedAt).toEqual(expect.any(String));
    expect(archived.body.archivedBy).toBe(member.userId);

    const again = await request(server())
      .post(`/products/${productId}/archive`)
      .set(auth);
    expect(again.status).toBe(200);
    expect(again.body.archivedAt).toBe(archived.body.archivedAt);

    const list = await request(server()).get('/products').set(auth);
    expect(list.status).toBe(200);
    expect(ids(list.body)).not.toContain(productId);
    const only = await request(server())
      .get('/products?archived=only')
      .set(auth);
    expect(ids(only.body)).toEqual([productId]);
    const include = await request(server())
      .get('/products?archived=include')
      .set(auth);
    expect(ids(include.body)).toContain(productId);

    const pos = await request(server()).get('/sales/pos-catalog').set(auth);
    expect(pos.status).toBe(200);
    expect(ids(pos.body.items)).not.toContain(productId);

    // The detail stays readable (sales history links to it).
    const detail = await request(server())
      .get(`/products/${productId}`)
      .set(auth);
    expect(detail.status).toBe(200);
    expect(detail.body.archivedAt).toBe(archived.body.archivedAt);

    const restored = await request(server())
      .post(`/products/${productId}/restore`)
      .set(auth);
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ archivedAt: null, archivedBy: null });
    const after = await request(server()).get('/products').set(auth);
    expect(ids(after.body)).toContain(productId);
  });

  it('403 without update:Product; nothing written', async () => {
    const tenantId = await world.tenant('Archivo lectura');
    const reader = await world.member(tenantId, 'Solo lectura', [
      'Product:read',
    ]);
    const productId = randomUUID();
    await prisma.product.create({
      data: { id: productId, tenantId, name: 'Pelota' },
    });

    const res = await request(server())
      .post(`/products/${productId}/archive`)
      .set('Authorization', `Bearer ${reader.token}`);

    expect(res.status).toBe(403);
    const row = await prisma.product.findUniqueOrThrow({
      where: { id: productId },
    });
    expect(row.archivedAt).toBeNull();
  });
});
