/**
 * linked-customers / T5 follow-up (S3, S5, doc 76 §5.1, §5.2) — the
 * `linkable` flag of `POST /customers/duplicate-check` on real PostgreSQL
 * with real tenants, memberships and roles: for every offered match, the
 * flag agrees with what «Es el mismo» (`POST /customer-links/decisions`
 * SAME, through the match's own matchToken) actually answers — linkable
 * false ⇔ 409 GROUP_CONFLICT, linkable true ⇔ LINKED.
 */
import { randomUUID } from 'node:crypto';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { BranchAuthority } from '../../product-links/branch-authority';
import { PrismaService } from '../../shared/prisma/prisma.service';
import {
  disconnectIntegrationPrisma,
  integrationPrisma,
} from '../../../test/integration/reset-db';
import { CustomerDecisions } from '../decisions/customer-decisions.service';
import { CustomerDecisionStore } from '../decisions/customer-decisions.store';
import { CustomerLinkStore } from '../link/customer-link.store';
import { CustomerLinker } from '../link/customer-linker';
import { DuplicateCheck, type DuplicateMatch } from './duplicate-check.service';
import { DuplicateCheckStore } from './duplicate-check.store';
import { MatchTokenSealer } from './match-token';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const describeIfDb = SKIP ? describe.skip : describe;

describeIfDb('duplicate-check `linkable` vs. SAME (PostgreSQL)', () => {
  const db = () => integrationPrisma();
  const prisma = Object.assign(
    Object.create(PrismaService.prototype) as PrismaService,
    integrationPrisma(),
  );
  const authority = new BranchAuthority(prisma, new CaslAbilityFactory(prisma));
  const tokens = new MatchTokenSealer('integration-secret-of-enough-length');
  const linkStore = new CustomerLinkStore(prisma);
  const linker = new CustomerLinker(linkStore, authority);
  const duplicates = new DuplicateCheck(
    new DuplicateCheckStore(prisma),
    authority,
    tokens,
  );
  const decisions = new CustomerDecisions(
    new CustomerDecisionStore(prisma),
    linker,
    linkStore,
    authority,
    tokens,
  );

  const tenants: string[] = [];
  const users: string[] = [];

  async function tenant(name: string) {
    const id = randomUUID();
    await db().tenant.create({ data: { id, name, slug: `cdl-${id}` } });
    tenants.push(id);
    return id;
  }

  async function user() {
    const id = randomUUID();
    await db().user.create({
      data: {
        id,
        email: `${id}@duplicate-linkable.invalid`,
        name: 'Ana Vinculable',
        hashedPassword: 'not-a-login-hash',
      },
    });
    users.push(id);
    return id;
  }

  async function member(userId: string, tenantId: string, grants: string[][]) {
    const roleId = randomUUID();
    await db().role.create({
      data: { id: roleId, tenantId, name: `Duplicate linkable ${roleId}` },
    });
    for (const [action, subject] of grants) {
      const permission = await db().permission.upsert({
        where: { subject_action: { subject, action } },
        create: { subject, action },
        update: {},
      });
      await db().rolePermission.create({
        data: { roleId, permissionId: permission.id },
      });
    }
    await db().tenantMembership.create({ data: { tenantId, userId, roleId } });
  }

  const EDIT = [
    ['create', 'Customer'],
    ['read', 'Customer'],
    ['update', 'Customer'],
  ];

  const randomPhone = () =>
    '55' + String(Math.floor(Math.random() * 1e8)).padStart(8, '1');

  async function customer(tenantId: string, phone: string) {
    return db().customer.create({
      data: {
        tenantId,
        firstName: 'Roberto',
        lastName: 'Pérez',
        phoneCountryCode: '52',
        phone,
      },
    });
  }

  /**
   * Centro (session, EDIT), Norte (EDIT), Sur (member, no permission:
   * access NONE), Oeste and Este (EDIT).
   */
  async function world() {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const sur = await tenant('Sur');
    const oeste = await tenant('Oeste');
    const este = await tenant('Este');
    await member(actor, centro, EDIT);
    await member(actor, norte, EDIT);
    await member(actor, sur, []);
    await member(actor, oeste, EDIT);
    await member(actor, este, EDIT);
    return { actor, centro, norte, sur, oeste, este, phone: randomPhone() };
  }

  async function link(
    actor: string,
    session: string,
    members: Array<{ tenantId: string; customerId: string }>,
  ) {
    const out = await linker.link(actor, session, { groups: [{ members }] });
    expect(out.results[0]).toMatchObject({ status: 'LINKED' });
  }

  /** What SAME on this match answers: LINKED or the error code. */
  async function same(
    actor: string,
    session: string,
    customerId: string,
    m: DuplicateMatch,
  ): Promise<string> {
    try {
      const r = await decisions.answer(actor, session, {
        customerId,
        other: { tenantId: m.tenantId, matchToken: m.matchToken },
        answer: 'SAME',
      });
      return r.status;
    } catch (e) {
      return (e as { response?: { code?: string } }).response?.code ?? 'ERROR';
    }
  }

  const flag = (m: DuplicateMatch) => ({
    tenantId: m.tenantId,
    linkable: m.linkable,
    linkReason: m.linkReason,
  });

  afterAll(async () => {
    if (users.length) {
      await db().customerLinkEvent.deleteMany({
        where: { actorId: { in: users } },
      });
      await db().customerLinkGroup.deleteMany({
        where: { createdById: { in: users } },
      });
    }
    if (tenants.length) {
      await db().tenant.deleteMany({ where: { id: { in: tenants } } });
    }
    if (users.length) {
      await db().user.deleteMany({ where: { id: { in: users } } });
    }
    await disconnectIntegrationPrisma();
  });

  it('candidate group already holding a Centro customer: false for a new customer and for another Centro customer; SAME → 409 GROUP_CONFLICT; a plain candidate (NONE access) → true and SAME → LINKED', async () => {
    const w = await world();
    const n = await customer(w.norte, w.phone);
    await customer(w.sur, w.phone);
    const otherCentro = await customer(w.centro, randomPhone());
    await link(w.actor, w.centro, [
      { tenantId: w.centro, customerId: otherCentro.id },
      { tenantId: w.norte, customerId: n.id },
    ]);

    // Creating: no customerId yet.
    const creating = await duplicates.check(w.actor, w.centro, {
      phoneCountryCode: '52',
      phone: w.phone,
    });
    expect(creating.matches.map(flag)).toEqual([
      expect.objectContaining({
        tenantId: w.norte,
        linkable: false,
        linkReason: 'GROUP_CONFLICT',
      }),
      { tenantId: w.sur, linkable: true, linkReason: undefined },
    ]);
    // Nothing about the conflicting Centro member is revealed.
    expect(JSON.stringify(creating)).not.toContain(otherCentro.id);
    expect(creating.matches[1]).toMatchObject({ access: 'NONE' });
    expect(creating.matches[1]).not.toHaveProperty('linkReason');

    // Saved: the same flags with customerId, and SAME agrees with each one.
    const c = await customer(w.centro, w.phone);
    const editing = await duplicates.check(w.actor, w.centro, {
      phoneCountryCode: '52',
      phone: w.phone,
      customerId: c.id,
    });
    expect(editing.matches.map(flag)).toEqual(creating.matches.map(flag));
    const answers: string[] = [];
    for (const m of editing.matches) {
      answers.push(await same(w.actor, w.centro, c.id, m));
    }
    expect(answers).toEqual(['GROUP_CONFLICT', 'LINKED']);
  });

  it('customerId already in a group, plain candidate of a branch not in it → true and SAME → LINKED (joins the group)', async () => {
    const w = await world();
    const c = await customer(w.centro, w.phone);
    const n = await customer(w.norte, w.phone);
    const o = await customer(w.oeste, w.phone);
    await link(w.actor, w.centro, [
      { tenantId: w.centro, customerId: c.id },
      { tenantId: w.norte, customerId: n.id },
    ]);
    const out = await duplicates.check(w.actor, w.centro, {
      phoneCountryCode: '52',
      phone: w.phone,
      customerId: c.id,
    });
    // n is linked with c (excluded); o is plain: the group {c, n} + o has
    // no repeated branch.
    expect(out.matches.map(flag)).toEqual([
      { tenantId: w.oeste, linkable: true, linkReason: undefined },
    ]);
    expect(await same(w.actor, w.centro, c.id, out.matches[0])).toBe('LINKED');
    const rows = await db().customerLinkMember.findMany({
      where: { customerId: { in: [c.id, n.id, o.id] } },
      select: { groupId: true },
    });
    expect(new Set(rows.map((r) => r.groupId)).size).toBe(1);
    expect(rows).toHaveLength(3);
  });

  it('customerId in a group whose branches overlap the candidate group → false and SAME → 409; a non-overlapping group → true and SAME → LINKED (merge)', async () => {
    const w = await world();
    const c = await customer(w.centro, w.phone);
    const s1 = await customer(w.sur, randomPhone());
    // Norte n shares a group with another Sur customer: c's group has Sur too.
    const n = await customer(w.norte, w.phone);
    const s2 = await customer(w.sur, randomPhone());
    // Este e shares a group with Oeste only: no branch repeats with c's.
    const e = await customer(w.este, w.phone);
    const o = await customer(w.oeste, randomPhone());
    await link(w.actor, w.centro, [
      { tenantId: w.centro, customerId: c.id },
      { tenantId: w.sur, customerId: s1.id },
    ]);
    await link(w.actor, w.norte, [
      { tenantId: w.norte, customerId: n.id },
      { tenantId: w.sur, customerId: s2.id },
    ]);
    await link(w.actor, w.este, [
      { tenantId: w.este, customerId: e.id },
      { tenantId: w.oeste, customerId: o.id },
    ]);

    const out = await duplicates.check(w.actor, w.centro, {
      phoneCountryCode: '52',
      phone: w.phone,
      customerId: c.id,
    });
    const byTenant = new Map(out.matches.map((m) => [m.tenantId, m]));
    expect(out.matches).toHaveLength(2);
    expect(flag(byTenant.get(w.norte)!)).toEqual({
      tenantId: w.norte,
      linkable: false,
      linkReason: 'GROUP_CONFLICT',
    });
    expect(flag(byTenant.get(w.este)!)).toEqual({
      tenantId: w.este,
      linkable: true,
      linkReason: undefined,
    });
    for (const id of [s1.id, s2.id, o.id]) {
      expect(JSON.stringify(out)).not.toContain(id);
    }

    expect(await same(w.actor, w.centro, c.id, byTenant.get(w.norte)!)).toBe(
      'GROUP_CONFLICT',
    );
    expect(await same(w.actor, w.centro, c.id, byTenant.get(w.este)!)).toBe(
      'LINKED',
    );
    // The merge really happened: c, s1, e and o now share one group.
    const rows = await db().customerLinkMember.findMany({
      where: { customerId: { in: [c.id, s1.id, e.id, o.id] } },
      select: { groupId: true },
    });
    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((r) => r.groupId)).size).toBe(1);
  });
});
