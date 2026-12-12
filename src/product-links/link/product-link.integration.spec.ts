/**
 * linked-products / T10 (S9, S13, doc 75 §6.2-§6.4) against REAL PostgreSQL
 * with the real JWT → tenant → CASL guard chain and real tenants:
 *   - POST /product-links dryRun answers the plan and writes nothing; the
 *     real run answers the same plan, links the products and auto-matches
 *     their variants by barcode twin (UPC-A ↔ EAN-13) and by combination,
 *     audits one LINK row per branch and never touches the products;
 *   - two disjoint groups merge (existing variant links kept, the colliding
 *     key re-keyed, the merged group's audit rows moved);
 *   - concurrent links (Promise.all) of the same pair, and of overlapping
 *     pairs, end in ONE group;
 *   - PUT /products/:id/linked/variants pairs and unpairs by hand;
 *   - DELETE /products/:id/link leaves the others linked, or dissolves.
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
import type { LinkedVariantView, VariantMatches } from './link.types';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

const EDITOR = ['Product:read', 'Product:update'];

const anyString = expect.any(String) as unknown as string;

/** The loose view of one result the assertions read. */
interface Result {
  status: string;
  reason?: string;
  groupId: string;
  merged?: boolean;
  variantMatches: VariantMatches;
}
const resultsOf = (res: { body: unknown }) =>
  (res.body as { results: Result[] }).results;
const bodyOf = <T>(res: { body: unknown }) => res.body as T;

describeIfDb('link existing products (PostgreSQL, linked-products T10)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const users: string[] = [];
  const seededGroups: string[] = [];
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
              JWT_REFRESH_SECRET: 'link-existing-refresh',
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
      where: {
        OR: [{ createdById: { in: users } }, { id: { in: seededGroups } }],
      },
    });
    await world.cleanup();
    users.length = 0;
    seededGroups.length = 0;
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
      data: { tenantId, name: `link-${randomUUID()}` },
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

  /** Centro, Norte, Sur (+ Oeste); the person edits products in all. */
  async function branches() {
    const centro = await world.tenant('Centro');
    const norte = await world.tenant('Norte');
    const sur = await world.tenant('Sur');
    const oeste = await world.tenant('Oeste');
    const person = await world.member(centro, 'Gerente vínculos', EDITOR);
    users.push(person.userId);
    for (const t of [norte, sur, oeste]) {
      await alsoMemberOf(person.userId, t, EDITOR);
    }
    return { centro, norte, sur, oeste, person };
  }

  const product = (tenantId: string, name: string, hasVariants = false) =>
    prisma.product.create({
      data: { tenantId, name, quantity: 7, hasVariants },
    });

  const variant = (
    tenantId: string,
    productId: string,
    name: string,
    data: { barcode?: string; sku?: string; combinationKey?: string } = {},
  ) =>
    prisma.variant.create({
      data: { tenantId, productId, name, quantity: 3, ...data },
    });

  const memberRows = (productIds: string[]) =>
    prisma.productLinkMember.findMany({
      where: { productId: { in: productIds } },
      orderBy: { tenantId: 'asc' },
    });

  it('dryRun plans without writing; the real run links, auto-matches variants (barcode twin, combination) and audits', async () => {
    const { centro, norte, person } = await branches();
    const pc = await product(centro, 'Playera', true);
    const pn = await product(norte, 'Playera', true);
    const c1 = await variant(centro, pc.id, 'Blanca', {
      barcode: '012345678905',
    });
    const c2 = await variant(centro, pc.id, 'Azul / L', {
      combinationKey: 'azul|l',
    });
    const c3 = await variant(centro, pc.id, 'Verde / S', {
      combinationKey: 'verde|s',
    });
    const n1 = await variant(norte, pn.id, 'Blanca', {
      barcode: '0012345678905',
    });
    const n2 = await variant(norte, pn.id, 'Azul / L', {
      combinationKey: 'azul|l',
    });
    const n3 = await variant(norte, pn.id, 'Negro / XL', {
      combinationKey: 'negro|xl',
    });
    const before = await prisma.product.findMany({
      where: { id: { in: [pc.id, pn.id] } },
      include: { variants: true },
      orderBy: { id: 'asc' },
    });

    const auth = { Authorization: `Bearer ${person.token}` };
    const body = {
      groups: [
        {
          members: [
            { tenantId: centro, productId: pc.id },
            { tenantId: norte, productId: pn.id },
          ],
        },
      ],
    };
    const dry = await request(server())
      .post('/product-links')
      .set(auth)
      .send({ ...body, dryRun: true });
    expect(dry.status).toBe(200);
    expect(dry.headers['cache-control']).toBe('no-store');
    const ref = (v: { id: string; tenantId: string; name: string }) => ({
      tenantId: v.tenantId,
      variantId: v.id,
      name: v.name,
    });
    expect(dry.body).toEqual({
      results: [
        {
          status: 'WOULD_LINK',
          groupId: null,
          merged: false,
          variantMatches: {
            matched: [
              {
                variantLinkKey: anyString,
                matchedBy: 'BARCODE',
                variants: [ref(c1), ref(n1)],
              },
              {
                variantLinkKey: anyString,
                matchedBy: 'COMBINATION',
                variants: [ref(c2), ref(n2)],
              },
            ],
            unmatched: [ref(c3), ref(n3)],
          },
        },
      ],
    });
    expect(await memberRows([pc.id, pn.id])).toEqual([]);
    expect(
      await prisma.productVariantLink.count({
        where: { tenantId: { in: [centro, norte] } },
      }),
    ).toBe(0);
    expect(
      await prisma.productLinkEvent.count({
        where: { actorId: person.userId },
      }),
    ).toBe(0);

    const real = await request(server())
      .post('/product-links')
      .set(auth)
      .send(body);
    expect(real.status).toBe(200);
    const result = resultsOf(real)[0];
    expect(result).toEqual({
      ...resultsOf(dry)[0],
      status: 'LINKED',
      groupId: anyString,
    });
    const members = await memberRows([pc.id, pn.id]);
    expect(members).toHaveLength(2);
    for (const m of members) {
      expect(m).toMatchObject({
        groupId: result.groupId,
        origin: 'LINK_EXISTING',
        linkedById: person.userId,
      });
    }
    const links = await prisma.productVariantLink.findMany({
      where: { groupId: result.groupId },
    });
    const keyOf = new Map(links.map((l) => [l.variantId, l.variantLinkKey]));
    expect(links).toHaveLength(4);
    expect(keyOf.get(c1.id)).toBe(keyOf.get(n1.id));
    expect(keyOf.get(c2.id)).toBe(keyOf.get(n2.id));
    expect(keyOf.get(c1.id)).not.toBe(keyOf.get(c2.id));
    expect(links.find((l) => l.variantId === n1.id)?.tenantId).toBe(norte);
    const events = await prisma.productLinkEvent.findMany({
      where: { actorId: person.userId },
      orderBy: { targetTenantId: 'asc' },
    });
    expect(
      events.map((e) => [
        e.op,
        e.status,
        e.groupId,
        e.sourceTenantId,
        e.targetTenantId,
      ]),
    ).toEqual(
      [centro, norte]
        .sort()
        .map((t) => ['LINK', 'LINKED', result.groupId, centro, t]),
    );
    // Product fields and stock are never written.
    expect(
      await prisma.product.findMany({
        where: { id: { in: [pc.id, pn.id] } },
        include: { variants: true },
        orderBy: { id: 'asc' },
      }),
    ).toEqual(before);

    const again = await request(server())
      .post('/product-links')
      .set(auth)
      .send(body);
    expect(resultsOf(again)).toEqual([
      { status: 'SKIPPED', reason: 'ALREADY_LINKED', groupId: result.groupId },
    ]);
  });

  it('merges two disjoint groups keeping their variant links (colliding key re-keyed)', async () => {
    const { centro, norte, sur, oeste, person } = await branches();
    const [pc, pn, ps, po] = await Promise.all([
      product(centro, 'Croquetas', true),
      product(norte, 'Croquetas', true),
      product(sur, 'Croquetas', true),
      product(oeste, 'Croquetas', true),
    ]);
    const vc = await variant(centro, pc.id, '2 kg');
    const vn = await variant(norte, pn.id, '2 kg');
    const vs = await variant(sur, ps.id, '5 kg');
    const vo = await variant(oeste, po.id, '5 kg');
    const key = randomUUID();
    const seed = async (
      createdAt: Date,
      rows: Array<{ tenantId: string; productId: string; variantId: string }>,
    ) => {
      const g = await prisma.productLinkGroup.create({ data: { createdAt } });
      seededGroups.push(g.id);
      for (const r of rows) {
        await prisma.productLinkMember.create({
          data: {
            groupId: g.id,
            tenantId: r.tenantId,
            productId: r.productId,
            origin: 'COPY',
          },
        });
        await prisma.productVariantLink.create({
          data: {
            groupId: g.id,
            variantLinkKey: key,
            tenantId: r.tenantId,
            variantId: r.variantId,
          },
        });
      }
      return g.id;
    };
    const g1 = await seed(new Date('2026-01-01'), [
      { tenantId: centro, productId: pc.id, variantId: vc.id },
      { tenantId: norte, productId: pn.id, variantId: vn.id },
    ]);
    const g2 = await seed(new Date('2026-02-01'), [
      { tenantId: sur, productId: ps.id, variantId: vs.id },
      { tenantId: oeste, productId: po.id, variantId: vo.id },
    ]);
    const old = await prisma.productLinkEvent.create({
      data: {
        groupId: g2,
        actorId: person.userId,
        sourceTenantId: sur,
        targetTenantId: oeste,
        op: 'COPY',
        status: 'CREATED',
      },
    });

    const res = await request(server())
      .post('/product-links')
      .set({ Authorization: `Bearer ${person.token}` })
      .send({
        groups: [
          {
            members: [
              { tenantId: centro, productId: pc.id },
              { tenantId: sur, productId: ps.id },
            ],
          },
        ],
      });
    expect(res.status).toBe(200);
    expect(resultsOf(res)).toEqual([
      {
        status: 'LINKED',
        groupId: g1,
        merged: true,
        variantMatches: { matched: [], unmatched: [] },
      },
    ]);
    expect(
      await prisma.productLinkGroup.findUnique({ where: { id: g2 } }),
    ).toBeNull();
    expect(
      (await memberRows([pc.id, pn.id, ps.id, po.id])).every(
        (m) => m.groupId === g1,
      ),
    ).toBe(true);
    const links = await prisma.productVariantLink.findMany({
      where: { groupId: g1 },
    });
    const keyOf = new Map(links.map((l) => [l.variantId, l.variantLinkKey]));
    expect(links).toHaveLength(4);
    expect(keyOf.get(vc.id)).toBe(key);
    expect(keyOf.get(vn.id)).toBe(key);
    expect(keyOf.get(vs.id)).not.toBe(key);
    expect(keyOf.get(vs.id)).toBe(keyOf.get(vo.id));
    expect(
      (await prisma.productLinkEvent.findUnique({ where: { id: old.id } }))
        ?.groupId,
    ).toBe(g1);
    // Involved: the requested branches and the merged group's other branch.
    const linkEvents = await prisma.productLinkEvent.findMany({
      where: { actorId: person.userId, op: 'LINK' },
    });
    expect(linkEvents.map((e) => e.targetTenantId).sort()).toEqual(
      [centro, sur, oeste].sort(),
    );
  });

  it('concurrent links of the same pair, and of overlapping pairs, end in one group', async () => {
    const { centro, norte, sur, person } = await branches();
    const auth = { Authorization: `Bearer ${person.token}` };
    const post = (members: Array<{ tenantId: string; productId: string }>) =>
      request(server())
        .post('/product-links')
        .set(auth)
        .send({ groups: [{ members }] });

    const pc = await product(centro, 'Arena');
    const pn = await product(norte, 'Arena');
    const pair = [
      { tenantId: centro, productId: pc.id },
      { tenantId: norte, productId: pn.id },
    ];
    const same = await Promise.all([
      post(pair),
      post(pair),
      post([...pair].reverse()),
    ]);
    const results = same.map((r) => resultsOf(r)[0]);
    expect(results.filter((r) => r.status === 'LINKED')).toHaveLength(1);
    const groupId = results.find((r) => r.status === 'LINKED')?.groupId;
    expect(results.filter((r) => r.status === 'SKIPPED')).toEqual([
      { status: 'SKIPPED', reason: 'ALREADY_LINKED', groupId },
      { status: 'SKIPPED', reason: 'ALREADY_LINKED', groupId },
    ]);
    expect((await memberRows([pc.id, pn.id])).map((m) => m.groupId)).toEqual([
      groupId,
      groupId,
    ]);

    const qc = await product(centro, 'Grava');
    const qn = await product(norte, 'Grava');
    const qs = await product(sur, 'Grava');
    const overlapping = await Promise.all([
      post([
        { tenantId: centro, productId: qc.id },
        { tenantId: norte, productId: qn.id },
      ]),
      post([
        { tenantId: norte, productId: qn.id },
        { tenantId: sur, productId: qs.id },
      ]),
    ]);
    expect(overlapping.map((r) => resultsOf(r)[0].status)).toEqual([
      'LINKED',
      'LINKED',
    ]);
    const rows = await memberRows([qc.id, qn.id, qs.id]);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((m) => m.groupId)).size).toBe(1);
  });

  it('pairs and unpairs variants by hand, then unlink leaves the others linked and finally dissolves', async () => {
    const { centro, norte, sur, person } = await branches();
    const auth = { Authorization: `Bearer ${person.token}` };
    const pc = await product(centro, 'Taza', true);
    const pn = await product(norte, 'Taza', true);
    const ps = await product(sur, 'Taza', true);
    const c1 = await variant(centro, pc.id, 'Roja');
    const n1 = await variant(norte, pn.id, 'Rojo');
    const s1 = await variant(sur, ps.id, 'Colorada');
    const linked = await request(server())
      .post('/product-links')
      .set(auth)
      .send({
        groups: [
          {
            members: [
              { tenantId: centro, productId: pc.id },
              { tenantId: norte, productId: pn.id },
              { tenantId: sur, productId: ps.id },
            ],
          },
        ],
      });
    const groupId = resultsOf(linked)[0].groupId;
    expect(resultsOf(linked)[0].variantMatches.unmatched).toHaveLength(3);

    const paired = await request(server())
      .put(`/products/${pc.id}/linked/variants`)
      .set(auth)
      .send({
        links: [
          { variantId: c1.id, tenantId: norte, targetVariantId: n1.id },
          { variantId: c1.id, tenantId: sur, targetVariantId: s1.id },
        ],
      });
    expect(paired.status).toBe(200);
    expect(paired.headers['cache-control']).toBe('no-store');
    expect(paired.body).toEqual({
      variants: [
        {
          variantId: c1.id,
          name: 'Roja',
          variantLinkKey: anyString,
          linkedIn: [
            { tenantId: norte, variantId: n1.id },
            { tenantId: sur, variantId: s1.id },
          ].sort((a, b) => a.tenantId.localeCompare(b.tenantId)),
        },
      ],
    });

    const bad = await request(server())
      .put(`/products/${pc.id}/linked/variants`)
      .set(auth)
      .send({
        links: [{ variantId: c1.id, tenantId: norte, targetVariantId: s1.id }],
      });
    expect(bad.status).toBe(400);
    expect(bodyOf<{ error: string }>(bad).error).toBe('INVALID_ARGUMENT');

    const unpaired = await request(server())
      .put(`/products/${pc.id}/linked/variants`)
      .set(auth)
      .send({
        links: [{ variantId: c1.id, tenantId: sur, targetVariantId: null }],
      });
    expect(
      bodyOf<{ variants: LinkedVariantView[] }>(unpaired).variants[0].linkedIn,
    ).toEqual([{ tenantId: norte, variantId: n1.id }]);

    // Norte leaves: centro + sur stay linked; its variant links go, and the
    // key that only paired centro with norte is dropped.
    const northToken = await world.member(norte, 'Norte editor', EDITOR);
    users.push(northToken.userId);
    const out = await request(server())
      .delete(`/products/${pn.id}/link`)
      .set({ Authorization: `Bearer ${northToken.token}` });
    expect(out.status).toBe(204);
    expect(
      (await memberRows([pc.id, pn.id, ps.id])).map((m) => m.productId).sort(),
    ).toEqual([pc.id, ps.id].sort());
    expect(await prisma.productVariantLink.count({ where: { groupId } })).toBe(
      0,
    );

    const last = await request(server())
      .delete(`/products/${pc.id}/link`)
      .set(auth);
    expect(last.status).toBe(204);
    expect(
      await prisma.productLinkGroup.findUnique({ where: { id: groupId } }),
    ).toBeNull();
    expect(await memberRows([pc.id, pn.id, ps.id])).toEqual([]);
    const unlinks = await prisma.productLinkEvent.findMany({
      where: {
        op: 'UNLINK',
        actorId: { in: [person.userId, northToken.userId] },
      },
    });
    expect(unlinks.map((e) => [e.status, e.targetTenantId]).sort()).toEqual(
      [
        ['UNLINKED', centro],
        ['UNLINKED', norte],
      ].sort(),
    );

    const none = await request(server())
      .delete(`/products/${pc.id}/link`)
      .set(auth);
    expect(none.status).toBe(404);
    expect(none.body).toMatchObject({ code: 'PRODUCT_NOT_LINKED' });
  });
});
