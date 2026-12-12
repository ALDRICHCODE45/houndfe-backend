/**
 * linked-products / T12 (S9, S14, doc 75 §8.1) against REAL PostgreSQL with
 * the real JWT → tenant → CASL guard chain and three real branches:
 *   Centro (session; create / read / update products), Norte (same) and Sur
 *   (update:Product only, NO read:Product).
 * Steps, through the real routes: create a product with variants in Centro,
 * copy it to Norte, apply a name change to Norte excluding `location`, unpair
 * a variant pair by hand, link a Sur product into the group, dismiss a Norte
 * product («No son el mismo»), unlink. Then:
 *   - GET /products/:centro/link-history answers every event, newest first,
 *     with ops / statuses / keys, Norte with its product and Sur name only;
 *   - GET /products/:norte/link-history (session Norte) answers only the
 *     events whose source or target is that product;
 *   - paging with limit=2 walks the same order; the history survives the
 *     deletion of the other product (plain ids, no FK);
 *   - a legacy row (no product ids) of the current group shows up with the
 *     other side's product null.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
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
import { ProductLinkCopiesModule } from '../copies/product-link-copies.module';
import { ProductLinksModule } from '../product-links.module';
import { ProductLinkSuggestionsModule } from '../suggestions/suggestions.module';
import type { LinkHistoryItem, LinkHistoryPage } from './link-history.service';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

const FULL = ['Product:read', 'Product:update', 'Product:create'];
const jwt = new JwtService({ secret: TEST_JWT_SECRET });
const pause = () => new Promise((r) => setTimeout(r, 15));

describeIfDb('link history (PostgreSQL, linked-products T12)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const users: string[] = [];
  const groupIds: string[] = [];
  let createdDefaultList: string | null = null;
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
              JWT_REFRESH_SECRET: 'link-history-refresh',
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
        ProductLinkCopiesModule,
        ProductLinkSuggestionsModule,
      ],
    });
    // A product create writes its default price list (like the copies spec).
    const existing = await prisma.globalPriceList.findFirst({
      where: { isDefault: true },
    });
    if (!existing) {
      createdDefaultList = (
        await prisma.globalPriceList.create({
          data: { name: `PUBLICO-hist-${randomUUID()}`, isDefault: true },
        })
      ).id;
    }
  });

  afterEach(async () => {
    await prisma.productLinkEvent.deleteMany({
      where: { actorId: { in: users } },
    });
    await prisma.productLinkGroup.deleteMany({
      where: {
        OR: [{ createdById: { in: users } }, { id: { in: groupIds } }],
      },
    });
    await world.cleanup();
    users.length = 0;
    groupIds.length = 0;
  });

  afterAll(async () => {
    if (createdDefaultList) {
      await prisma.globalPriceList
        .delete({ where: { id: createdDefaultList } })
        .catch(() => undefined);
    }
    await app?.close();
    await disconnectWorldPrisma();
  });

  async function alsoMemberOf(
    userId: string,
    tenantId: string,
    grants: string[],
  ) {
    const role = await prisma.role.create({
      data: { tenantId, name: `hist-${randomUUID()}` },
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

  const tokenIn = (userId: string, tenantId: string) =>
    jwt.sign(
      {
        sub: userId,
        email: `${userId}@dz.test`,
        tenantId,
        tenantSlug: `dz-${tenantId}`,
        isSuperAdmin: false,
      },
      { expiresIn: '1h' },
    );

  async function world3() {
    const centro = await world.tenant('Centro');
    const norte = await world.tenant('Norte');
    const sur = await world.tenant('Sur');
    const person = await world.member(centro, 'Ana', FULL);
    users.push(person.userId);
    await alsoMemberOf(person.userId, norte, FULL);
    // Sur: may link (update:Product) but NOT read products there.
    await alsoMemberOf(person.userId, sur, ['Product:update']);
    return { centro, norte, sur, person };
  }

  const history = async (
    token: string,
    productId: string,
    query = '',
  ): Promise<LinkHistoryPage> => {
    const res = await request(server())
      .get(`/products/${productId}/link-history${query}`)
      .set({ Authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
    return res.body as LinkHistoryPage;
  };

  it('records every operation with its products and reads it back per product, newest first, gated per branch', async () => {
    const { centro, norte, sur, person } = await world3();
    const auth = { Authorization: `Bearer ${person.token}` };
    const tag = randomUUID().slice(0, 8).toUpperCase();

    // 0. A product with variants in Centro (the real create route).
    const created = await request(server())
      .post('/products')
      .set(auth)
      .send({
        name: `Playera ${tag}`,
        location: 'Pasillo 1',
        hasVariants: true,
        priceCents: 10000,
        axes: [{ name: 'Talla' }],
        variants: [
          { options: [{ axis: 'Talla', value: 'Chica' }], quantity: 2 },
          { options: [{ axis: 'Talla', value: 'Grande' }], quantity: 1 },
        ],
      });
    expect(created.status).toBe(201);
    const pc = (created.body as { id: string }).id;
    const chica = await prisma.variant.findFirstOrThrow({
      where: { tenantId: centro, productId: pc, name: 'Chica' },
    });

    // 1. COPY to Norte.
    const copied = await request(server())
      .post('/product-links/copies')
      .set(auth)
      .send({
        items: [
          { sourceProductId: pc, targets: [{ tenantId: norte, mode: 'SAME' }] },
        ],
      });
    expect(copied.status).toBe(200);
    const copyResult = (
      copied.body as {
        items: Array<{
          groupId: string;
          results: Array<{ status: string; productId: string }>;
        }>;
      }
    ).items[0];
    expect(copyResult.results[0].status).toBe('CREATED');
    const pn = copyResult.results[0].productId;
    groupIds.push(copyResult.groupId);
    await pause();

    // 2. APPLY a new name to Norte, excluding `location`.
    await prisma.product.update({
      where: { id: pc },
      data: { name: `Playera ${tag} v2`, location: 'Pasillo 9' },
    });
    const applied = await request(server())
      .post(`/products/${pc}/linked/apply`)
      .set(auth)
      .send({
        changes: ['name', 'location'],
        targets: [{ tenantId: norte, excludeChanges: ['location'] }],
      });
    expect(applied.status).toBe(200);
    expect(
      (applied.body as { results: Array<{ status: string }> }).results[0]
        .status,
    ).toBe('APPLIED');
    await pause();

    // 3. PAIR_VARIANTS: unpair Chica from Norte.
    const chicaKey = (
      await prisma.productVariantLink.findFirstOrThrow({
        where: { tenantId: centro, variantId: chica.id },
      })
    ).variantLinkKey;
    const paired = await request(server())
      .put(`/products/${pc}/linked/variants`)
      .set(auth)
      .send({
        links: [
          { variantId: chica.id, tenantId: norte, targetVariantId: null },
        ],
      });
    expect(paired.status).toBe(200);
    await pause();

    // 4. LINK a Sur product into the group (Sur: update only, no read).
    const ps = await prisma.product.create({
      data: { tenantId: sur, name: `Playera Sur ${tag}`, quantity: 0 },
    });
    const linked = await request(server())
      .post('/product-links')
      .set(auth)
      .send({
        groups: [
          {
            members: [
              { tenantId: centro, productId: pc },
              { tenantId: sur, productId: ps.id },
            ],
          },
        ],
      });
    expect(
      (linked.body as { results: Array<{ status: string }> }).results[0].status,
    ).toBe('LINKED');
    await pause();

    // 5. DISMISS: a Norte product that is not the same.
    const other = await prisma.product.create({
      data: { tenantId: norte, name: `Otra ${tag}`, quantity: 0 },
    });
    const dismissed = await request(server())
      .post('/product-links/dismissals')
      .set(auth)
      .send({
        pairs: [
          {
            a: { tenantId: centro, productId: pc },
            b: { tenantId: norte, productId: other.id },
          },
        ],
      });
    expect(
      (dismissed.body as { results: Array<{ status: string }> }).results[0]
        .status,
    ).toBe('DISMISSED');
    await pause();

    // 6. UNLINK Centro's product.
    await request(server())
      .delete(`/products/${pc}/link`)
      .set(auth)
      .expect(204);

    // ---- History of Centro's product (session Centro).
    const page = await history(person.token, pc);
    expect(page.nextCursor).toBeNull();
    const view = (i: LinkHistoryItem) => ({
      op: i.op,
      status: i.status,
      reason: i.reason,
      source: [i.source.name, i.source.productId],
      target: i.target ? [i.target.name, i.target.productId] : null,
      keys: i.keys,
    });
    const items = page.items.map(view);
    const none = { applied: [], excluded: [] };
    expect(items[0]).toEqual({
      op: 'UNLINK',
      status: 'UNLINKED',
      reason: null,
      source: ['Centro', pc],
      target: ['Centro', pc],
      keys: none,
    });
    expect(items[1]).toEqual({
      op: 'DISMISS',
      status: 'DISMISSED',
      reason: null,
      source: ['Centro', pc],
      target: ['Norte', other.id],
      keys: none,
    });
    // The two LINK rows of one transaction share their timestamp.
    expect(items.slice(2, 4)).toEqual(
      expect.arrayContaining([
        {
          op: 'LINK',
          status: 'LINKED',
          reason: null,
          source: ['Centro', pc],
          target: ['Centro', pc],
          keys: none,
        },
        {
          op: 'LINK',
          status: 'LINKED',
          reason: null,
          source: ['Centro', pc],
          // S9: no read:Product in Sur → its name only.
          target: ['Sur', null],
          keys: none,
        },
      ]),
    );
    expect(items.slice(4)).toEqual([
      {
        op: 'PAIR_VARIANTS',
        status: 'PAIRED',
        reason: null,
        source: ['Centro', pc],
        target: ['Norte', pn],
        keys: { applied: [chicaKey], excluded: [] },
      },
      {
        op: 'APPLY',
        status: 'APPLIED',
        reason: null,
        source: ['Centro', pc],
        target: ['Norte', pn],
        keys: { applied: ['name'], excluded: ['location'] },
      },
      {
        op: 'COPY',
        status: 'CREATED',
        reason: null,
        source: ['Centro', pc],
        target: ['Norte', pn],
        keys: none,
      },
    ]);
    const sur0 = page.items.find((i) => i.target?.name === 'Sur')!;
    expect(sur0.target).toEqual({
      tenantId: sur,
      name: 'Sur',
      productId: null,
      productName: null,
    });
    const apply0 = page.items.find((i) => i.op === 'APPLY')!;
    expect(apply0).toMatchObject({
      by: { userId: person.userId, name: 'Ana' },
      code: null,
      warnings: [],
      source: { productName: `Playera ${tag} v2` },
      target: { productName: `Playera ${tag} v2` },
    });
    // Never a value: only key names.
    expect(JSON.stringify(page)).not.toContain('Pasillo');

    // ---- Paging: limit=2 walks the very same order.
    const walked: string[] = [];
    let cursor: string | null = null;
    do {
      const q: string = cursor
        ? `?limit=2&cursor=${encodeURIComponent(cursor)}`
        : '?limit=2';
      const p = await history(person.token, pc, q);
      walked.push(...p.items.map((i) => i.id));
      cursor = p.nextCursor;
    } while (cursor);
    expect(walked).toEqual(page.items.map((i) => i.id));

    // ---- History of Norte's copy (session Norte): only its own events.
    const norteToken = tokenIn(person.userId, norte);
    const fromNorte = await history(norteToken, pn);
    expect(fromNorte.items.map((i) => [i.op, i.status])).toEqual([
      ['PAIR_VARIANTS', 'PAIRED'],
      ['APPLY', 'APPLIED'],
      ['COPY', 'CREATED'],
    ]);
    expect(fromNorte.items[0].source).toEqual({
      tenantId: centro,
      name: 'Centro',
      productId: pc,
      productName: `Playera ${tag} v2`,
    });

    // ---- The history survives deleting the other product (no FK).
    await prisma.product.delete({ where: { id: other.id } });
    const after = await history(person.token, pc);
    expect(after.items).toHaveLength(page.items.length);
    expect(after.items[1].target).toEqual({
      tenantId: norte,
      name: 'Norte',
      productId: other.id,
      productName: null,
    });

    // ---- Bad limit / unknown product.
    await request(server())
      .get(`/products/${pc}/link-history?limit=51`)
      .set(auth)
      .expect(400);
    await request(server())
      .get(`/products/${pn}/link-history`)
      .set(auth)
      .expect(404);
  });

  it('shows legacy rows (no product ids) of the current real group touching the session branch, other side null', async () => {
    const { centro, norte, sur, person } = await world3();
    const pc = await prisma.product.create({
      data: { tenantId: centro, name: 'Legacy C', quantity: 0 },
    });
    const pn = await prisma.product.create({
      data: { tenantId: norte, name: 'Legacy N', quantity: 0 },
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
    const base = {
      actorId: person.userId,
      status: 'APPLIED',
      op: 'APPLY',
      fields: ['name'],
    };
    // Same timestamp on purpose: ordered by id within it.
    const at = new Date('2026-12-01T10:00:00.000Z');
    await prisma.productLinkEvent.createMany({
      data: [
        {
          ...base,
          id: randomUUID(),
          groupId: group.id,
          sourceTenantId: centro,
          targetTenantId: norte,
          createdAt: at,
        },
        {
          ...base,
          id: randomUUID(),
          groupId: group.id,
          sourceTenantId: norte,
          targetTenantId: centro,
          createdAt: at,
        },
        // Not touching Centro: never shown here.
        {
          ...base,
          id: randomUUID(),
          groupId: group.id,
          sourceTenantId: norte,
          targetTenantId: sur,
          createdAt: at,
        },
        // Another (old) group: never shown.
        {
          ...base,
          id: randomUUID(),
          groupId: null,
          sourceTenantId: centro,
          targetTenantId: norte,
          createdAt: at,
        },
      ],
    });
    const page = await history(person.token, pc.id);
    expect(page.items).toHaveLength(2);
    const ids = page.items.map((i) => i.id);
    const sides = page.items.map((i) => [
      i.source.name,
      i.source.productId,
      i.target?.name,
      i.target?.productId,
    ]);
    expect(sides).toEqual(
      expect.arrayContaining([
        ['Centro', pc.id, 'Norte', null],
        ['Norte', null, 'Centro', pc.id],
      ]),
    );
    expect(page.items[0].keys).toEqual({ applied: ['name'], excluded: [] });

    // limit=1 twice: the tie is walked without repeats.
    const first = await history(person.token, pc.id, '?limit=1');
    const second = await history(
      person.token,
      pc.id,
      `?limit=1&cursor=${encodeURIComponent(first.nextCursor!)}`,
    );
    expect([first.items[0].id, second.items[0].id]).toEqual(ids);
    expect(second.nextCursor).toBeNull();
  });
});
