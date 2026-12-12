/**
 * linked-products / T2 (S6, S7, S9) against REAL PostgreSQL with the real
 * JWT → tenant → CASL guard chain:
 *   - `GET /products` rows carry `linkedBranchCount` (0 unlinked, 0 for a
 *     single-member group, N-1 for a group of N branches);
 *   - `GET /products/:id/linked`: READ in a member branch with stock and
 *     differingFields, NONE (name only) in a branch the person does not
 *     belong to, and the product-detail 404 for another branch's product.
 *   - T8 (S7): `differingValues` (the other branch's value of each differing
 *     key, cost only with read:ProductCost in both branches) and
 *     `variantLinkKey` on the `GET /products/:id` variants.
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
import { ProductsModule } from '../../products/products.module';
import { ProductLinksModule } from '../product-links.module';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

describeIfDb('linked product reads (PostgreSQL, linked-products T2)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const groupIds: string[] = [];
  const priceListIds: string[] = [];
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
              JWT_REFRESH_SECRET: 'linked-read-refresh',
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
        ProductsModule,
        ProductLinksModule,
      ],
    });
  });

  afterEach(async () => {
    await prisma.productLinkGroup.deleteMany({
      where: { id: { in: groupIds } },
    });
    await world.cleanup();
    await prisma.globalPriceList.deleteMany({
      where: { id: { in: priceListIds } },
    });
    groupIds.length = 0;
    priceListIds.length = 0;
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
      data: { tenantId, name: `linked-${randomUUID()}` },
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

  const product = (
    tenantId: string,
    name: string,
    data: { quantity?: number; location?: string } = {},
  ) =>
    prisma.product.create({
      data: { tenantId, name, quantity: data.quantity ?? 0, ...data },
    });

  async function group(members: Array<{ tenantId: string; id: string }>) {
    const g = await prisma.productLinkGroup.create({ data: {} });
    groupIds.push(g.id);
    for (const m of members) {
      await prisma.productLinkMember.create({
        data: {
          groupId: g.id,
          tenantId: m.tenantId,
          productId: m.id,
          origin: 'COPY',
        },
      });
    }
    return g.id;
  }

  it('counts the other branches of each listed product in one page read, and /linked shows READ / NONE per branch', async () => {
    const centro = await world.tenant('Centro');
    const norte = await world.tenant('Norte');
    const sur = await world.tenant('Sur');
    const person = await world.member(centro, 'Gerente vínculos', [
      'Product:read',
      'ProductCost:read',
    ]);
    await alsoMemberOf(person.userId, norte, ['Product:read']);
    // Sur: someone else's branch; the person is not a member.
    await world.member(sur, 'Gerente Sur', ['Product:read']);

    const pc = await product(centro, 'Croquetas 2kg', { quantity: 5 });
    const pn = await product(norte, 'Croquetas 2kg', {
      quantity: 3,
      location: 'Pasillo 3',
    });
    const ps = await product(sur, 'Croquetas 2kg', { quantity: 9 });
    const unlinked = await product(centro, 'Sin vínculo');
    const lonely = await product(centro, 'Grupo de uno');
    const groupId = await group([
      { tenantId: centro, id: pc.id },
      { tenantId: norte, id: pn.id },
      { tenantId: sur, id: ps.id },
    ]);
    await group([{ tenantId: centro, id: lonely.id }]);

    const list = await prisma.globalPriceList.create({
      data: { name: `Mayoreo ${randomUUID()}` },
    });
    priceListIds.push(list.id);
    await prisma.priceList.create({
      data: {
        tenantId: centro,
        productId: pc.id,
        globalPriceListId: list.id,
        priceCents: 1000,
      },
    });
    await prisma.priceList.create({
      data: {
        tenantId: norte,
        productId: pn.id,
        globalPriceListId: list.id,
        priceCents: 1200,
      },
    });

    const auth = { Authorization: `Bearer ${person.token}` };

    const rows = await request(server()).get('/products').set(auth);
    expect(rows.status).toBe(200);
    const count = (id: string) =>
      (rows.body as Array<{ id: string; linkedBranchCount: number }>).find(
        (r) => r.id === id,
      )?.linkedBranchCount;
    expect(count(pc.id)).toBe(2);
    expect(count(unlinked.id)).toBe(0);
    expect(count(lonely.id)).toBe(0);

    const linked = await request(server())
      .get(`/products/${pc.id}/linked`)
      .set(auth);
    expect(linked.status).toBe(200);
    expect(linked.headers['cache-control']).toBe('no-store');
    expect(linked.body).toEqual({
      groupId,
      branches: [
        {
          tenantId: norte,
          name: 'Norte',
          access: 'READ',
          productId: pn.id,
          productName: 'Croquetas 2kg',
          archived: false,
          stock: {
            stockOnHand: 3,
            availableToSell: 3,
            stockOnHandDisplay: '3',
            availableToSellDisplay: '3',
            displayUnit: null,
            variants: [],
          },
          differingFields: ['location', `priceList:${list.id}`],
          // T8 — Norte's own value of each differing key (preview shape).
          differingValues: {
            location: 'Pasillo 3',
            [`priceList:${list.id}`]: { priceCents: 1200, tiers: [] },
          },
        },
        {
          tenantId: sur,
          name: 'Sur',
          access: 'NONE',
          productId: null,
          productName: null,
          archived: null,
        },
      ],
    });

    const unlinkedRead = await request(server())
      .get(`/products/${unlinked.id}/linked`)
      .set(auth);
    expect(unlinkedRead.body).toEqual({ groupId: null, branches: [] });

    // Another branch's product: the same 404 as the product detail.
    const foreign = await request(server())
      .get(`/products/${pn.id}/linked`)
      .set(auth);
    const foreignDetail = await request(server())
      .get(`/products/${pn.id}`)
      .set(auth);
    expect(foreign.status).toBe(404);
    expect(foreignDetail.status).toBe(404);
    expect({ ...foreign.body, timestamp: null }).toEqual({
      ...foreignDetail.body,
      timestamp: null,
    });
  });

  it('T8: differingValues per branch (cost only with read:ProductCost in both) and variantLinkKey on the detail variants', async () => {
    const centro = await world.tenant('Centro');
    const norte = await world.tenant('Norte');
    const sur = await world.tenant('Sur');
    const person = await world.member(centro, 'Gerente vínculos', [
      'Product:read',
      'ProductCost:read',
    ]);
    await alsoMemberOf(person.userId, norte, [
      'Product:read',
      'ProductCost:read',
    ]);
    // Sur: member without cost visibility → cost keys neither compared nor shown.
    await alsoMemberOf(person.userId, sur, ['Product:read']);

    const withVariants = (
      tenantId: string,
      cost: number,
      variants: Array<{ name: string; sku: string; cost: number }>,
    ) =>
      prisma.product.create({
        data: {
          tenantId,
          name: 'Collar',
          hasVariants: true,
          purchaseNetCostCents: cost,
          purchaseGrossCostCents: cost,
          variants: {
            create: variants.map((v) => ({
              tenantId,
              name: v.name,
              sku: v.sku,
              purchaseNetCostCents: v.cost,
            })),
          },
        },
        include: { variants: { orderBy: { name: 'asc' } } },
      });

    const pc = await withVariants(centro, 5000, [
      { name: 'Chico', sku: `C-${randomUUID()}`, cost: 100 },
      { name: 'Grande', sku: `G-${randomUUID()}`, cost: 300 },
    ]);
    const pn = await withVariants(norte, 7000, [
      { name: 'Chico', sku: `N-${randomUUID()}`, cost: 150 },
    ]);
    const ps = await withVariants(sur, 9000, [
      { name: 'Chico', sku: pc.variants[0].sku!, cost: 999 },
    ]);
    const groupId = await group([
      { tenantId: centro, id: pc.id },
      { tenantId: norte, id: pn.id },
      { tenantId: sur, id: ps.id },
    ]);
    const k1 = randomUUID();
    for (const [tenantId, variantId] of [
      [centro, pc.variants[0].id],
      [norte, pn.variants[0].id],
      [sur, ps.variants[0].id],
    ]) {
      await prisma.productVariantLink.create({
        data: { groupId, variantLinkKey: k1, tenantId, variantId },
      });
    }
    // Centro's «Grande» has no link row: unlinked.

    const auth = { Authorization: `Bearer ${person.token}` };
    const linked = await request(server())
      .get(`/products/${pc.id}/linked`)
      .set(auth);
    expect(linked.status).toBe(200);
    const { branches } = linked.body as {
      branches: Array<{
        name: string;
        differingFields?: string[];
        differingValues?: Record<string, unknown>;
      }>;
    };
    const byName = (name: string) => branches.find((b) => b.name === name)!;

    const nb = byName('Norte');
    expect(nb.differingFields).toEqual([
      'purchaseCost',
      `variant:${k1}:sku`,
      `variant:${k1}:purchaseCost`,
    ]);
    expect(nb.differingValues).toEqual({
      purchaseCost: { mode: 'NET', netCents: 7000, grossCents: 7000 },
      [`variant:${k1}:sku`]: pn.variants[0].sku,
      [`variant:${k1}:purchaseCost`]: 150,
    });

    // Sur: costs differ but are not compared; the variant sku is the same.
    const sb = byName('Sur');
    expect(sb.differingFields).toEqual([]);
    expect(sb.differingValues).toEqual({});

    // GET /products/:id — each variant with its key in this branch.
    const detail = await request(server()).get(`/products/${pc.id}`).set(auth);
    expect(detail.status).toBe(200);
    type DetailVariants = {
      variants: Array<{ id: string; variantLinkKey: unknown }>;
    };
    expect(
      (detail.body as DetailVariants).variants
        .map((v) => [v.id, v.variantLinkKey])
        .sort(),
    ).toEqual(
      [
        [pc.variants[0].id, k1],
        [pc.variants[1].id, null],
      ].sort(),
    );

    // Group left with one member → the key reads null.
    await prisma.productLinkMember.deleteMany({
      where: { groupId, tenantId: { in: [norte, sur] } },
    });
    const alone = await request(server()).get(`/products/${pc.id}`).set(auth);
    expect(
      (alone.body as DetailVariants).variants.map((v) => v.variantLinkKey),
    ).toEqual([null, null]);
  });
});
