/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- supertest bodies are untyped JSON */
/**
 * global-search T3 (S9) — `/me/search-recents` against REAL PostgreSQL
 * through the real JWT → tenant → CASL chain and the production validation
 * pipe: dedupe moves to the top, cap 20 (trimmed on insert), DELETE clears
 * only the caller's recents in the current sucursal, other people and other
 * sucursales are isolated, deleted records and unreadable kinds are not
 * returned, and per-kind validation answers 400.
 */
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../delivery-zones/test-support/delivery-zone-world';
import { SearchRecentsService } from './application/search-recents.service';
import { SearchRecentsRepository } from './infrastructure/search-recents.repository';
import { SearchRecentsController } from './presentation/search-recents.controller';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

const READ_ALL = [
  'Product:read',
  'Customer:read',
  'Sale:read',
  'Quotation:read',
];

describeIfDb('/me/search-recents (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  let app: INestApplication;
  const server = () => app.getHttpServer() as App;

  let tenantA: string;
  let tenantB: string;
  let full: SeededMember;
  let colleague: SeededMember;
  let noProduct: SeededMember;
  let memberB: SeededMember;

  const ids = {
    product: randomUUID(),
    variant: randomUUID(),
    doomed: randomUUID(),
    customer: randomUUID(),
  };

  beforeAll(async () => {
    app = await createZoneTestApp({
      controllers: [SearchRecentsController],
      providers: [SearchRecentsService, SearchRecentsRepository],
    });
    tenantA = await world.tenant('Recents A');
    tenantB = await world.tenant('Recents B');
    full = await world.member(tenantA, 'Gerente A', READ_ALL);
    colleague = await world.member(tenantA, 'Cajero A', READ_ALL);
    noProduct = await world.member(tenantA, 'Sin productos A', [
      'Customer:read',
    ]);
    memberB = await world.member(tenantB, 'Gerente B', READ_ALL);

    await prisma.product.create({
      data: {
        id: ids.product,
        tenantId: tenantA,
        name: 'Arena Sanitaria',
        hasVariants: true,
        variants: {
          create: { id: ids.variant, tenantId: tenantA, name: '5kg' },
        },
      },
    });
    await prisma.product.create({
      data: { id: ids.doomed, tenantId: tenantA, name: 'Producto borrado' },
    });
    await prisma.customer.create({
      data: { id: ids.customer, tenantId: tenantA, firstName: 'José' },
    });
  });

  afterAll(async () => {
    await world.cleanup();
    await app?.close();
    await disconnectWorldPrisma();
  });

  const post = (member: SeededMember, body: object) =>
    request(server())
      .post('/me/search-recents')
      .set('Authorization', `Bearer ${member.token}`)
      .send(body);
  const list = (member: SeededMember) =>
    request(server())
      .get('/me/search-recents')
      .set('Authorization', `Bearer ${member.token}`);
  const clear = (member: SeededMember) =>
    request(server())
      .delete('/me/search-recents')
      .set('Authorization', `Bearer ${member.token}`);
  const rowsOf = (tenantId: string, userId: string) =>
    prisma.searchRecent.count({ where: { tenantId, userId } });

  beforeEach(async () => {
    await prisma.searchRecent.deleteMany({
      where: { tenantId: { in: [tenantA, tenantB] } },
    });
  });

  it('POST returns the item; GET lists newest first; a repeat moves to the top (dedupe)', async () => {
    const first = await post(full, { kind: 'query', label: '  Croqueta ' });
    expect(first.status).toBe(201);
    expect(first.body).toEqual({
      kind: 'query',
      label: 'Croqueta',
      at: expect.any(String),
    });
    await post(full, {
      kind: 'product',
      refId: ids.product,
      label: 'Arena Sanitaria',
    });
    await post(full, { kind: 'page', refId: '/ventas', label: 'Ventas' });
    // Same query, other case → same row, moved to the top, label refreshed.
    await post(full, { kind: 'query', label: 'CROQUETA' });

    const res = await list(full);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual([
      { kind: 'query', label: 'CROQUETA', at: expect.any(String) },
      {
        kind: 'page',
        refId: '/ventas',
        label: 'Ventas',
        at: expect.any(String),
      },
      {
        kind: 'product',
        refId: ids.product,
        label: 'Arena Sanitaria',
        at: expect.any(String),
      },
    ]);
    expect(await rowsOf(tenantA, full.userId)).toBe(3);
  });

  it('caps at 20 per person and sucursal, trimming the oldest on insert', async () => {
    for (let i = 0; i < 22; i++) {
      expect((await post(full, { kind: 'query', label: `q${i}` })).status).toBe(
        201,
      );
    }
    const res = await list(full);
    expect(res.body).toHaveLength(20);
    expect(res.body[0].label).toBe('q21');
    expect(res.body[19].label).toBe('q2');
    expect(await rowsOf(tenantA, full.userId)).toBe(20);
  });

  it('DELETE clears only the caller in the current sucursal; others are isolated', async () => {
    await post(full, { kind: 'query', label: 'mine' });
    await post(colleague, { kind: 'query', label: 'colleague' });
    await post(memberB, { kind: 'query', label: 'other sucursal' });
    // The same person's recents in another sucursal.
    await prisma.searchRecent.create({
      data: {
        tenantId: tenantB,
        userId: full.userId,
        kind: 'query',
        label: 'mine in B',
        dedupeKey: 'mine in b',
      },
    });

    expect((await list(full)).body.map((r: any) => r.label)).toEqual(['mine']);
    expect((await list(colleague)).body.map((r: any) => r.label)).toEqual([
      'colleague',
    ]);
    expect((await list(memberB)).body.map((r: any) => r.label)).toEqual([
      'other sucursal',
    ]);

    expect((await clear(full)).status).toBe(204);
    expect((await list(full)).body).toEqual([]);
    expect(await rowsOf(tenantA, full.userId)).toBe(0);
    expect(await rowsOf(tenantB, full.userId)).toBe(1);
    expect(await rowsOf(tenantA, colleague.userId)).toBe(1);
    expect(await rowsOf(tenantB, memberB.userId)).toBe(1);
  });

  it('records whose ref no longer exists (or belongs to another sucursal) are not returned', async () => {
    await post(full, { kind: 'product', refId: ids.doomed, label: 'Borrado' });
    await post(full, {
      kind: 'product',
      refId: ids.variant,
      label: 'Arena Sanitaria — 5kg',
    });
    await post(full, { kind: 'customer', refId: ids.customer, label: 'José' });
    await post(memberB, {
      kind: 'customer',
      refId: ids.customer,
      label: 'José',
    });
    await prisma.product.delete({ where: { id: ids.doomed } });

    expect((await list(full)).body.map((r: any) => r.refId)).toEqual([
      ids.customer,
      ids.variant,
    ]);
    // Tenant B's recent points at tenant A's customer: not visible there.
    expect((await list(memberB)).body).toEqual([]);
  });

  it('kinds the caller cannot read are not returned', async () => {
    await post(noProduct, {
      kind: 'product',
      refId: ids.product,
      label: 'Arena',
    });
    await post(noProduct, {
      kind: 'customer',
      refId: ids.customer,
      label: 'José',
    });
    await post(noProduct, { kind: 'query', label: 'arena' });
    expect(
      (await list(noProduct)).body.map((r: any) => [r.kind, r.refId ?? null]),
    ).toEqual([
      ['query', null],
      ['customer', ids.customer],
    ]);
  });

  it('validates the body (400) and requires a token (401)', async () => {
    const bad = [
      { kind: 'nope', label: 'x' },
      { kind: 'product', label: 'x' },
      { kind: 'sale', refId: 'not-a-uuid', label: 'x' },
      { kind: 'query', refId: ids.product, label: 'x' },
      { kind: 'query', label: '   ' },
      { kind: 'query', label: 'a'.repeat(121) },
      { kind: 'page', refId: `/${'x'.repeat(200)}`, label: 'x' },
      { kind: 'query', label: 'x', extra: true },
      { kind: 'query' },
    ];
    for (const body of bad) {
      expect([body, (await post(full, body)).status]).toEqual([body, 400]);
    }
    expect(await rowsOf(tenantA, full.userId)).toBe(0);
    expect((await request(server()).get('/me/search-recents')).status).toBe(
      401,
    );
  });
});
