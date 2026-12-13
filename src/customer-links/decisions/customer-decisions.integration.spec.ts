/**
 * linked-customers / T5 (S3, S4, S5, S7, doc 76 §5.1, §5.2, §5.4, §5.5) —
 * duplicate check, pair decisions, inbox and `POST /customer-links` on real
 * PostgreSQL with real tenants, memberships and roles. Nothing is mocked:
 * BranchAuthority reads real memberships, the stores run their real SQL
 * (advisory locks, FOR UPDATE, the duplicate LATERAL query).
 */
import { randomUUID } from 'node:crypto';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { BranchAuthority } from '../../product-links/branch-authority';
import { PrismaService } from '../../shared/prisma/prisma.service';
import {
  disconnectIntegrationPrisma,
  integrationPrisma,
} from '../../../test/integration/reset-db';
import { DuplicateCheck } from '../duplicates/duplicate-check.service';
import { DuplicateCheckStore } from '../duplicates/duplicate-check.store';
import { MatchTokenSealer } from '../duplicates/match-token';
import { canonicalCustomerPair } from '../customer-link-groups.repository';
import { CustomerLinkStore } from '../link/customer-link.store';
import { CustomerLinker } from '../link/customer-linker';
import { CustomerDecisions } from './customer-decisions.service';
import { CustomerDecisionStore } from './customer-decisions.store';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const describeIfDb = SKIP ? describe.skip : describe;

describeIfDb('Customer duplicates, decisions and links (PostgreSQL)', () => {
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
    await db().tenant.create({ data: { id, name, slug: `cld-${id}` } });
    tenants.push(id);
    return id;
  }

  async function user() {
    const id = randomUUID();
    await db().user.create({
      data: {
        id,
        email: `${id}@customer-decisions.invalid`,
        name: 'Ana Decisiones',
        hashedPassword: 'not-a-login-hash',
      },
    });
    users.push(id);
    return id;
  }

  async function member(userId: string, tenantId: string, grants: string[][]) {
    const roleId = randomUUID();
    await db().role.create({
      data: { id: roleId, tenantId, name: `Customer decisions ${roleId}` },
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

  const FULL = [
    ['create', 'Customer'],
    ['read', 'Customer'],
    ['update', 'Customer'],
  ];

  async function customer(
    tenantId: string,
    data: {
      firstName?: string;
      phoneCountryCode?: string | null;
      phone?: string | null;
      email?: string | null;
      archived?: boolean;
    },
  ) {
    return db().customer.create({
      data: {
        tenantId,
        firstName: data.firstName ?? 'Roberto',
        lastName: 'Pérez',
        phoneCountryCode: data.phoneCountryCode ?? null,
        phone: data.phone ?? null,
        email: data.email ?? null,
        archivedAt: data.archived ? new Date() : null,
      },
    });
  }

  /** Centro (FULL), Norte (read + update), Sur (member, no permission). */
  async function world() {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const sur = await tenant('Sur');
    const foreign = await tenant('Foránea');
    await member(actor, centro, FULL);
    await member(actor, norte, [
      ['read', 'Customer'],
      ['update', 'Customer'],
    ]);
    await member(actor, sur, []);
    const phone =
      '55' + String(Math.floor(Math.random() * 1e8)).padStart(8, '1');
    const tag = randomUUID().slice(0, 8);
    const email = `roberto-${tag}@mail.mx`;
    const c = await customer(centro, {
      phoneCountryCode: '52',
      phone,
      email: email.toUpperCase(),
    });
    // 52 vs 521: the WhatsApp mobile form of the same number.
    const n = await customer(norte, {
      firstName: 'Beto',
      phoneCountryCode: '521',
      phone,
    });
    // E-mail with other case and spaces; no phone.
    const s = await customer(sur, {
      firstName: 'Rob',
      email: `  ${email.replace('roberto', 'Roberto')} `,
    });
    await customer(norte, { phoneCountryCode: '52', phone, archived: true });
    await customer(norte, { phoneCountryCode: '52', phone: '5599999999' });
    await customer(foreign, { phoneCountryCode: '52', phone });
    return { actor, centro, norte, sur, phone, email, c, n, s };
  }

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

  it('duplicate-check: 52 vs 521 and e-mail case; only other member branches; archived excluded; NONE = name + branch; stable matchToken', async () => {
    const w = await world();
    const input = {
      phoneCountryCode: '52',
      phone: w.phone,
      email: w.email,
    };
    const first = await duplicates.check(w.actor, w.centro, input);
    expect(first.matches).toEqual([
      {
        tenantId: w.norte,
        branchName: 'Norte',
        customerId: w.n.id,
        customerName: 'Beto Pérez',
        matchedBy: ['PHONE'],
        access: 'EDIT',
        linked: false,
        decision: null,
        matchToken: expect.any(String) as unknown,
        linkable: true,
      },
      {
        tenantId: w.sur,
        branchName: 'Sur',
        customerId: null,
        customerName: 'Rob Pérez',
        matchedBy: ['EMAIL'],
        access: 'NONE',
        linked: false,
        decision: null,
        matchToken: expect.any(String) as unknown,
        linkable: true,
      },
    ]);
    expect(JSON.stringify(first.matches[1])).not.toContain(w.s.id);
    const again = await duplicates.check(w.actor, w.centro, input);
    expect(again.matches.map((m) => m.matchToken)).toEqual(
      first.matches.map((m) => m.matchToken),
    );
    // Typed as 521 from Norte's side finds Centro's 52 customer.
    const fromNorte = await duplicates.check(w.actor, w.norte, {
      phoneCountryCode: '521',
      phone: w.phone,
    });
    expect(fromNorte.matches.map((m) => m.customerId)).toEqual([w.c.id]);
  });

  it('DISTINCT via matchToken (no access there) is never offered again; LATER does not downgrade it; LATER → PENDING shows in the check and the inbox', async () => {
    const w = await world();
    const input = {
      phoneCountryCode: '52',
      phone: w.phone,
      email: w.email,
      customerId: w.c.id,
    };
    const check = await duplicates.check(w.actor, w.centro, input);
    const surToken = check.matches.find(
      (m) => m.tenantId === w.sur,
    )!.matchToken;

    const distinct = await decisions.answer(w.actor, w.centro, {
      customerId: w.c.id,
      other: { tenantId: w.sur, matchToken: surToken },
      answer: 'DISTINCT',
    });
    expect(distinct).toEqual({
      status: 'DISTINCT',
      decisionId: expect.any(String) as unknown,
    });
    const row = await db().customerPairDecision.findUniqueOrThrow({
      where: { id: (distinct as { decisionId: string }).decisionId },
    });
    expect(row).toMatchObject({ status: 'DISTINCT', matchedBy: ['EMAIL'] });
    expect([row.tenantAId, row.tenantBId]).toEqual(
      [w.centro, w.sur].sort((a, b) => (a < b ? -1 : 1)),
    );

    expect(
      await decisions.answer(w.actor, w.centro, {
        customerId: w.c.id,
        other: { tenantId: w.sur, matchToken: surToken },
        answer: 'LATER',
      }),
    ).toEqual(distinct);

    const later = await decisions.answer(w.actor, w.centro, {
      customerId: w.c.id,
      other: { tenantId: w.norte, customerId: w.n.id },
      answer: 'LATER',
    });
    expect(later).toMatchObject({ status: 'PENDING' });

    const after = await duplicates.check(w.actor, w.centro, input);
    expect(after.matches.map((m) => [m.tenantId, m.decision])).toEqual([
      [w.norte, 'PENDING'],
    ]);

    const pending = await decisions.list(w.actor, w.centro, {
      status: 'PENDING',
    });
    expect(pending).toEqual({
      items: [
        expect.objectContaining({
          id: (later as { decisionId: string }).decisionId,
          status: 'PENDING',
          matchedBy: ['PHONE'],
          customer: { customerId: w.c.id, customerName: 'Roberto Pérez' },
          other: {
            tenantId: w.norte,
            name: 'Norte',
            customerId: w.n.id,
            customerName: 'Beto Pérez',
          },
          by: { userId: w.actor, name: 'Ana Decisiones' },
        }),
      ],
      nextCursor: null,
    });
    const distinctInbox = await decisions.list(w.actor, w.sur, {
      status: 'DISTINCT',
    });
    // Seen from Sur: the Centro side is readable (read:Customer there).
    expect(distinctInbox.items[0].other).toEqual({
      tenantId: w.centro,
      name: 'Centro',
      customerId: w.c.id,
      customerName: 'Roberto Pérez',
    });
    const fromCentro = await decisions.list(w.actor, w.centro, {
      status: 'DISTINCT',
    });
    expect(fromCentro.items[0].other).toEqual({
      tenantId: w.sur,
      name: 'Sur',
      customerId: null,
      customerName: 'Rob Pérez',
    });

    // Undo the DISTINCT: the pair can be asked again.
    await decisions.remove(w.actor, w.centro, fromCentro.items[0].id);
    const reask = await duplicates.check(w.actor, w.centro, input);
    expect(reask.matches.map((m) => m.tenantId)).toEqual([w.norte, w.sur]);
    const events = await db().customerLinkEvent.findMany({
      where: { actorId: w.actor, op: 'DECISION' },
      orderBy: { createdAt: 'asc' },
      select: { status: true, targetTenantId: true, targetCustomerId: true },
    });
    expect(events).toEqual([
      { status: 'DISTINCT', targetTenantId: w.sur, targetCustomerId: w.s.id },
      { status: 'PENDING', targetTenantId: w.norte, targetCustomerId: w.n.id },
      { status: 'UNDONE', targetTenantId: w.sur, targetCustomerId: w.s.id },
    ]);
  });

  it('SAME links (PENDING removed, RESOLVED_SAME), linked ones are no longer offered; inbox resolve SAME joins the group; customers are not written', async () => {
    const w = await world();
    const before = await db().customer.findMany({
      where: { id: { in: [w.c.id, w.n.id, w.s.id] } },
      orderBy: { id: 'asc' },
    });
    await decisions.answer(w.actor, w.centro, {
      customerId: w.c.id,
      other: { tenantId: w.norte, customerId: w.n.id },
      answer: 'LATER',
    });
    const same = await decisions.answer(w.actor, w.centro, {
      customerId: w.c.id,
      other: { tenantId: w.norte, customerId: w.n.id },
      answer: 'SAME',
    });
    expect(same).toEqual({
      status: 'LINKED',
      groupId: expect.any(String) as unknown,
    });
    const groupId = (same as { groupId: string }).groupId;
    expect(
      await db().customerPairDecision.count({
        where: { OR: [{ customerAId: w.c.id }, { customerBId: w.c.id }] },
      }),
    ).toBe(0);
    const members = await db().customerLinkMember.findMany({
      where: { groupId },
      select: { tenantId: true, origin: true },
    });
    expect(members).toHaveLength(2);
    expect(members.every((m) => m.origin === 'DUPLICATE_CHECK')).toBe(true);

    const check = await duplicates.check(w.actor, w.centro, {
      phoneCountryCode: '52',
      phone: w.phone,
      email: w.email,
      customerId: w.c.id,
    });
    expect(check.matches.map((m) => m.tenantId)).toEqual([w.sur]);

    // Sur: DISTINCT from the inbox, then resolved SAME.
    await decisions.answer(w.actor, w.centro, {
      customerId: w.c.id,
      other: { tenantId: w.sur, matchToken: check.matches[0].matchToken },
      answer: 'DISTINCT',
    });
    const inbox = await decisions.list(w.actor, w.centro, {
      status: 'DISTINCT',
    });
    expect(
      await decisions.resolve(w.actor, w.centro, inbox.items[0].id, 'SAME'),
    ).toEqual({ status: 'LINKED', groupId });
    expect(await db().customerLinkMember.count({ where: { groupId } })).toBe(3);
    expect(
      await db().customerPairDecision.count({
        where: { id: inbox.items[0].id },
      }),
    ).toBe(0);

    const events = await db().customerLinkEvent.findMany({
      where: { actorId: w.actor },
      orderBy: { createdAt: 'asc' },
      select: { op: true, status: true, targetTenantId: true },
    });
    expect(events.filter((e) => e.status === 'RESOLVED_SAME')).toHaveLength(2);
    expect(events.filter((e) => e.op === 'LINK')).toHaveLength(4);

    const after = await db().customer.findMany({
      where: { id: { in: [w.c.id, w.n.id, w.s.id] } },
      orderBy: { id: 'asc' },
    });
    expect(after).toEqual(before);
  });

  it('SAME joining a group removes the PENDING decisions among ALL members of the resulting group (not only the answered pair); DISTINCT ones stay', async () => {
    const w = await world();
    const n = { tenantId: w.norte, customerId: w.n.id };
    const s = { tenantId: w.sur, customerId: w.s.id };
    // PENDING (c1, s1): «Decidir después» on the e-mail match.
    const later = await decisions.answer(w.actor, w.centro, {
      customerId: w.c.id,
      other: { tenantId: w.sur, customerId: w.s.id },
      answer: 'LATER',
    });
    expect(later).toMatchObject({ status: 'PENDING' });
    const pendingId = (later as { decisionId: string }).decisionId;
    // A DISTINCT kept as a record between two future members (n1, s1).
    const distinct = await db().customerPairDecision.create({
      data: {
        ...canonicalCustomerPair(n, s),
        status: 'DISTINCT',
        matchedBy: ['PHONE'],
        createdById: w.actor,
      },
    });
    // n1 and s1 linked from a Norte session; c1 is not involved.
    const grouped = await linker.link(w.actor, w.norte, {
      groups: [{ members: [n, s] }],
    });
    expect(grouped.results[0]).toMatchObject({ status: 'LINKED' });
    const groupId = (grouped.results[0] as { groupId: string }).groupId;
    expect(
      await db().customerPairDecision.count({ where: { id: pendingId } }),
    ).toBe(1);

    // SAME (c1, n1): c1 joins the group of n1 and s1.
    expect(
      await decisions.answer(w.actor, w.centro, {
        customerId: w.c.id,
        other: n,
        answer: 'SAME',
      }),
    ).toEqual({ status: 'LINKED', groupId });
    expect(await db().customerLinkMember.count({ where: { groupId } })).toBe(3);
    expect(
      await db().customerPairDecision.count({ where: { id: pendingId } }),
    ).toBe(0);
    expect(
      await db().customerPairDecision.findUnique({
        where: { id: distinct.id },
        select: { status: true },
      }),
    ).toEqual({ status: 'DISTINCT' });
    // Now linked: a late DISTINCT / LATER on (c1, s1) is refused.
    await expect(
      decisions.answer(w.actor, w.centro, {
        customerId: w.c.id,
        other: s,
        answer: 'DISTINCT',
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'ALREADY_LINKED' }) as unknown,
    });
  });

  it('POST /customer-links merging two groups removes the PENDING decisions between members of either group', async () => {
    const w = await world();
    const n = { tenantId: w.norte, customerId: w.n.id };
    const s = { tenantId: w.sur, customerId: w.s.id };
    const c = { tenantId: w.centro, customerId: w.c.id };
    const oeste = await tenant('Oeste');
    const este = await tenant('Este');
    await member(w.actor, oeste, []);
    await member(w.actor, este, []);
    const o = { tenantId: oeste, customerId: (await customer(oeste, {})).id };
    const e = { tenantId: este, customerId: (await customer(este, {})).id };
    // Group A = (c1, o1), group B = (n1, e1).
    const a = await linker.link(w.actor, w.centro, {
      groups: [{ members: [c, o] }],
    });
    const b = await linker.link(w.actor, w.norte, {
      groups: [{ members: [n, e] }],
    });
    expect([a.results[0].status, b.results[0].status]).toEqual([
      'LINKED',
      'LINKED',
    ]);
    // PENDING between members of either side (o1, e1) and one with a
    // customer staying outside (s1); a DISTINCT (o1, n1).
    const inside = await db().customerPairDecision.create({
      data: {
        ...canonicalCustomerPair(e, o),
        status: 'PENDING',
        matchedBy: ['PHONE'],
      },
    });
    const outside = await db().customerPairDecision.create({
      data: {
        ...canonicalCustomerPair(o, s),
        status: 'PENDING',
        matchedBy: ['EMAIL'],
      },
    });
    const kept = await db().customerPairDecision.create({
      data: {
        ...canonicalCustomerPair(n, o),
        status: 'DISTINCT',
        matchedBy: ['PHONE'],
      },
    });
    // Merge through (c1, n1).
    const merged = await linker.link(w.actor, w.centro, {
      groups: [{ members: [c, n] }],
    });
    expect(merged.results[0]).toMatchObject({ status: 'LINKED', merged: true });
    const left = await db().customerPairDecision.findMany({
      where: { id: { in: [inside.id, outside.id, kept.id] } },
      select: { id: true },
    });
    expect(left.map((r) => r.id).sort()).toEqual([outside.id, kept.id].sort());
  });

  it('SAME that would leave two customers of one branch → 409 GROUP_CONFLICT; expired token → 410', async () => {
    const w = await world();
    const other = await customer(w.centro, { firstName: 'Otro' });
    const linked = await linker.link(w.actor, w.centro, {
      groups: [
        {
          members: [
            { tenantId: w.centro, customerId: other.id },
            { tenantId: w.norte, customerId: w.n.id },
          ],
        },
      ],
    });
    expect(linked.results[0]).toMatchObject({ status: 'LINKED' });
    await expect(
      decisions.answer(w.actor, w.centro, {
        customerId: w.c.id,
        other: { tenantId: w.norte, customerId: w.n.id },
        answer: 'SAME',
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'GROUP_CONFLICT' }) as unknown,
    });
    await expect(
      decisions.answer(w.actor, w.centro, {
        customerId: w.c.id,
        other: {
          tenantId: w.sur,
          matchToken:
            'm1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        },
        answer: 'SAME',
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'MATCH_TOKEN_EXPIRED',
      }) as unknown,
    });
  });

  it('concurrent SAME on the same pair (both directions) ends in ONE group', async () => {
    const w = await world();
    const answers = await Promise.all([
      decisions.answer(w.actor, w.centro, {
        customerId: w.c.id,
        other: { tenantId: w.norte, customerId: w.n.id },
        answer: 'SAME',
      }),
      decisions.answer(w.actor, w.norte, {
        customerId: w.n.id,
        other: { tenantId: w.centro, customerId: w.c.id },
        answer: 'SAME',
      }),
      decisions.answer(w.actor, w.centro, {
        customerId: w.c.id,
        other: { tenantId: w.norte, customerId: w.n.id },
        answer: 'SAME',
      }),
    ]);
    const groupIds = new Set(
      answers.map((a) => (a as { groupId: string }).groupId),
    );
    expect(groupIds.size).toBe(1);
    const rows = await db().customerLinkMember.findMany({
      where: { customerId: { in: [w.c.id, w.n.id] } },
      select: { groupId: true },
    });
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.groupId))).toEqual(groupIds);
    expect(
      await db().customerLinkGroup.count({
        where: { createdById: w.actor },
      }),
    ).toBe(1);
  });

  it('POST /customer-links: dryRun equals the real run; merge; GROUP_CONFLICT; ALREADY_LINKED; NOT_A_MEMBER; only link rows written', async () => {
    const w = await world();
    const c2 = await customer(w.centro, { firstName: 'C2' });
    const n2 = await customer(w.norte, { firstName: 'N2' });
    const s2 = await customer(w.sur, { firstName: 'S2' });
    const c3 = await customer(w.centro, { firstName: 'C3' });
    const outsider = await tenant('Ajena');
    const o1 = await customer(outsider, { firstName: 'O1' });

    // g1 = {centro c2, sur s2}; g2 = {norte n2}.
    const seed = await linker.link(w.actor, w.centro, {
      groups: [
        {
          members: [
            { tenantId: w.centro, customerId: c2.id },
            { tenantId: w.sur, customerId: s2.id },
          ],
        },
      ],
    });
    const g1 = (seed.results[0] as { groupId: string }).groupId;
    const before = await db().customer.findMany({
      where: { id: { in: [c2.id, n2.id, s2.id, c3.id] } },
      orderBy: { id: 'asc' },
    });

    const request = {
      groups: [
        // merge-free join: n2 joins g1.
        {
          members: [
            { tenantId: w.centro, customerId: c2.id },
            { tenantId: w.norte, customerId: n2.id },
          ],
        },
        // c3 vs g1 (already has c2 in centro) → GROUP_CONFLICT.
        {
          members: [
            { tenantId: w.centro, customerId: c3.id },
            { tenantId: w.sur, customerId: s2.id },
          ],
        },
        // a branch where the person is not a member.
        {
          members: [
            { tenantId: w.centro, customerId: c3.id },
            { tenantId: outsider, customerId: o1.id },
          ],
        },
        // a new group.
        {
          members: [
            { tenantId: w.centro, customerId: c3.id },
            { tenantId: w.norte, customerId: w.n.id },
          ],
        },
      ],
    };
    const dry = await linker.link(w.actor, w.centro, {
      ...request,
      dryRun: true,
    });
    expect(dry.results).toEqual([
      { status: 'WOULD_LINK', groupId: g1, merged: false },
      { status: 'SKIPPED', reason: 'GROUP_CONFLICT' },
      { status: 'SKIPPED', reason: 'NOT_A_MEMBER' },
      { status: 'WOULD_LINK', groupId: null, merged: false },
    ]);
    expect(
      await db().customerLinkMember.count({ where: { groupId: g1 } }),
    ).toBe(2);
    const real = await linker.link(w.actor, w.centro, request);
    expect(real.results).toEqual([
      { status: 'LINKED', groupId: g1, merged: false },
      { status: 'SKIPPED', reason: 'GROUP_CONFLICT' },
      { status: 'SKIPPED', reason: 'NOT_A_MEMBER' },
      {
        status: 'LINKED',
        groupId: expect.any(String) as unknown,
        merged: false,
      },
    ]);
    const g3 = (real.results[3] as { groupId: string }).groupId;

    // Retrying is idempotent.
    const retry = await linker.link(w.actor, w.centro, {
      groups: [request.groups[0]],
    });
    expect(retry.results).toEqual([
      { status: 'SKIPPED', reason: 'ALREADY_LINKED', groupId: g1 },
    ]);

    // Merge: g3 {centro c3, norte n} with a new sur customer's group.
    const s3 = await customer(w.sur, { firstName: 'S3' });
    const e3 = await tenant('Este');
    // Seeded from an Este session: every group needs a session customer.
    await member(w.actor, e3, [['update', 'Customer']]);
    const x3 = await customer(e3, { firstName: 'X3' });
    const g4 = await linker.link(w.actor, e3, {
      groups: [
        {
          members: [
            { tenantId: w.sur, customerId: s3.id },
            { tenantId: e3, customerId: x3.id },
          ],
        },
      ],
    });
    const g4id = (g4.results[0] as { groupId: string }).groupId;
    const mergeReq = {
      groups: [
        {
          members: [
            { tenantId: w.centro, customerId: c3.id },
            { tenantId: w.sur, customerId: s3.id },
          ],
        },
      ],
    };
    const mergeDry = await linker.link(w.actor, w.centro, {
      ...mergeReq,
      dryRun: true,
    });
    const merged = await linker.link(w.actor, w.centro, mergeReq);
    expect(mergeDry.results[0]).toMatchObject({
      status: 'WOULD_LINK',
      merged: true,
    });
    expect(merged.results[0]).toEqual({
      ...mergeDry.results[0],
      status: 'LINKED',
    });
    const survivor = (merged.results[0] as { groupId: string }).groupId;
    expect([g3, g4id]).toContain(survivor);
    expect(
      await db().customerLinkMember.count({ where: { groupId: survivor } }),
    ).toBe(4);
    expect(
      await db().customerLinkGroup.count({
        where: { id: { in: [g3, g4id] } },
      }),
    ).toBe(1);

    const after = await db().customer.findMany({
      where: { id: { in: [c2.id, n2.id, s2.id, c3.id] } },
      orderBy: { id: 'asc' },
    });
    expect(after).toEqual(before);
  });

  it('POST /customer-links: a Centro session linking only Norte + Sur → SKIPPED SESSION_BRANCH_REQUIRED, nothing written (dryRun too)', async () => {
    const w = await world();
    const request = {
      groups: [
        {
          members: [
            { tenantId: w.norte, customerId: w.n.id },
            { tenantId: w.sur, customerId: w.s.id },
          ],
        },
      ],
    };
    const skipped = [{ status: 'SKIPPED', reason: 'SESSION_BRANCH_REQUIRED' }];
    expect(
      (await linker.link(w.actor, w.centro, { ...request, dryRun: true }))
        .results,
    ).toEqual(skipped);
    expect((await linker.link(w.actor, w.centro, request)).results).toEqual(
      skipped,
    );
    expect(
      await db().customerLinkMember.count({
        where: { customerId: { in: [w.n.id, w.s.id] } },
      }),
    ).toBe(0);
    expect(
      await db().customerLinkGroup.count({
        where: { createdById: w.actor },
      }),
    ).toBe(0);
    expect(
      await db().customerLinkEvent.count({ where: { actorId: w.actor } }),
    ).toBe(0);
  });
});
