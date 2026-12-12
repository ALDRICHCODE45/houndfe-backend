/**
 * linked-customers / T10 (S3, S5, doc 76 §7) — a customer's link history on
 * real PostgreSQL with three real tenants. Every writer runs for real:
 * «Copiar a» (CustomerLinkCopies), LATER / SAME / DISTINCT answers
 * (CustomerDecisions + the linking core), apply with an excluded key
 * (LinkedCustomerChangesApply) and unlink (CustomerUnlinker); then
 * CustomerLinkHistory reads the source and the target customers, as the
 * person who did it and as a person who cannot read the other branches.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import type { ClsService } from 'nestjs-cls';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { CustomerPetsService } from '../../customer-pets/application/customer-pets.service';
import { PrismaCustomerPetRepository } from '../../customer-pets/infrastructure/prisma-customer-pet.repository';
import { CustomersService } from '../../customers/customers.service';
import { PrismaCustomerRepository } from '../../customers/infrastructure/prisma-customer.repository';
import { BranchAuthority } from '../../product-links/branch-authority';
import {
  EntityNotFoundError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { TenantRunnerService } from '../../shared/tenant/tenant-runner.service';
import {
  disconnectIntegrationPrisma,
  integrationPrisma,
} from '../../../test/integration/reset-db';
import { CustomerApplyExecutor } from '../apply/customer-apply.executor';
import { CustomerApplyStore } from '../apply/customer-apply.store';
import { LinkedCustomerChangesApply } from '../apply/customer-changes.apply';
import { CustomerLinkCopies } from '../copies/customer-link-copies.service';
import { CustomerLinkCopyStore } from '../copies/customer-link-copy.store';
import { CustomerDecisions } from '../decisions/customer-decisions.service';
import { CustomerDecisionStore } from '../decisions/customer-decisions.store';
import { MatchTokenSealer } from '../duplicates/match-token';
import { CustomerLinkStore } from '../link/customer-link.store';
import { CustomerLinker } from '../link/customer-linker';
import { LinkedCustomersRepository } from '../linked-read/linked-customers.repository';
import { CustomerUnlinkStore } from '../unlink/customer-unlink.store';
import { CustomerUnlinker } from '../unlink/customer-unlinker';
import {
  CustomerLinkHistory,
  type CustomerLinkHistoryItem,
} from './customer-link-history.service';
import { CustomerLinkHistoryStore } from './customer-link-history.store';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const describeIfDb = SKIP ? describe.skip : describe;

describeIfDb('Customer link history (PostgreSQL)', () => {
  const db = () => integrationPrisma();
  const als = new AsyncLocalStorage<Map<string, unknown>>();
  const cls = {
    get: (k: string) => als.getStore()?.get(k),
    set: (k: string, v: unknown) => void als.getStore()?.set(k, v),
    run: (
      optionsOrCb: { ifNested?: string } | (() => Promise<unknown>),
      maybeCb?: () => Promise<unknown>,
    ) => {
      const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb!;
      const options = typeof optionsOrCb === 'function' ? {} : optionsOrCb;
      const parent = als.getStore();
      const store =
        options.ifNested === 'override' || !parent
          ? new Map<string, unknown>()
          : new Map(parent);
      return als.run(store, cb);
    },
  } as unknown as ClsService<TenantClsStore>;
  const prisma = Object.assign(
    Object.create(PrismaService.prototype) as PrismaService,
    integrationPrisma(),
  );
  const tenantPrisma = new TenantPrismaService(prisma, cls);
  const config = {
    get: (_key: string, fallback?: string) => fallback,
  } as unknown as ConfigService;
  const customers = new CustomersService(
    new PrismaCustomerRepository(tenantPrisma),
    prisma,
    tenantPrisma,
    config,
  );
  const pets = new CustomerPetsService(
    new PrismaCustomerPetRepository(tenantPrisma),
    config,
  );
  const authority = new BranchAuthority(prisma, new CaslAbilityFactory(prisma));
  const runner = new TenantRunnerService(cls);
  const copies = new CustomerLinkCopies(
    new CustomerLinkCopyStore(prisma, tenantPrisma),
    authority,
    runner,
    tenantPrisma,
    customers,
    pets,
  );
  const linkStore = new CustomerLinkStore(prisma);
  const decisions = new CustomerDecisions(
    new CustomerDecisionStore(prisma),
    new CustomerLinker(linkStore, authority),
    linkStore,
    authority,
    new MatchTokenSealer('integration-secret-of-enough-length'),
  );
  const applyStore = new CustomerApplyStore(prisma, tenantPrisma);
  const applier = new LinkedCustomerChangesApply(
    new LinkedCustomersRepository(prisma),
    applyStore,
    authority,
    runner,
    tenantPrisma,
    new CustomerApplyExecutor(customers, pets, applyStore, tenantPrisma),
  );
  const unlinker = new CustomerUnlinker(new CustomerUnlinkStore(prisma));
  const history = new CustomerLinkHistory(
    new CustomerLinkHistoryStore(prisma),
    authority,
  );

  const tenants: string[] = [];
  const users: string[] = [];

  async function tenant(name: string) {
    const id = randomUUID();
    await db().tenant.create({ data: { id, name, slug: `clh-${id}` } });
    tenants.push(id);
    return id;
  }

  async function user(name: string) {
    const id = randomUUID();
    await db().user.create({
      data: {
        id,
        email: `${id}@customer-link-history.invalid`,
        name,
        hashedPassword: 'not-a-login-hash',
      },
    });
    users.push(id);
    return id;
  }

  async function member(userId: string, tenantId: string, grants: string[][]) {
    const roleId = randomUUID();
    await db().role.create({
      data: { id: roleId, tenantId, name: `Customer history ${roleId}` },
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
    ['read', 'CustomerPhone'],
  ];

  async function customer(
    tenantId: string,
    data: {
      firstName: string;
      phone?: string | null;
      email?: string | null;
    },
  ) {
    return db().customer.create({
      data: {
        tenantId,
        firstName: data.firstName,
        lastName: 'Pérez',
        phoneCountryCode: data.phone ? '52' : null,
        phone: data.phone ?? null,
        email: data.email ?? null,
        isTrusted: true,
        creditEnabled: true,
        creditLimitCents: 50000,
        storeCreditBalanceCents: 1200,
      },
    });
  }

  /**
   * Centro (session, FULL), Norte (FULL), Sur (member with create:Customer
   * only: copies land there, nothing of it can be read). Ana does every
   * operation; Eva reads Centro only (not a member of Norte, member of Sur
   * without permissions).
   */
  async function world() {
    const ana = await user('Ana Historial');
    const eva = await user('Eva Lectora');
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const sur = await tenant('Sur');
    await member(ana, centro, FULL);
    await member(ana, norte, FULL);
    await member(ana, sur, [['create', 'Customer']]);
    await member(eva, centro, [['read', 'Customer']]);
    await member(eva, sur, []);
    const phone =
      '55' + String(Math.floor(Math.random() * 1e8)).padStart(8, '1');
    const email = `roberto-${randomUUID().slice(0, 8)}@mail.mx`;
    const c = await customer(centro, { firstName: 'Roberto', phone });
    // Norte: same phone (→ LATER, then SAME) and same e-mail (→ DISTINCT).
    const n1 = await customer(norte, { firstName: 'Beto', phone });
    const n2 = await customer(norte, { firstName: 'Rob', email });
    await db().customer.update({ where: { id: c.id }, data: { email } });
    return { ana, eva, centro, norte, sur, c, n1, n2 };
  }

  /** Every page, `limit` at a time, following nextCursor. */
  async function allPages(
    userId: string,
    tenantId: string,
    customerId: string,
    limit: number,
  ): Promise<CustomerLinkHistoryItem[]> {
    const items: CustomerLinkHistoryItem[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 50; i += 1) {
      const page = await history.read(userId, tenantId, customerId, {
        cursor,
        limit: String(limit),
      });
      items.push(...page.items);
      if (!page.nextCursor) return items;
      cursor = page.nextCursor;
    }
    throw new Error('too many pages');
  }

  const newestFirst = (items: CustomerLinkHistoryItem[]) => {
    for (let i = 1; i < items.length; i += 1) {
      const [a, b] = [items[i - 1], items[i]];
      expect(a.at > b.at || (a.at === b.at && a.id > b.id)).toBe(true);
    }
  };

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
      await db().customerPairDecision.deleteMany({
        where: { tenantAId: { in: tenants } },
      });
      await db().tenant.deleteMany({ where: { id: { in: tenants } } });
    }
    if (users.length) {
      await db().user.deleteMany({ where: { id: { in: users } } });
    }
    await disconnectIntegrationPrisma();
  });

  it('copy, LATER + SAME, DISTINCT, apply with an excluded key, unlink: the history of the source and of the target, gated per branch', async () => {
    const w = await world();

    // 1. «Copiar a» Sur: created there.
    const copied = await copies.copy({
      actorId: w.ana,
      sourceTenantId: w.centro,
      sourceCustomerId: w.c.id,
      targets: [{ tenantId: w.sur, include: { pets: false } }],
    });
    expect(copied!.results[0]).toMatchObject({ status: 'CREATED' });

    // 2. Norte by phone: LATER, then SAME (joins the copy's group).
    const later = { tenantId: w.norte, customerId: w.n1.id };
    expect(
      await decisions.answer(w.ana, w.centro, {
        customerId: w.c.id,
        other: later,
        answer: 'LATER',
      }),
    ).toMatchObject({ status: 'PENDING' });
    expect(
      await decisions.answer(w.ana, w.centro, {
        customerId: w.c.id,
        other: later,
        answer: 'SAME',
      }),
    ).toMatchObject({ status: 'LINKED' });

    // 3. Norte by e-mail: DISTINCT.
    expect(
      await decisions.answer(w.ana, w.centro, {
        customerId: w.c.id,
        other: { tenantId: w.norte, customerId: w.n2.id },
        answer: 'DISTINCT',
      }),
    ).toMatchObject({ status: 'DISTINCT' });

    // 4. Apply to Norte (comments excluded) and Sur (no update there).
    await db().customer.update({
      where: { id: w.c.id },
      data: { businessName: 'Roberto SA', comments: 'Nota' },
    });
    const applied = await applier.apply(w.ana, w.centro, w.c.id, {
      changes: ['businessName', 'comments'],
      targets: [
        { tenantId: w.norte, excludeChanges: ['comments'] },
        { tenantId: w.sur },
      ],
    });
    expect(applied.results).toEqual([
      expect.objectContaining({ tenantId: w.norte, status: 'APPLIED' }),
      { tenantId: w.sur, status: 'SKIPPED', reason: 'NO_PERMISSION' },
    ]);

    // 5. Unlink the Centro customer (Norte + Sur stay linked).
    await unlinker.unlink(w.ana, w.centro, w.c.id);

    // ---- History of the source (Centro), as Ana.
    const page = await history.read(w.ana, w.centro, w.c.id, {});
    const items = page.items;
    expect(page.nextCursor).toBeNull();
    newestFirst(items);
    const tally = items.map((i) => `${i.op}/${i.status}`).sort();
    expect(tally).toEqual(
      [
        'APPLY/APPLIED',
        'APPLY/SKIPPED',
        'COPY/CREATED',
        'DECISION/DISTINCT',
        'DECISION/PENDING',
        // Exactly once: removed by the link core in the SAME transaction.
        'DECISION/RESOLVED_SAME',
        'LINK/LINKED',
        'LINK/LINKED',
        'UNLINK/UNLINKED',
      ].sort(),
    );
    expect(items[0].op).toBe('UNLINK');
    const centroSide = {
      tenantId: w.centro,
      name: 'Centro',
      customerId: w.c.id,
      customerName: 'Roberto Pérez',
    };
    const by = { userId: w.ana, name: 'Ana Historial' };
    const n1Side = {
      tenantId: w.norte,
      name: 'Norte',
      customerId: w.n1.id,
      customerName: 'Beto Pérez',
    };
    const find = (op: string, status: string) =>
      items.find((i) => i.op === op && i.status === status)!;
    expect(find('UNLINK', 'UNLINKED')).toMatchObject({
      by,
      source: centroSide,
      target: centroSide,
      keys: { applied: [], excluded: [] },
    });
    expect(find('APPLY', 'APPLIED')).toEqual({
      id: expect.any(String) as unknown,
      at: expect.any(String) as unknown,
      op: 'APPLY',
      status: 'APPLIED',
      reason: null,
      code: null,
      by,
      source: centroSide,
      target: n1Side,
      keys: { applied: ['businessName'], excluded: ['comments'] },
      warnings: [],
    });
    // Sur: a member without read:Customer → branch and customer name only.
    const surSide = {
      tenantId: w.sur,
      name: 'Sur',
      customerId: null,
      customerName: 'Roberto Pérez',
    };
    expect(find('APPLY', 'SKIPPED')).toMatchObject({
      reason: 'NO_PERMISSION',
      code: null,
      target: surSide,
      keys: { applied: ['businessName', 'comments'], excluded: [] },
    });
    expect(find('COPY', 'CREATED')).toMatchObject({
      source: centroSide,
      target: surSide,
    });
    expect(find('COPY', 'CREATED').keys.applied).toEqual(
      expect.arrayContaining(['firstName', 'phone', 'email']),
    );
    for (const status of ['PENDING', 'RESOLVED_SAME']) {
      expect(find('DECISION', status)).toMatchObject({
        source: centroSide,
        target: n1Side,
        keys: { applied: [], excluded: [] },
        warnings: [],
      });
    }
    expect(find('DECISION', 'DISTINCT').target).toEqual({
      tenantId: w.norte,
      name: 'Norte',
      customerId: w.n2.id,
      customerName: 'Rob Pérez',
    });
    // LINK: one row per involved branch; the Centro one names this customer
    // on both sides, the Norte one the other customer.
    const links = items.filter((i) => i.op === 'LINK');
    expect(links.map((l) => l.target?.tenantId).sort()).toEqual(
      [w.centro, w.norte].sort(),
    );
    // Never a value anywhere in the history.
    const text = JSON.stringify(items);
    expect(text).not.toContain('Roberto SA');
    expect(text).not.toContain('"Nota"');

    // Paging one at a time returns the same rows, in the same order.
    expect(
      (await allPages(w.ana, w.centro, w.c.id, 1)).map((i) => i.id),
    ).toEqual(items.map((i) => i.id));

    // ---- History of the target (Norte), as Ana in Norte.
    const target = await history.read(w.ana, w.norte, w.n1.id, {});
    newestFirst(target.items);
    expect(target.items.map((i) => `${i.op}/${i.status}`).sort()).toEqual(
      [
        'APPLY/APPLIED',
        'DECISION/PENDING',
        'DECISION/RESOLVED_SAME',
        'LINK/LINKED',
      ].sort(),
    );
    for (const item of target.items) {
      expect(item.source).toEqual(centroSide);
      expect(item.target?.customerId).toBe(w.n1.id);
    }
    // The UNLINK of the Centro customer is in its own history only.
    expect(target.items.some((i) => i.op === 'UNLINK')).toBe(false);

    // ---- The source's history as Eva (Centro read only; Norte non-member;
    // Sur member without permissions): names and branches, never ids there.
    const asEva = await history.read(w.eva, w.centro, w.c.id, {});
    expect(asEva.items.map((i) => i.id)).toEqual(items.map((i) => i.id));
    for (const item of asEva.items) {
      expect(item.source).toEqual(centroSide);
      if (item.target && item.target.tenantId !== w.centro) {
        expect(item.target.customerId).toBeNull();
        expect(item.target.customerName).not.toBeNull();
      }
    }
    expect(
      asEva.items.find((i) => i.op === 'DECISION' && i.status === 'DISTINCT')!
        .target,
    ).toEqual({
      tenantId: w.norte,
      name: 'Norte',
      customerId: null,
      customerName: 'Rob Pérez',
    });
  });

  it('rows with the same timestamp are paged by id, none repeated or skipped (::timestamp(3) cursor)', async () => {
    const ana = await user('Ana Cursor');
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    await member(ana, centro, FULL);
    const c = await customer(centro, { firstName: 'Ida' });
    const at = new Date('2026-12-12T10:00:00.123Z');
    const ids = Array.from({ length: 5 }, () => randomUUID());
    await db().customerLinkEvent.createMany({
      data: ids.map((id, i) => ({
        id,
        actorId: ana,
        op: 'DECISION',
        status: 'DISTINCT',
        sourceTenantId: i % 2 ? norte : centro,
        sourceCustomerId: i % 2 ? randomUUID() : c.id,
        targetTenantId: i % 2 ? centro : norte,
        targetCustomerId: i % 2 ? c.id : randomUUID(),
        createdAt: at,
      })),
    });
    // Another customer's row at the same instant never shows up.
    await db().customerLinkEvent.create({
      data: {
        actorId: ana,
        op: 'LINK',
        status: 'LINKED',
        sourceTenantId: centro,
        sourceCustomerId: randomUUID(),
        targetTenantId: norte,
        createdAt: at,
      },
    });
    for (const limit of [1, 2, 3, 5]) {
      const got = await allPages(ana, centro, c.id, limit);
      expect(got.map((i) => i.id)).toEqual([...ids].sort().reverse());
    }
    // Norte: not a member → name of the branch only; the deleted / unknown
    // customer has no name.
    const [first] = (await history.read(ana, centro, c.id, { limit: '1' }))
      .items;
    const norteSide =
      first.source.tenantId === norte ? first.source : first.target!;
    expect(norteSide).toEqual({
      tenantId: norte,
      name: 'Norte',
      customerId: null,
      customerName: null,
    });
  });

  it('404 for a customer of another branch; limit 1–50 and the cursor are validated', async () => {
    const ana = await user('Ana Errores');
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    await member(ana, centro, FULL);
    const n = await customer(norte, { firstName: 'Otra' });
    await expect(history.read(ana, centro, n.id, {})).rejects.toBeInstanceOf(
      EntityNotFoundError,
    );
    const c = await customer(centro, { firstName: 'Sin' });
    expect(await history.read(ana, centro, c.id, { limit: '50' })).toEqual({
      items: [],
      nextCursor: null,
    });
    for (const limit of ['0', '51']) {
      await expect(
        history.read(ana, centro, c.id, { limit }),
      ).rejects.toBeInstanceOf(InvalidArgumentError);
    }
    await expect(
      history.read(ana, centro, c.id, { cursor: 'nope!' }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
  });
});
