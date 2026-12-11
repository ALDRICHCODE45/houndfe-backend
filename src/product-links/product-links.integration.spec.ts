/**
 * linked-products / T1 (S4, S9) — PostgreSQL integration of migration
 * 20270108000000_linked_products, the dissolve rule and the cross-branch
 * authority queries. Every test owns fresh tenants / users / products; link
 * events are FK-restricted to tenants and users, so fixtures stay in place
 * like the transfers integration spec does.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import type { PrismaService } from '../shared/prisma/prisma.service';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import { BranchAuthority } from './branch-authority';
import { dissolveIfSingleton } from './product-link-groups.repository';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb('linked products storage (PostgreSQL)', () => {
  let db: PrismaClient;

  beforeAll(() => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[linked-products]');
    db = new PrismaClient();
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  async function tenant(name: string, isActive = true) {
    const id = randomUUID();
    await db.tenant.create({
      data: { id, name, slug: `pl-${id}`, isActive },
    });
    return id;
  }

  async function user() {
    const id = randomUUID();
    await db.user.create({
      data: {
        id,
        email: `${id}@product-links.invalid`,
        name: 'Usuario vínculos',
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

  const product = (tenantId: string) =>
    db.product.create({
      data: {
        tenantId,
        name: `Producto ${randomUUID().slice(0, 6)}`,
        type: 'PRODUCT',
        unit: 'UNIDAD',
        useStock: true,
        quantity: 0,
      },
    });

  const variant = (tenantId: string, productId: string) =>
    db.variant.create({
      data: { tenantId, productId, name: `V ${randomUUID().slice(0, 6)}` },
    });

  const group = () => db.productLinkGroup.create({ data: {} });

  const link = (groupId: string, tenantId: string, productId: string) =>
    db.productLinkMember.create({
      data: { groupId, tenantId, productId, origin: 'COPY' },
    });

  const code = (e: unknown) =>
    e instanceof Prisma.PrismaClientKnownRequestError ? e.code : String(e);

  it('allows at most one product per branch in a group', async () => {
    const centro = await tenant('Centro');
    const g = await group();
    const a = await product(centro);
    const b = await product(centro);
    await link(g.id, centro, a.id);
    await expect(
      link(g.id, centro, b.id).catch((e: unknown) => {
        throw new Error(code(e));
      }),
    ).rejects.toThrow('P2002');
  });

  it('allows a product in at most one group', async () => {
    const centro = await tenant('Centro');
    const p = await product(centro);
    const g1 = await group();
    const g2 = await group();
    await link(g1.id, centro, p.id);
    await expect(
      link(g2.id, centro, p.id).catch((e: unknown) => {
        throw new Error(code(e));
      }),
    ).rejects.toThrow('P2002');
  });

  it('refuses a member whose product lives in another branch (composite FK)', async () => {
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const p = await product(centro);
    const g = await group();
    await expect(
      link(g.id, norte, p.id).catch((e: unknown) => {
        throw new Error(code(e));
      }),
    ).rejects.toThrow('P2003');
  });

  it('deleting a product deletes its membership and its variant links', async () => {
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const g = await group();
    const pc = await product(centro);
    const pn = await product(norte);
    const vc = await variant(centro, pc.id);
    await link(g.id, centro, pc.id);
    await link(g.id, norte, pn.id);
    await db.productVariantLink.create({
      data: {
        groupId: g.id,
        variantLinkKey: randomUUID(),
        tenantId: centro,
        variantId: vc.id,
      },
    });

    await db.product.delete({ where: { id: pc.id } });

    await expect(
      db.productLinkMember.findMany({ where: { groupId: g.id } }),
    ).resolves.toEqual([expect.objectContaining({ tenantId: norte })]);
    await expect(
      db.productVariantLink.count({ where: { groupId: g.id } }),
    ).resolves.toBe(0);
  });

  it('refuses a variant link for a branch that is not a member of the group', async () => {
    const centro = await tenant('Centro');
    const p = await product(centro);
    const v = await variant(centro, p.id);
    const g = await group();
    await expect(
      db.productVariantLink
        .create({
          data: {
            groupId: g.id,
            variantLinkKey: randomUUID(),
            tenantId: centro,
            variantId: v.id,
          },
        })
        .catch((e: unknown) => {
          throw new Error(code(e));
        }),
    ).rejects.toThrow('P2003');
  });

  it('dissolves a group left with one member and keeps its audit rows', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const g = await group();
    const pc = await product(centro);
    const pn = await product(norte);
    await link(g.id, centro, pc.id);
    const mn = await link(g.id, norte, pn.id);
    const event = await db.productLinkEvent.create({
      data: {
        groupId: g.id,
        actorId: actor,
        sourceTenantId: centro,
        targetTenantId: norte,
        op: 'COPY',
        fields: ['name'],
        status: 'CREATED',
      },
    });

    await expect(
      db.$transaction((tx) => dissolveIfSingleton(tx, g.id)),
    ).resolves.toBe(false);

    await db.$transaction(async (tx) => {
      await tx.productLinkMember.delete({ where: { id: mn.id } });
      await expect(dissolveIfSingleton(tx, g.id)).resolves.toBe(true);
    });

    await expect(
      db.productLinkGroup.findUnique({ where: { id: g.id } }),
    ).resolves.toBeNull();
    await expect(
      db.productLinkMember.count({ where: { groupId: g.id } }),
    ).resolves.toBe(0);
    await expect(
      db.productLinkEvent.findUnique({ where: { id: event.id } }),
    ).resolves.toMatchObject({ groupId: null, fields: ['name'] });
  });

  it('stores one preference row per person and key', async () => {
    const u = await user();
    await db.userPreference.create({
      data: { userId: u, key: 'linked-products', value: { applyMode: 'ALL' } },
    });
    await expect(
      db.userPreference
        .create({
          data: { userId: u, key: 'linked-products', value: {} },
        })
        .catch((e: unknown) => {
          throw new Error(code(e));
        }),
    ).rejects.toThrow('P2002');
  });

  it('BranchAuthority reads memberships and abilities per branch (S9)', async () => {
    const u = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const cerrada = await tenant('Cerrada', false);
    const ajena = await tenant('Ajena');
    await member(u, centro, [['read', 'Product']]);
    await member(u, norte, [
      ['read', 'Product'],
      ['create', 'Product'],
    ]);
    await member(u, norte, [['update', 'Product']]);
    await member(u, cerrada, [['read', 'Product']]);
    const other = await user();
    await member(other, ajena, [['create', 'Product']]);

    const prisma = db as unknown as PrismaService;
    const authority = new BranchAuthority(
      prisma,
      new CaslAbilityFactory(prisma),
    );

    const branches = await authority.memberBranches(u);
    expect(branches).toEqual([
      { tenantId: centro, name: 'Centro' },
      { tenantId: norte, name: 'Norte' },
    ]);

    const inNorte = await authority.abilityIn(u, norte);
    expect(inNorte.can('create', 'Product')).toBe(true);
    expect(inNorte.can('update', 'Product')).toBe(true);
    expect((await authority.abilityIn(u, ajena)).rules).toEqual([]);
    await expect(authority.accessIn(u, ajena)).resolves.toEqual({
      kind: 'NOT_A_MEMBER',
    });
    await expect(authority.accessIn(u, cerrada)).resolves.toEqual({
      kind: 'TENANT_INACTIVE',
    });
  });
});
