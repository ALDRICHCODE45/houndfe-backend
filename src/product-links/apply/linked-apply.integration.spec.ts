/**
 * linked-products / T5 (S9, S10, S11, S12) against REAL PostgreSQL with the
 * real JWT → tenant → CASL guard chain and two real branches (Centro =
 * session, Norte = linked target where the person edits):
 *   - preview shows Norte's own price (sameAsSource false) and a token;
 *   - a stale token answers SKIPPED CONFLICT with Norte's current values and
 *     writes nothing there;
 *   - apply with excludeChanges writes only the non-excluded keys in Norte,
 *     through the normal edit paths, as the person; Norte keeps its own
 *     price; the source and Norte's stock are untouched; one APPLY audit row
 *     per call.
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

describeIfDb('linked apply (PostgreSQL, linked-products T5)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const groupIds: string[] = [];
  const priceListIds: string[] = [];
  const users: string[] = [];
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
              JWT_REFRESH_SECRET: 'linked-apply-refresh',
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
    await prisma.productLinkEvent.deleteMany({
      where: { actorId: { in: users } },
    });
    await prisma.productLinkGroup.deleteMany({
      where: { id: { in: groupIds } },
    });
    await world.cleanup();
    await prisma.globalPriceList.deleteMany({
      where: { id: { in: priceListIds } },
    });
    groupIds.length = 0;
    priceListIds.length = 0;
    users.length = 0;
  });

  afterAll(async () => {
    await app?.close();
    await disconnectWorldPrisma();
  });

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

  it('previews Norte’s own price, refuses a stale token, and applies only the non-excluded keys', async () => {
    const centro = await world.tenant('Centro');
    const norte = await world.tenant('Norte');
    const person = await world.member(centro, 'Gerente vínculos', [
      'Product:read',
      'ProductCost:read',
    ]);
    users.push(person.userId);
    await alsoMemberOf(person.userId, norte, [
      'Product:read',
      'Product:update',
      'ProductCost:read',
    ]);

    const pc = await prisma.product.create({
      data: {
        tenantId: centro,
        name: 'Croquetas 2kg',
        location: 'Pasillo 1',
        quantity: 5,
      },
    });
    const pn = await prisma.product.create({
      data: {
        tenantId: norte,
        name: 'Croquetas',
        location: 'Pasillo 3',
        quantity: 3,
      },
    });
    const group = await prisma.productLinkGroup.create({ data: {} });
    groupIds.push(group.id);
    for (const m of [
      { tenantId: centro, productId: pc.id },
      { tenantId: norte, productId: pn.id },
    ]) {
      await prisma.productLinkMember.create({
        data: { groupId: group.id, ...m, origin: 'COPY' },
      });
    }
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
    const priceKey = `priceList:${list.id}`;
    const changes = ['name', 'location', priceKey];
    const preview = () =>
      request(server())
        .post(`/products/${pc.id}/linked/preview`)
        .set(auth)
        .send({ changes });

    // 1. Preview: Norte has its own price and name.
    const first = await preview();
    expect(first.status).toBe(200);
    expect(first.body).toEqual({
      groupId: group.id,
      source: {
        values: {
          name: 'Croquetas 2kg',
          location: 'Pasillo 1',
          [priceKey]: { priceCents: 1000, tiers: [] },
        },
        redacted: [],
      },
      branches: [
        {
          tenantId: norte,
          name: 'Norte',
          productId: pn.id,
          access: 'EDIT',
          token: expect.stringMatching(/^v1\./) as string,
          fields: {
            name: { value: 'Croquetas', sameAsSource: false },
            location: { value: 'Pasillo 3', sameAsSource: false },
            [priceKey]: {
              value: { priceCents: 1200, tiers: [] },
              sameAsSource: false,
            },
          },
        },
      ],
    });
    const staleToken = (first.body as { branches: Array<{ token: string }> })
      .branches[0].token;

    // 2. Someone edits Norte after the preview: the stale token conflicts
    //    and nothing is written there.
    await prisma.product.update({
      where: { id: pn.id },
      data: { name: 'Croqueta 2 kg' },
    });
    const conflict = await request(server())
      .post(`/products/${pc.id}/linked/apply`)
      .set(auth)
      .send({
        changes,
        targets: [
          { tenantId: norte, token: staleToken, excludeChanges: [priceKey] },
        ],
      });
    expect(conflict.status).toBe(200);
    expect(conflict.body).toEqual({
      results: [
        {
          tenantId: norte,
          status: 'SKIPPED',
          reason: 'CONFLICT',
          fields: {
            name: { value: 'Croqueta 2 kg' },
            location: { value: 'Pasillo 3' },
            [priceKey]: { value: { priceCents: 1200, tiers: [] } },
          },
        },
      ],
    });
    expect(
      await prisma.product.findUniqueOrThrow({
        where: { id: pn.id },
        select: { name: true, location: true },
      }),
    ).toEqual({ name: 'Croqueta 2 kg', location: 'Pasillo 3' });

    // 3. Fresh preview + apply excluding the price list.
    const second = await preview();
    const token = (second.body as { branches: Array<{ token: string }> })
      .branches[0].token;
    expect(token).not.toBe(staleToken);
    const applied = await request(server())
      .post(`/products/${pc.id}/linked/apply`)
      .set(auth)
      .send({
        changes,
        targets: [{ tenantId: norte, token, excludeChanges: [priceKey] }],
      });
    expect(applied.status).toBe(200);
    expect(applied.body).toEqual({
      results: [
        {
          tenantId: norte,
          status: 'APPLIED',
          applied: ['name', 'location'],
          excluded: [priceKey],
        },
      ],
    });

    const norteNow = await prisma.product.findUniqueOrThrow({
      where: { id: pn.id },
      select: {
        name: true,
        location: true,
        quantity: true,
        priceLists: { select: { globalPriceListId: true, priceCents: true } },
      },
    });
    expect(norteNow).toEqual({
      name: 'Croquetas 2kg',
      location: 'Pasillo 1',
      quantity: 3,
      priceLists: [{ globalPriceListId: list.id, priceCents: 1200 }],
    });
    const centroNow = await prisma.product.findUniqueOrThrow({
      where: { id: pc.id },
      select: {
        name: true,
        location: true,
        quantity: true,
        priceLists: { select: { priceCents: true } },
      },
    });
    expect(centroNow).toEqual({
      name: 'Croquetas 2kg',
      location: 'Pasillo 1',
      quantity: 5,
      priceLists: [{ priceCents: 1000 }],
    });
    // No stock movement in either branch.
    expect(
      await prisma.stockMovement.count({
        where: { productId: { in: [pc.id, pn.id] } },
      }),
    ).toBe(0);

    // 4. Applying again: already equal.
    const again = await request(server())
      .post(`/products/${pc.id}/linked/apply`)
      .set(auth)
      .send({
        changes,
        targets: [{ tenantId: norte, excludeChanges: [priceKey] }],
      });
    expect(again.body).toEqual({
      results: [{ tenantId: norte, status: 'UNCHANGED', excluded: [priceKey] }],
    });

    const events = await prisma.productLinkEvent.findMany({
      where: { sourceTenantId: centro },
      orderBy: { createdAt: 'asc' },
      select: {
        groupId: true,
        actorId: true,
        targetTenantId: true,
        op: true,
        fields: true,
        status: true,
        reason: true,
      },
    });
    const row = {
      groupId: group.id,
      actorId: person.userId,
      targetTenantId: norte,
      op: 'APPLY',
    };
    expect(events).toEqual([
      {
        ...row,
        fields: ['name', 'location'],
        status: 'SKIPPED',
        reason: 'CONFLICT',
      },
      { ...row, fields: ['name', 'location'], status: 'APPLIED', reason: null },
      {
        ...row,
        fields: ['name', 'location'],
        status: 'UNCHANGED',
        reason: null,
      },
    ]);
  });

  it('is all or nothing per branch across edit paths, and writes linked variant prices', async () => {
    const centro = await world.tenant('Centro');
    const norte = await world.tenant('Norte');
    const person = await world.member(centro, 'Gerente variantes', [
      'Product:read',
    ]);
    users.push(person.userId);
    await alsoMemberOf(person.userId, norte, [
      'Product:read',
      'Product:update',
    ]);

    const pc = await prisma.product.create({
      data: {
        tenantId: centro,
        name: 'Playera',
        location: 'Pasillo 1',
        hasVariants: true,
      },
    });
    const pn = await prisma.product.create({
      data: {
        tenantId: norte,
        name: 'Playera',
        location: 'Pasillo 3',
        hasVariants: true,
      },
    });
    // Norte already uses the SKU of the source variant on another product.
    await prisma.product.create({
      data: { tenantId: norte, name: 'Otro', sku: 'RES-1' },
    });
    const vc = await prisma.variant.create({
      data: {
        tenantId: centro,
        productId: pc.id,
        name: 'Chica',
        sku: 'RES-1',
        quantity: 2,
      },
    });
    const vn = await prisma.variant.create({
      data: {
        tenantId: norte,
        productId: pn.id,
        name: 'Chica',
        sku: 'RES-N',
        quantity: 4,
      },
    });
    const group = await prisma.productLinkGroup.create({ data: {} });
    groupIds.push(group.id);
    for (const m of [
      { tenantId: centro, productId: pc.id },
      { tenantId: norte, productId: pn.id },
    ]) {
      await prisma.productLinkMember.create({
        data: { groupId: group.id, ...m, origin: 'COPY' },
      });
    }
    const key = randomUUID();
    await prisma.productVariantLink.createMany({
      data: [
        {
          groupId: group.id,
          variantLinkKey: key,
          tenantId: centro,
          variantId: vc.id,
        },
        {
          groupId: group.id,
          variantLinkKey: key,
          tenantId: norte,
          variantId: vn.id,
        },
      ],
    });
    const list = await prisma.globalPriceList.create({
      data: { name: `Mayoreo ${randomUUID()}` },
    });
    priceListIds.push(list.id);
    const plc = await prisma.priceList.create({
      data: {
        tenantId: centro,
        productId: pc.id,
        globalPriceListId: list.id,
        priceCents: 0,
      },
    });
    const pln = await prisma.priceList.create({
      data: {
        tenantId: norte,
        productId: pn.id,
        globalPriceListId: list.id,
        priceCents: 0,
      },
    });
    await prisma.variantPrice.create({
      data: {
        tenantId: centro,
        variantId: vc.id,
        priceListId: plc.id,
        priceCents: 900,
      },
    });
    await prisma.variantPrice.create({
      data: {
        tenantId: norte,
        variantId: vn.id,
        priceListId: pln.id,
        priceCents: 700,
      },
    });

    const auth = { Authorization: `Bearer ${person.token}` };
    const apply = (changes: string[]) =>
      request(server())
        .post(`/products/${pc.id}/linked/apply`)
        .set(auth)
        .send({ changes, targets: [{ tenantId: norte }] });

    // The location write runs first and succeeds; the variant SKU is taken
    // there: the whole branch rolls back.
    const taken = await apply(['location', `variant:${key}:sku`]);
    expect(taken.status).toBe(200);
    expect(taken.body).toEqual({
      results: [{ tenantId: norte, status: 'SKIPPED', reason: 'SKU_TAKEN' }],
    });
    expect(
      await prisma.product.findUniqueOrThrow({
        where: { id: pn.id },
        select: { location: true },
      }),
    ).toEqual({ location: 'Pasillo 3' });

    const priceKey = `variant:${key}:price:${list.id}`;
    const ok = await apply(['location', priceKey]);
    expect(ok.body).toEqual({
      results: [
        {
          tenantId: norte,
          status: 'APPLIED',
          applied: ['location', priceKey],
          excluded: [],
        },
      ],
    });
    expect(
      await prisma.product.findUniqueOrThrow({
        where: { id: pn.id },
        select: { location: true },
      }),
    ).toEqual({ location: 'Pasillo 1' });
    expect(
      await prisma.variant.findUniqueOrThrow({
        where: { id: vn.id },
        select: {
          sku: true,
          quantity: true,
          variantPrices: { select: { priceCents: true } },
        },
      }),
    ).toEqual({
      sku: 'RES-N',
      quantity: 4,
      variantPrices: [{ priceCents: 900 }],
    });
    expect(
      await prisma.productLinkEvent.findMany({
        where: { sourceTenantId: centro },
        orderBy: { createdAt: 'asc' },
        select: { status: true, reason: true },
      }),
    ).toEqual([
      { status: 'SKIPPED', reason: 'SKU_TAKEN' },
      { status: 'APPLIED', reason: null },
    ]);
  });
});
