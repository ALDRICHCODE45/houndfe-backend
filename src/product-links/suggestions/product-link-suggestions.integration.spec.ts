/**
 * linked-products / T9 (S9, S13, doc 75 §6.1, §6.5) — PostgreSQL integration
 * of the suggestions SQL, the dismissals and migration
 * 20270109000000_product_link_dismissals. Three real branches: Centro
 * (session), Norte (member with read:Product) and Ajena (not a member: its
 * products must never appear). Every test owns fresh tenants / users /
 * products; link events are FK-restricted to tenants and users, so fixtures
 * stay in place like the other product-links integration specs.
 */
import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { normalizeTestDatabaseUrl } from '../../../test/integration/setup/test-database-url';
import { BranchAuthority } from '../branch-authority';
import { canonicalPair } from './dismissal-pair';
import { DismissalsStore } from './dismissals.store';
import { ProductLinkDismissals } from './product-link-dismissals.service';
import { ProductLinkSuggestions } from './product-link-suggestions.service';
import { SuggestionsStore } from './suggestions.store';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb('product link suggestions and dismissals (PostgreSQL)', () => {
  let db: PrismaClient;
  let suggestions: ProductLinkSuggestions;
  let dismissals: ProductLinkDismissals;

  beforeAll(() => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[link-suggestions]');
    db = new PrismaClient();
    const prisma = db as unknown as PrismaService;
    const authority = new BranchAuthority(
      prisma,
      new CaslAbilityFactory(prisma),
    );
    suggestions = new ProductLinkSuggestions(
      authority,
      new SuggestionsStore(prisma),
    );
    dismissals = new ProductLinkDismissals(
      authority,
      new DismissalsStore(prisma),
    );
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  async function tenant(name: string) {
    const id = randomUUID();
    await db.tenant.create({ data: { id, name, slug: `pls-${id}` } });
    return id;
  }

  async function user(name = 'Ana Vínculos') {
    const id = randomUUID();
    await db.user.create({
      data: {
        id,
        email: `${id}@link-suggestions.invalid`,
        name,
        hashedPassword: 'not-a-login-hash',
      },
    });
    return id;
  }

  async function member(userId: string, tenantId: string, grants: string[][]) {
    const roleId = randomUUID();
    await db.role.create({
      data: { id: roleId, tenantId, name: `Links ${roleId}` },
    });
    for (const [action, subject] of grants) {
      const permission = await db.permission.upsert({
        where: { subject_action: { subject, action } },
        create: { subject, action },
        update: {},
      });
      await db.rolePermission.create({
        data: { roleId, permissionId: permission.id },
      });
    }
    await db.tenantMembership.create({ data: { tenantId, userId, roleId } });
  }

  const product = (
    tenantId: string,
    name: string,
    over: { sku?: string; barcode?: string; archived?: boolean } = {},
  ) =>
    db.product.create({
      data: {
        tenantId,
        name,
        sku: over.sku ?? null,
        barcode: over.barcode ?? null,
        archivedAt: over.archived ? new Date() : null,
        type: 'PRODUCT',
        unit: 'UNIDAD',
      },
    });

  /** Centro (session) + Norte (read) + Ajena (not a member). */
  async function world() {
    const u = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const ajena = await tenant('Ajena');
    await member(u, centro, [['read', 'Product']]);
    await member(u, norte, [['read', 'Product']]);
    const other = await user('Otra persona');
    await member(other, ajena, [['read', 'Product']]);
    return { u, centro, norte, ajena };
  }

  const READ = { includeDismissed: false };
  const anyDate: unknown = expect.any(Date);

  it('matches by SKU, barcode and twin (EXACT), name only with includePossible (POSSIBLE)', async () => {
    const { u, centro, norte, ajena } = await world();
    const p = await product(centro, 'Croquetas Gatito Pequeño', {
      sku: 'CR-2',
      barcode: '012345678905',
    });
    await product(centro, 'Archivado', { sku: 'CR-2', archived: true });
    const bySku = await product(norte, 'Otro nombre', { sku: ' cr-2 ' });
    const byTwin = await product(norte, 'Gemelo', {
      barcode: '0012345678905',
    });
    const byName = await product(norte, 'croquetas  gatito PEQUENO');
    await product(norte, 'Archivada en Norte', { sku: 'CR-2', archived: true });
    await product(ajena, 'Ajena', { sku: 'CR-2', barcode: '012345678905' });

    const exact = await suggestions.list(u, centro, READ);
    expect(exact.nextCursor).toBeNull();
    expect(exact.items).toHaveLength(1);
    const [row] = exact.items;
    expect(row.product).toEqual({
      productId: p.id,
      productName: 'Croquetas Gatito Pequeño',
      sku: 'CR-2',
      barcode: '012345678905',
      groupId: null,
      linkedBranchCount: 0,
    });
    expect(
      row.candidates.map((c) => [c.productId, c.reasons, c.confidence]),
    ).toEqual([
      [byTwin.id, ['BARCODE_TWIN'], 'EXACT'],
      [bySku.id, ['SKU'], 'EXACT'],
    ]);
    expect(row.candidates.every((c) => c.tenantId === norte)).toBe(true);
    expect(row.candidates[0].name).toBe('Norte');
    expect(row.ambiguousBranches).toEqual([norte]);

    const possible = await suggestions.list(u, centro, {
      includePossible: true,
    });
    expect(
      possible.items[0].candidates.map((c) => [c.productId, c.confidence]),
    ).toEqual([
      [byTwin.id, 'EXACT'],
      [bySku.id, 'EXACT'],
      [byName.id, 'POSSIBLE'],
    ]);
    expect(possible.items[0].candidates[2].reasons).toEqual(['NAME']);

    // q filters the product of the session branch
    await expect(
      suggestions.list(u, centro, { q: 'zzz-no-existe' }),
    ).resolves.toEqual({ items: [], nextCursor: null });
    expect(
      (await suggestions.list(u, centro, { q: 'cr-2' })).items,
    ).toHaveLength(1);
  });

  it('onlyUnlinked, and never a candidate of the same group', async () => {
    const { u, centro, norte } = await world();
    const sur = await tenant('Sur');
    await member(u, sur, [['read', 'Product']]);
    const pc = await product(centro, 'Arena 10kg', { sku: 'AR-10' });
    const pn = await product(norte, 'Arena 10 kg', { sku: 'ar-10' });
    const ps = await product(sur, 'Arena', { sku: 'AR-10' });
    const g = await db.productLinkGroup.create({ data: {} });
    await db.productLinkMember.createMany({
      data: [
        { groupId: g.id, tenantId: centro, productId: pc.id, origin: 'COPY' },
        { groupId: g.id, tenantId: norte, productId: pn.id, origin: 'COPY' },
      ],
    });

    // linked product → not in the default (onlyUnlinked) view
    await expect(suggestions.list(u, centro, {})).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
    const all = await suggestions.list(u, centro, { onlyUnlinked: false });
    expect(all.items).toHaveLength(1);
    expect(all.items[0].product).toMatchObject({
      groupId: g.id,
      linkedBranchCount: 1,
    });
    // Norte's product is in the same group: only Sur's is proposed
    expect(all.items[0].candidates.map((c) => c.productId)).toEqual([ps.id]);
  });

  it('paginates with a stable cursor in (name, id) order', async () => {
    const { u, centro, norte } = await world();
    for (const [i, name] of ['Bravo', 'Alfa', 'Charlie'].entries()) {
      await product(centro, name, { sku: `PG-${i}` });
      await product(norte, `${name} N`, { sku: `pg-${i}` });
    }
    await product(centro, 'Aaa sin candidato', { sku: 'SOLO' });

    const first = await suggestions.list(u, centro, { limit: 2 });
    expect(first.items.map((i) => i.product.productName)).toEqual([
      'Alfa',
      'Bravo',
    ]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await suggestions.list(u, centro, {
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.items.map((i) => i.product.productName)).toEqual(['Charlie']);
    expect(second.nextCursor).toBeNull();
  });

  it('a dismissal hides the pair, includeDismissed shows it, delete restores it', async () => {
    const { u, centro, norte, ajena } = await world();
    const pc = await product(centro, 'Collar rojo', { sku: 'COL-R' });
    const pn = await product(norte, 'Collar rojo', { sku: 'col-r' });
    const pa = await product(ajena, 'Collar ajeno', { sku: 'COL-R' });

    // B–A order on purpose: stored once, canonical
    const out = await dismissals.dismiss(u, centro, [
      {
        a: { tenantId: norte, productId: pn.id },
        b: { tenantId: centro, productId: pc.id },
      },
      {
        a: { tenantId: centro, productId: pc.id },
        b: { tenantId: norte, productId: pn.id },
      },
      {
        a: { tenantId: centro, productId: pc.id },
        b: { tenantId: ajena, productId: pa.id },
      },
    ]);
    const id = (out.results[0] as { id: string }).id;
    expect(out.results).toEqual([
      { status: 'DISMISSED', id },
      { status: 'ALREADY_DISMISSED', id },
      { status: 'SKIPPED', reason: 'NOT_A_MEMBER' },
    ]);
    await expect(
      db.productLinkDismissal.findUnique({ where: { id } }),
    ).resolves.toMatchObject(
      canonicalPair(
        { tenantId: centro, productId: pc.id },
        { tenantId: norte, productId: pn.id },
      ),
    );

    await expect(suggestions.list(u, centro, {})).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
    const shown = await suggestions.list(u, centro, { includeDismissed: true });
    expect(shown.items[0].candidates[0]).toMatchObject({
      productId: pn.id,
      dismissed: {
        id,
        by: { userId: u, name: 'Ana Vínculos' },
        at: anyDate,
      },
    });

    // seen from Norte too (unordered pair)
    await expect(dismissals.list(u, norte, pn.id)).resolves.toEqual({
      items: [
        {
          id,
          other: {
            tenantId: centro,
            name: 'Centro',
            productId: pc.id,
            productName: 'Collar rojo',
          },
          by: { userId: u, name: 'Ana Vínculos' },
          at: anyDate,
        },
      ],
    });

    await dismissals.undo(u, centro, id);
    const back = await suggestions.list(u, centro, {});
    expect(back.items[0].candidates).toEqual([
      expect.objectContaining({ productId: pn.id, dismissed: null }),
    ]);

    const events = await db.productLinkEvent.findMany({
      where: { actorId: u },
      orderBy: { createdAt: 'asc' },
    });
    expect(
      events.map((e) => [e.op, e.status, e.sourceTenantId, e.targetTenantId]),
    ).toEqual([
      ['DISMISS', 'DISMISSED', centro, norte],
      ['UNDISMISS', 'UNDISMISSED', centro, norte],
    ]);
  });

  it('a person outside a branch cannot undo a dismissal involving it', async () => {
    const { u, centro, norte } = await world();
    const pc = await product(centro, 'Plato', { sku: 'PL' });
    const pn = await product(norte, 'Plato', { sku: 'PL' });
    const out = await dismissals.dismiss(u, centro, [
      {
        a: { tenantId: centro, productId: pc.id },
        b: { tenantId: norte, productId: pn.id },
      },
    ]);
    const id = (out.results[0] as { id: string }).id;
    const stranger = await user('Solo Centro');
    await member(stranger, centro, [['read', 'Product']]);

    await expect(dismissals.undo(stranger, centro, id)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(dismissals.list(stranger, centro, pc.id)).resolves.toEqual({
      items: [
        expect.objectContaining({ other: { tenantId: norte, name: 'Norte' } }),
      ],
    });
  });

  describe('migration constraints', () => {
    const code = (e: unknown) =>
      e instanceof Prisma.PrismaClientKnownRequestError ? e.code : String(e);

    it('stores one row per pair, ordered by tenant, never inside one branch', async () => {
      const t1 = await tenant('Uno');
      const t2 = await tenant('Dos');
      const [lo, hi] = [t1, t2].sort();
      const pLo = await product(lo, 'Lo');
      const pHi = await product(hi, 'Hi');
      const pLo2 = await product(lo, 'Lo 2');
      const pair = {
        tenantAId: lo,
        productAId: pLo.id,
        tenantBId: hi,
        productBId: pHi.id,
      };
      await db.productLinkDismissal.create({ data: pair });
      await expect(
        db.productLinkDismissal.create({ data: pair }).catch((e: unknown) => {
          throw new Error(code(e));
        }),
      ).rejects.toThrow('P2002');
      // reversed order and same-branch pairs violate the CHECK
      await expect(
        db.productLinkDismissal.create({
          data: {
            tenantAId: hi,
            productAId: pHi.id,
            tenantBId: lo,
            productBId: pLo2.id,
          },
        }),
      ).rejects.toThrow(/product_link_dismissals_canonical_pair_check/);
      await expect(
        db.productLinkDismissal.create({
          data: {
            tenantAId: lo,
            productAId: pLo.id,
            tenantBId: lo,
            productBId: pLo2.id,
          },
        }),
      ).rejects.toThrow(/product_link_dismissals_canonical_pair_check/);
    });

    it('refuses a product of another branch (composite FK) and cascades on product delete', async () => {
      const t1 = await tenant('Uno');
      const t2 = await tenant('Dos');
      const [lo, hi] = [t1, t2].sort();
      const pLo = await product(lo, 'Lo');
      const pHi = await product(hi, 'Hi');
      await expect(
        db.productLinkDismissal
          .create({
            data: {
              tenantAId: lo,
              productAId: pHi.id,
              tenantBId: hi,
              productBId: pLo.id,
            },
          })
          .catch((e: unknown) => {
            throw new Error(code(e));
          }),
      ).rejects.toThrow('P2003');

      const d = await db.productLinkDismissal.create({
        data: {
          tenantAId: lo,
          productAId: pLo.id,
          tenantBId: hi,
          productBId: pHi.id,
        },
      });
      await db.product.delete({ where: { id: pHi.id } });
      await expect(
        db.productLinkDismissal.findUnique({ where: { id: d.id } }),
      ).resolves.toBeNull();
    });
  });
});
