/**
 * linked-customers / T1 (S1, S4, S5, S8) — PostgreSQL integration of
 * migration 20270111000000_linked_customers: one customer per branch per
 * group, one group per customer, cascade on customer delete, the canonical
 * pair order CHECK and pair uniqueness of decisions, the audit surviving a
 * dissolve, and BranchAuthority with customer grants. Every test owns fresh
 * tenants / users / customers; link events are FK-restricted to tenants and
 * users, so fixtures stay in place like the product-links spec does.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import { BranchAuthority } from '../product-links/branch-authority';
import type { PrismaService } from '../shared/prisma/prisma.service';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import { CustomerLinkBranches } from './customer-link-branches';
import {
  canonicalCustomerPair,
  dissolveIfSingleton,
} from './customer-link-groups.repository';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb('linked customers storage (PostgreSQL)', () => {
  let db: PrismaClient;

  beforeAll(() => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[linked-customers]');
    db = new PrismaClient();
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  async function tenant(name: string, isActive = true) {
    const id = randomUUID();
    await db.tenant.create({
      data: { id, name, slug: `cl-${id}`, isActive },
    });
    return id;
  }

  async function user() {
    const id = randomUUID();
    await db.user.create({
      data: {
        id,
        email: `${id}@customer-links.invalid`,
        name: 'Usuario vínculos clientes',
        hashedPassword: 'not-a-login-hash',
      },
    });
    return id;
  }

  async function member(userId: string, tenantId: string, grants: string[][]) {
    const roleId = randomUUID();
    await db.role.create({
      data: { id: roleId, tenantId, name: `Customer links ${roleId}` },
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

  const customer = (tenantId: string) =>
    db.customer.create({
      data: { tenantId, firstName: `Cliente ${randomUUID().slice(0, 6)}` },
    });

  const group = () => db.customerLinkGroup.create({ data: {} });

  const link = (groupId: string, tenantId: string, customerId: string) =>
    db.customerLinkMember.create({
      data: { groupId, tenantId, customerId, origin: 'COPY' },
    });

  const code = (e: unknown) =>
    e instanceof Prisma.PrismaClientKnownRequestError
      ? e.code
      : e instanceof Error
        ? e.message
        : String(e);
  const failure = <T>(p: Promise<T>) =>
    p.catch((e: unknown) => {
      throw new Error(code(e));
    });

  it('allows at most one customer per branch in a group', async () => {
    const centro = await tenant('Centro');
    const g = await group();
    const a = await customer(centro);
    const b = await customer(centro);
    await link(g.id, centro, a.id);
    await expect(failure(link(g.id, centro, b.id))).rejects.toThrow('P2002');
  });

  it('allows a customer in at most one group', async () => {
    const centro = await tenant('Centro');
    const c = await customer(centro);
    const g1 = await group();
    const g2 = await group();
    await link(g1.id, centro, c.id);
    await expect(failure(link(g2.id, centro, c.id))).rejects.toThrow('P2002');
  });

  it('refuses a member whose customer lives in another branch (composite FK)', async () => {
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const c = await customer(centro);
    const g = await group();
    await expect(failure(link(g.id, norte, c.id))).rejects.toThrow('P2003');
  });

  it('stores each origin', async () => {
    const centro = await tenant('Centro');
    const origins = ['COPY', 'LINK', 'DUPLICATE_CHECK'] as const;
    for (const origin of origins) {
      const c = await customer(centro);
      const g = await group();
      await expect(
        db.customerLinkMember.create({
          data: { groupId: g.id, tenantId: centro, customerId: c.id, origin },
        }),
      ).resolves.toMatchObject({ origin });
    }
  });

  it('deleting a customer deletes its membership and its pair decisions', async () => {
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const g = await group();
    const cc = await customer(centro);
    const cn = await customer(norte);
    const other = await customer(norte);
    await link(g.id, centro, cc.id);
    await link(g.id, norte, cn.id);
    const decision = await db.customerPairDecision.create({
      data: {
        ...canonicalCustomerPair(
          { tenantId: centro, customerId: cc.id },
          { tenantId: norte, customerId: other.id },
        ),
        status: 'DISTINCT',
        matchedBy: ['PHONE'],
      },
    });

    await db.customer.delete({ where: { id: cc.id } });

    await expect(
      db.customerLinkMember.findMany({ where: { groupId: g.id } }),
    ).resolves.toEqual([expect.objectContaining({ tenantId: norte })]);
    await expect(
      db.customerPairDecision.findUnique({ where: { id: decision.id } }),
    ).resolves.toBeNull();
  });

  describe('pair decisions', () => {
    async function pair() {
      const [t1, t2] = [await tenant('Centro'), await tenant('Norte')].sort(
        (x, y) => (x < y ? -1 : 1),
      );
      return {
        a: { tenantId: t1, customerId: (await customer(t1)).id },
        b: { tenantId: t2, customerId: (await customer(t2)).id },
      };
    }

    it('stores a canonical pair once, whichever side asked first', async () => {
      const { a, b } = await pair();
      const by = await user();
      await db.customerPairDecision.create({
        data: {
          ...canonicalCustomerPair(b, a),
          status: 'PENDING',
          matchedBy: ['PHONE', 'EMAIL'],
          createdById: by,
        },
      });
      await expect(
        failure(
          db.customerPairDecision.create({
            data: {
              ...canonicalCustomerPair(a, b),
              status: 'DISTINCT',
              matchedBy: ['EMAIL'],
            },
          }),
        ),
      ).rejects.toThrow('P2002');
    });

    it('refuses the reversed order and a pair inside one branch (CHECK)', async () => {
      const { a, b } = await pair();
      await expect(
        failure(
          db.customerPairDecision.create({
            data: {
              tenantAId: b.tenantId,
              customerAId: b.customerId,
              tenantBId: a.tenantId,
              customerBId: a.customerId,
              status: 'PENDING',
              matchedBy: ['PHONE'],
            },
          }),
        ),
      ).rejects.toThrow('customer_pair_decisions_canonical_pair_check');
      const same = await customer(a.tenantId);
      await expect(
        failure(
          db.customerPairDecision.create({
            data: {
              tenantAId: a.tenantId,
              customerAId: a.customerId,
              tenantBId: a.tenantId,
              customerBId: same.id,
              status: 'PENDING',
              matchedBy: ['PHONE'],
            },
          }),
        ),
      ).rejects.toThrow('customer_pair_decisions_canonical_pair_check');
    });

    it.each([[[]], [['NAME']], [['PHONE', 'RFC']]])(
      'refuses matchedBy %p (CHECK)',
      async (matchedBy) => {
        const { a, b } = await pair();
        await expect(
          failure(
            db.customerPairDecision.create({
              data: {
                ...canonicalCustomerPair(a, b),
                status: 'PENDING',
                matchedBy,
              },
            }),
          ),
        ).rejects.toThrow('customer_pair_decisions_matched_by_check');
      },
    );

    it('refuses a side whose customer lives in another branch (composite FK)', async () => {
      const { a, b } = await pair();
      await expect(
        failure(
          db.customerPairDecision.create({
            data: {
              tenantAId: a.tenantId,
              customerAId: b.customerId,
              tenantBId: b.tenantId,
              customerBId: b.customerId,
              status: 'PENDING',
              matchedBy: ['PHONE'],
            },
          }),
        ),
      ).rejects.toThrow('P2003');
    });

    it('keeps the decision when its people are deleted (attribution SET NULL)', async () => {
      const { a, b } = await pair();
      const by = await user();
      const resolver = await user();
      const d = await db.customerPairDecision.create({
        data: {
          ...canonicalCustomerPair(a, b),
          status: 'DISTINCT',
          matchedBy: ['EMAIL'],
          createdById: by,
          resolvedById: resolver,
          resolvedAt: new Date(),
        },
      });
      await db.user.delete({ where: { id: by } });
      await db.user.delete({ where: { id: resolver } });
      await expect(
        db.customerPairDecision.findUnique({ where: { id: d.id } }),
      ).resolves.toMatchObject({
        createdById: null,
        resolvedById: null,
        status: 'DISTINCT',
      });
    });
  });

  it('dissolves a group left with one member and keeps its audit rows', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const g = await group();
    const cc = await customer(centro);
    const cn = await customer(norte);
    await link(g.id, centro, cc.id);
    const mn = await link(g.id, norte, cn.id);
    const event = await db.customerLinkEvent.create({
      data: {
        groupId: g.id,
        actorId: actor,
        sourceTenantId: centro,
        sourceCustomerId: cc.id,
        targetTenantId: norte,
        targetCustomerId: cn.id,
        op: 'COPY',
        fields: ['firstName'],
        excludedKeys: ['email'],
        warnings: ['POSSIBLE_DUPLICATE_THERE'],
        status: 'CREATED',
      },
    });

    await expect(
      db.$transaction((tx) => dissolveIfSingleton(tx, g.id)),
    ).resolves.toBe(false);

    await db.$transaction(async (tx) => {
      await tx.customerLinkMember.delete({ where: { id: mn.id } });
      await expect(dissolveIfSingleton(tx, g.id)).resolves.toBe(true);
    });

    await expect(
      db.customerLinkGroup.findUnique({ where: { id: g.id } }),
    ).resolves.toBeNull();
    await expect(
      db.customerLinkMember.count({ where: { groupId: g.id } }),
    ).resolves.toBe(0);

    // The audit names customers by plain id: deleting them keeps the row.
    await db.customer.delete({ where: { id: cn.id } });
    await expect(
      db.customerLinkEvent.findUnique({ where: { id: event.id } }),
    ).resolves.toMatchObject({
      groupId: null,
      fields: ['firstName'],
      excludedKeys: ['email'],
      warnings: ['POSSIBLE_DUPLICATE_THERE'],
      targetCustomerId: cn.id,
      code: null,
    });
  });

  it('stores the customer preference next to the product one', async () => {
    const u = await user();
    await db.userPreference.create({
      data: { userId: u, key: 'linked-products', value: { applyMode: 'ALL' } },
    });
    await db.userPreference.create({
      data: {
        userId: u,
        key: 'linked-customers',
        value: { applyMode: 'NEVER' },
      },
    });
    await expect(
      db.userPreference.count({ where: { userId: u } }),
    ).resolves.toBe(2);
  });

  it('lists branches with customer flags from real memberships (S5)', async () => {
    const u = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const sur = await tenant('Sur');
    const cerrada = await tenant('Cerrada', false);
    const ajena = await tenant('Ajena');
    await member(u, centro, [['read', 'Customer']]);
    await member(u, norte, [
      ['read', 'Customer'],
      ['create', 'Customer'],
    ]);
    await member(u, norte, [['update', 'Customer']]);
    await member(u, sur, [['read', 'Product']]);
    await member(u, cerrada, [['read', 'Customer']]);
    const other = await user();
    await member(other, ajena, [['create', 'Customer']]);

    const prisma = db as unknown as PrismaService;
    const list = new CustomerLinkBranches(
      new BranchAuthority(prisma, new CaslAbilityFactory(prisma)),
    );

    await expect(list.list(u, centro)).resolves.toEqual({
      items: [
        {
          tenantId: norte,
          name: 'Norte',
          canRead: true,
          canCreate: true,
          canEdit: true,
        },
        {
          tenantId: sur,
          name: 'Sur',
          canRead: false,
          canCreate: false,
          canEdit: false,
        },
      ],
    });
  });
});
