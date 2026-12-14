/**
 * linked-customers / T3 (S3, S4, S8, doc 76 §4.1) — «Copiar a» on real
 * PostgreSQL with real tenants. Nothing is mocked below the copy routine:
 * CustomersService.create / remove run on their real repository and the
 * tenant-scoped Prisma; CustomerPetsService.create on its real repository;
 * BranchAuthority reads real memberships and roles; TenantRunnerService
 * opens the target scope on an AsyncLocalStorage CLS that honours nestjs-cls
 * `ifNested`.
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
import { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { TenantRunnerService } from '../../shared/tenant/tenant-runner.service';
import {
  disconnectIntegrationPrisma,
  integrationPrisma,
} from '../../../test/integration/reset-db';
import { CustomerLinkCopies } from './customer-link-copies.service';
import { CustomerLinkCopyStore } from './customer-link-copy.store';
import type { CustomerCopyTarget } from './customer-copy.types';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const describeIfDb = SKIP ? describe.skip : describe;

describeIfDb('Copy a customer to other branches (PostgreSQL)', () => {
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
  const prismaService = Object.assign(
    Object.create(PrismaService.prototype) as PrismaService,
    integrationPrisma(),
  );
  const tenantPrisma = new TenantPrismaService(prismaService, cls);
  const config = {
    get: (_key: string, fallback?: string) => fallback,
  } as unknown as ConfigService;
  const customers = new CustomersService(
    new PrismaCustomerRepository(tenantPrisma),
    prismaService,
    tenantPrisma,
    config,
  );
  const pets = new CustomerPetsService(
    new PrismaCustomerPetRepository(tenantPrisma),
    config,
  );
  const copies = new CustomerLinkCopies(
    new CustomerLinkCopyStore(prismaService, tenantPrisma),
    new BranchAuthority(prismaService, new CaslAbilityFactory(prismaService)),
    new TenantRunnerService(cls),
    tenantPrisma,
    customers,
    pets,
  );

  const tenants: string[] = [];
  const users: string[] = [];

  async function tenant(name: string) {
    const id = randomUUID();
    await db().tenant.create({ data: { id, name, slug: `clc-${id}` } });
    tenants.push(id);
    return id;
  }

  async function user() {
    const id = randomUUID();
    await db().user.create({
      data: {
        id,
        email: `${id}@customer-link-copies.invalid`,
        name: 'Ana Copias',
        hashedPassword: 'not-a-login-hash',
      },
    });
    users.push(id);
    return id;
  }

  async function member(userId: string, tenantId: string, grants: string[][]) {
    const roleId = randomUUID();
    await db().role.create({
      data: { id: roleId, tenantId, name: `Customer copies ${roleId}` },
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

  /** A source with addresses, pets and money fields that must never move. */
  async function sourceCustomer(tenantId: string, phone = '5512345678') {
    const tag = randomUUID().slice(0, 8);
    const c = await db().customer.create({
      data: {
        tenantId,
        firstName: `Roberto ${tag}`,
        lastName: 'Pérez',
        phoneCountryCode: '52',
        phone,
        email: `roberto-${tag}@mail.mx`,
        comments: 'Prefiere tarde',
        preferredPaymentMethod: 'CARD',
        businessName: 'Roberto SA',
        rfc: 'PERR800101AB1',
        fiscalRegime: '612',
        fiscalZipCode: '06000',
        // S8 — never copied.
        isTrusted: true,
        creditEnabled: true,
        creditLimitCents: 50000,
        creditDays: 30,
        creditNote: 'Buen pagador',
        storeCreditBalanceCents: 1200,
        addresses: {
          create: [
            { tenantId, street: 'Calle Uno', label: 'Casa', zipCode: '01000' },
            { tenantId, street: 'Calle Dos', city: 'CDMX' },
          ],
        },
        pets: {
          create: [
            {
              tenantId,
              name: 'Firulais',
              nameKey: 'firulais',
              species: 'DOG',
              breed: 'Mestizo',
              birthDate: new Date('2020-05-01T00:00:00.000Z'),
              birthDatePrecision: 'MONTH',
              createdVia: 'POS',
            },
            {
              tenantId,
              name: 'Viejo',
              nameKey: 'viejo',
              species: 'CAT',
              status: 'ARCHIVED',
              archivedAt: new Date(),
              createdVia: 'POS',
            },
          ],
        },
      },
    });
    return c;
  }

  const copy = (
    actorId: string,
    sourceTenantId: string,
    sourceCustomerId: string,
    targets: CustomerCopyTarget[],
  ) => copies.copy({ actorId, sourceTenantId, sourceCustomerId, targets });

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

  it('copies data, addresses and active pets as the person; never credit, store credit, isTrusted; links and audits; a second copy is ALREADY_LINKED', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    await member(actor, centro, FULL);
    await member(actor, norte, FULL);
    const src = await sourceCustomer(centro);
    await db().customer.update({
      where: { id: src.id },
      data: { archivedAt: new Date(), archivedBy: actor },
    });

    const first = await copy(actor, centro, src.id, [
      { tenantId: norte, include: { commercial: true } },
    ]);
    expect(first!.results).toEqual([
      {
        tenantId: norte,
        status: 'CREATED',
        customerId: expect.any(String) as unknown,
      },
    ]);
    const copyId = (first!.results[0] as { customerId: string }).customerId;

    const copied = await db().customer.findUniqueOrThrow({
      where: { id: copyId },
      include: {
        addresses: { orderBy: { createdAt: 'asc' } },
        pets: true,
      },
    });
    expect(copied).toMatchObject({
      tenantId: norte,
      firstName: src.firstName,
      lastName: 'Pérez',
      phoneCountryCode: '52',
      phone: '5512345678',
      email: src.email,
      comments: 'Prefiere tarde',
      preferredPaymentMethod: 'CARD',
      businessName: 'Roberto SA',
      rfc: 'PERR800101AB1',
      fiscalRegime: '612',
      // S8 — never copied.
      isTrusted: false,
      creditEnabled: null,
      creditLimitCents: null,
      creditDays: null,
      creditNote: null,
      storeCreditBalanceCents: 0,
      archivedAt: null,
    });
    expect(copied.addresses.map((a) => a.street).sort()).toEqual([
      'Calle Dos',
      'Calle Uno',
    ]);
    expect(copied.addresses.every((a) => a.tenantId === norte)).toBe(true);
    expect(copied.pets).toHaveLength(1);
    expect(copied.pets[0]).toMatchObject({
      tenantId: norte,
      name: 'Firulais',
      species: 'DOG',
      breed: 'Mestizo',
      status: 'ACTIVE',
      birthDatePrecision: 'MONTH',
    });

    const members = await db().customerLinkMember.findMany({
      where: { customerId: { in: [src.id, copyId] } },
    });
    expect(members).toHaveLength(2);
    expect(new Set(members.map((m) => m.groupId)).size).toBe(1);
    expect(members.every((m) => m.origin === 'COPY')).toBe(true);
    expect(first!.groupId).toBe(members[0].groupId);

    const event = await db().customerLinkEvent.findFirstOrThrow({
      where: { actorId: actor, targetTenantId: norte, status: 'CREATED' },
    });
    expect(event).toMatchObject({
      op: 'COPY',
      groupId: members[0].groupId,
      sourceTenantId: centro,
      sourceCustomerId: src.id,
      targetCustomerId: copyId,
    });
    expect(event.fields).toEqual(
      expect.arrayContaining(['firstName', 'preferredPaymentMethod']),
    );

    const before = await db().customer.count({ where: { tenantId: norte } });
    const again = await copy(actor, centro, src.id, [{ tenantId: norte }]);
    expect(again!.results).toEqual([
      {
        tenantId: norte,
        status: 'SKIPPED',
        reason: 'ALREADY_LINKED',
        customerId: copyId,
      },
    ]);
    expect(await db().customer.count({ where: { tenantId: norte } })).toBe(
      before,
    );
    expect(
      await db().customerLinkEvent.count({
        where: { actorId: actor, reason: 'ALREADY_LINKED' },
      }),
    ).toBe(1);
  });

  it('three branches end in one group; NO_PERMISSION without the pet permission there', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const sur = await tenant('Sur');
    const oeste = await tenant('Oeste');
    await member(actor, centro, FULL);
    await member(actor, norte, FULL);
    await member(actor, sur, FULL);
    await member(actor, oeste, [['create', 'Customer']]);
    const src = await sourceCustomer(centro);

    const out = await copy(actor, centro, src.id, [
      { tenantId: norte },
      { tenantId: sur },
      { tenantId: oeste },
    ]);
    expect(out!.results.map((r) => r.status)).toEqual([
      'CREATED',
      'CREATED',
      'SKIPPED',
    ]);
    expect(out!.results[2]).toMatchObject({ reason: 'NO_PERMISSION' });
    const group = await db().customerLinkMember.findMany({
      where: { groupId: out!.groupId! },
    });
    expect(group.map((m) => m.tenantId).sort()).toEqual(
      [centro, norte, sur].sort(),
    );
    expect(await db().customer.count({ where: { tenantId: oeste } })).toBe(0);
  });

  it('detects a duplicate by phone stored in its 521 form: ASK asks, CREATE creates and stores DISTINCT, never asked again', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    await member(actor, centro, FULL);
    await member(actor, norte, FULL);
    const src = await sourceCustomer(centro, '5587654321');
    const twin = await db().customer.create({
      data: {
        tenantId: norte,
        firstName: 'Beto',
        lastName: 'P.',
        phoneCountryCode: '521',
        phone: '5587654321',
      },
    });
    // Archived customers never count.
    await db().customer.create({
      data: {
        tenantId: norte,
        firstName: 'Archivado',
        phoneCountryCode: '52',
        phone: '5587654321',
        archivedAt: new Date(),
      },
    });

    const ask = await copy(actor, centro, src.id, [{ tenantId: norte }]);
    expect(ask!.results).toEqual([
      {
        tenantId: norte,
        status: 'SKIPPED',
        reason: 'POSSIBLE_DUPLICATE',
        candidates: [
          {
            customerId: twin.id,
            customerName: 'Beto P.',
            matchedBy: ['PHONE'],
          },
        ],
      },
    ]);
    expect(await db().customer.count({ where: { tenantId: norte } })).toBe(2);

    const created = await copy(actor, centro, src.id, [
      { tenantId: norte, onDuplicate: 'CREATE' },
    ]);
    expect(created!.results[0]).toMatchObject({ status: 'CREATED' });
    const [tenantAId, tenantBId] = [centro, norte].sort();
    const decision = await db().customerPairDecision.findFirstOrThrow({
      where: {
        OR: [
          { customerAId: src.id, customerBId: twin.id },
          { customerAId: twin.id, customerBId: src.id },
        ],
      },
    });
    expect(decision).toMatchObject({
      status: 'DISTINCT',
      matchedBy: ['PHONE'],
      createdById: actor,
      tenantAId,
      tenantBId,
    });

    // A pair already decided DISTINCT is never asked again: ASK creates.
    const sur = await tenant('Sur');
    await member(actor, sur, FULL);
    const other = await db().customer.create({
      data: {
        tenantId: sur,
        firstName: 'Otro',
        phoneCountryCode: '52',
        phone: '15587654321',
      },
    });
    const [a, b] =
      centro < sur
        ? [
            { t: centro, c: src.id },
            { t: sur, c: other.id },
          ]
        : [
            { t: sur, c: other.id },
            { t: centro, c: src.id },
          ];
    await db().customerPairDecision.create({
      data: {
        tenantAId: a.t,
        customerAId: a.c,
        tenantBId: b.t,
        customerBId: b.c,
        status: 'DISTINCT',
        matchedBy: ['PHONE'],
      },
    });
    const toSur = await copy(actor, centro, src.id, [{ tenantId: sur }]);
    expect(toSur!.results[0]).toMatchObject({ status: 'CREATED' });
  });

  it('LINK links to the only candidate (by e-mail), creating nothing; a second LINK is ALREADY_LINKED', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    await member(actor, centro, FULL);
    await member(actor, norte, FULL);
    const src = await sourceCustomer(centro, '5511112222');
    const twin = await db().customer.create({
      data: {
        tenantId: norte,
        firstName: 'Roberto',
        email: src.email!.toUpperCase(),
      },
    });

    const out = await copy(actor, centro, src.id, [
      { tenantId: norte, onDuplicate: 'LINK' },
    ]);
    expect(out!.results).toEqual([
      { tenantId: norte, status: 'LINKED', customerId: twin.id },
    ]);
    expect(await db().customer.count({ where: { tenantId: norte } })).toBe(1);
    const members = await db().customerLinkMember.findMany({
      where: { groupId: out!.groupId! },
    });
    expect(members.map((m) => [m.customerId, m.origin]).sort()).toEqual(
      [
        [src.id, 'LINK'],
        [twin.id, 'LINK'],
      ].sort(),
    );
    const again = await copy(actor, centro, src.id, [
      { tenantId: norte, onDuplicate: 'LINK' },
    ]);
    expect(again!.results[0]).toMatchObject({ reason: 'ALREADY_LINKED' });
  });

  /** A link group made of existing customers (as an earlier link left it). */
  async function group(actorId: string, members: Array<[string, string]>) {
    const g = await db().customerLinkGroup.create({
      data: {
        createdById: actorId,
        members: {
          create: members.map(([tenantId, customerId]) => ({
            tenantId,
            customerId,
            origin: 'LINK' as const,
            linkedById: actorId,
          })),
        },
      },
    });
    return g.id;
  }

  async function plain(tenantId: string, firstName: string, email?: string) {
    return db().customer.create({
      data: { tenantId, firstName, email: email ?? null },
    });
  }

  const pairOf = (
    x: { tenantId: string; id: string },
    y: { tenantId: string; id: string },
  ) => {
    const [a, b] = [x, y].sort((p, q) =>
      p.tenantId === q.tenantId
        ? p.id.localeCompare(q.id)
        : p.tenantId < q.tenantId
          ? -1
          : 1,
    );
    return {
      tenantAId: a.tenantId,
      customerAId: a.id,
      tenantBId: b.tenantId,
      customerBId: b.id,
    };
  };

  async function membersOf(groupId: string) {
    const rows = await db().customerLinkMember.findMany({
      where: { groupId },
      select: { tenantId: true, customerId: true },
    });
    return rows.map((m) => `${m.tenantId}|${m.customerId}`).sort();
  }

  it('LINK to a candidate already in another group: the source joins that group; a PENDING decision of the pair is removed', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const sur = await tenant('Sur');
    await member(actor, centro, FULL);
    await member(actor, norte, FULL);
    const src = await sourceCustomer(centro, '5512340001');
    const twin = await plain(norte, 'Roberto', src.email!);
    const surOne = await plain(sur, 'Roberto Sur');
    const theirs = await group(actor, [
      [norte, twin.id],
      [sur, surOne.id],
    ]);
    await db().customerPairDecision.create({
      data: {
        ...pairOf(src, twin),
        status: 'PENDING',
        matchedBy: ['EMAIL'],
      },
    });

    const out = await copy(actor, centro, src.id, [
      { tenantId: norte, onDuplicate: 'LINK' },
    ]);
    expect(out!.results).toEqual([
      { tenantId: norte, status: 'LINKED', customerId: twin.id },
    ]);
    expect(out!.groupId).toBe(theirs);
    expect(await membersOf(theirs)).toEqual(
      [
        `${centro}|${src.id}`,
        `${norte}|${twin.id}`,
        `${sur}|${surOne.id}`,
      ].sort(),
    );
    expect(
      await db().customerLinkMember.findUniqueOrThrow({
        where: {
          tenantId_customerId: { tenantId: centro, customerId: src.id },
        },
      }),
    ).toMatchObject({ origin: 'LINK', linkedById: actor });
    expect(
      await db().customerPairDecision.count({ where: pairOf(src, twin) }),
    ).toBe(0);
    expect(
      await db().customerLinkEvent.findFirstOrThrow({
        where: { actorId: actor, status: 'LINKED' },
      }),
    ).toMatchObject({
      op: 'COPY',
      groupId: theirs,
      sourceCustomerId: src.id,
      targetCustomerId: twin.id,
    });
    expect(await db().customer.count({ where: { tenantId: norte } })).toBe(1);
  });

  it('LINK joining a group removes the PENDING decisions among all its future members, not only the pair; DISTINCT stays', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const sur = await tenant('Sur');
    const este = await tenant('Este');
    const oeste = await tenant('Oeste');
    await member(actor, centro, FULL);
    await member(actor, norte, FULL);
    const src = await sourceCustomer(centro, '5512340004');
    const twin = await plain(norte, 'Roberto', src.email!);
    const surOne = await plain(sur, 'Roberto Sur');
    const esteOne = await plain(este, 'Roberto Este');
    const oesteOne = await plain(oeste, 'Roberto Oeste');
    const theirs = await group(actor, [
      [norte, twin.id],
      [sur, surOne.id],
      [este, esteOne.id],
    ]);
    // Centro ↔ Sur only become the same customer through the join.
    await db().customerPairDecision.create({
      data: { ...pairOf(src, surOne), status: 'PENDING', matchedBy: ['PHONE'] },
    });
    // Centro ↔ Oeste: Oeste is not in the group, its PENDING stays.
    await db().customerPairDecision.create({
      data: {
        ...pairOf(src, oesteOne),
        status: 'PENDING',
        matchedBy: ['PHONE'],
      },
    });
    // A DISTINCT between two future members is an answer: it stays.
    await db().customerPairDecision.create({
      data: {
        ...pairOf(esteOne, src),
        status: 'DISTINCT',
        matchedBy: ['EMAIL'],
      },
    });

    const out = await copy(actor, centro, src.id, [
      { tenantId: norte, onDuplicate: 'LINK' },
    ]);
    expect(out!.results).toEqual([
      { tenantId: norte, status: 'LINKED', customerId: twin.id },
    ]);
    expect(out!.groupId).toBe(theirs);
    expect(
      await db().customerPairDecision.count({ where: pairOf(src, surOne) }),
    ).toBe(0);
    expect(
      await db().customerPairDecision.findFirstOrThrow({
        where: pairOf(src, oesteOne),
      }),
    ).toMatchObject({ status: 'PENDING' });
    expect(
      await db().customerPairDecision.findFirstOrThrow({
        where: pairOf(src, esteOne),
      }),
    ).toMatchObject({ status: 'DISTINCT' });
  });

  it('LINK between two disjoint groups merges them: members and events re-pointed, one group left', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const sur = await tenant('Sur');
    const oeste = await tenant('Oeste');
    await member(actor, centro, FULL);
    await member(actor, norte, FULL);
    const src = await sourceCustomer(centro, '5512340002');
    const surOne = await plain(sur, 'Roberto Sur');
    const twin = await plain(norte, 'Roberto', src.email!);
    const oesteOne = await plain(oeste, 'Roberto Oeste');
    const mine = await group(actor, [
      [centro, src.id],
      [sur, surOne.id],
    ]);
    const theirs = await group(actor, [
      [norte, twin.id],
      [oeste, oesteOne.id],
    ]);
    const oldEvent = await db().customerLinkEvent.create({
      data: {
        op: 'COPY',
        groupId: theirs,
        actorId: actor,
        sourceTenantId: norte,
        targetTenantId: oeste,
        sourceCustomerId: twin.id,
        targetCustomerId: oesteOne.id,
        status: 'CREATED',
      },
    });

    const out = await copy(actor, centro, src.id, [
      { tenantId: norte, onDuplicate: 'LINK' },
    ]);
    expect(out!.results).toEqual([
      { tenantId: norte, status: 'LINKED', customerId: twin.id },
    ]);
    expect(out!.groupId).toBe(mine);
    expect(await membersOf(mine)).toEqual(
      [
        `${centro}|${src.id}`,
        `${sur}|${surOne.id}`,
        `${norte}|${twin.id}`,
        `${oeste}|${oesteOne.id}`,
      ].sort(),
    );
    expect(await db().customerLinkGroup.count({ where: { id: theirs } })).toBe(
      0,
    );
    expect(
      await db().customerLinkEvent.findUniqueOrThrow({
        where: { id: oldEvent.id },
      }),
    ).toMatchObject({ groupId: mine });
    expect(
      await db().customerLinkEvent.count({ where: { groupId: theirs } }),
    ).toBe(0);
    expect(
      await db().customerLinkEvent.count({
        where: { actorId: actor, status: 'LINKED', groupId: mine },
      }),
    ).toBe(1);
  });

  it('LINK that would leave two customers of one branch: SKIPPED VALIDATION GROUP_CONFLICT, nothing linked, merged nor resolved', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    const sur = await tenant('Sur');
    await member(actor, centro, FULL);
    await member(actor, norte, FULL);

    // Both have a group, and both groups have a customer in Sur.
    const src = await sourceCustomer(centro, '5512340003');
    const surA = await plain(sur, 'Roberto Sur A');
    const twin = await plain(norte, 'Roberto', src.email!);
    const surB = await plain(sur, 'Roberto Sur B');
    const mine = await group(actor, [
      [centro, src.id],
      [sur, surA.id],
    ]);
    const theirs = await group(actor, [
      [norte, twin.id],
      [sur, surB.id],
    ]);
    await db().customerPairDecision.create({
      data: { ...pairOf(src, twin), status: 'PENDING', matchedBy: ['EMAIL'] },
    });

    const out = await copy(actor, centro, src.id, [
      { tenantId: norte, onDuplicate: 'LINK' },
    ]);
    expect(out!.results[0]).toMatchObject({
      tenantId: norte,
      status: 'SKIPPED',
      reason: 'VALIDATION',
      code: 'GROUP_CONFLICT',
    });
    expect(out!.groupId).toBe(mine);
    expect(await membersOf(mine)).toEqual(
      [`${centro}|${src.id}`, `${sur}|${surA.id}`].sort(),
    );
    expect(await membersOf(theirs)).toEqual(
      [`${norte}|${twin.id}`, `${sur}|${surB.id}`].sort(),
    );
    expect(
      await db().customerPairDecision.findFirstOrThrow({
        where: pairOf(src, twin),
      }),
    ).toMatchObject({ status: 'PENDING' });
    expect(
      await db().customerLinkEvent.count({
        where: { actorId: actor, status: 'LINKED' },
      }),
    ).toBe(0);
    expect(
      await db().customerLinkEvent.count({
        where: { actorId: actor, status: 'SKIPPED', code: 'GROUP_CONFLICT' },
      }),
    ).toBe(1);

    // Source unlinked, the candidate's group already has a Centro customer.
    const lone = await sourceCustomer(centro, '5512340004');
    const twin2 = await plain(norte, 'Roberto 2', lone.email!);
    const centroOther = await plain(centro, 'Otro Centro');
    const theirs2 = await group(actor, [
      [norte, twin2.id],
      [centro, centroOther.id],
    ]);
    const out2 = await copy(actor, centro, lone.id, [
      { tenantId: norte, onDuplicate: 'LINK' },
    ]);
    expect(out2!.results[0]).toMatchObject({
      status: 'SKIPPED',
      reason: 'VALIDATION',
      code: 'GROUP_CONFLICT',
    });
    expect(out2!.groupId).toBeNull();
    expect(await membersOf(theirs2)).toEqual(
      [`${norte}|${twin2.id}`, `${centro}|${centroOther.id}`].sort(),
    );
    expect(
      await db().customerLinkMember.count({
        where: { tenantId: centro, customerId: lone.id },
      }),
    ).toBe(0);
  });

  it('LINK needs update:Customer in the session branch: without it SKIPPED NO_PERMISSION and nothing linked', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    await member(actor, centro, [
      ['create', 'Customer'],
      ['read', 'Customer'],
    ]);
    await member(actor, norte, FULL);
    const src = await sourceCustomer(centro, '5512340005');
    const twin = await plain(norte, 'Roberto', src.email!);

    const out = await copy(actor, centro, src.id, [
      { tenantId: norte, onDuplicate: 'LINK' },
    ]);
    expect(out!.results).toEqual([
      { tenantId: norte, status: 'SKIPPED', reason: 'NO_PERMISSION' },
    ]);
    expect(
      await db().customerLinkMember.count({
        where: { customerId: { in: [src.id, twin.id] } },
      }),
    ).toBe(0);
    expect(await db().customer.count({ where: { tenantId: norte } })).toBe(1);
  });

  it('e-mail duplicates match exactly on lower(btrim(email)): "_" and "%" are not wildcards', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    await member(actor, centro, FULL);
    await member(actor, norte, FULL);
    const src = await sourceCustomer(centro, '5512340006');
    await db().customer.update({
      where: { id: src.id },
      data: { email: 'ana_x%1@mail.mx' },
    });
    // ILIKE would take these as matches of `ana_x%1@mail.mx`.
    await plain(norte, 'Comodín guion', 'anaZx%1@mail.mx');
    await plain(norte, 'Comodín porcentaje', 'ana_xyz1@mail.mx');
    const real = await plain(norte, 'Ana Real', '  ANA_X%1@Mail.MX ');

    const out = await copy(actor, centro, src.id, [{ tenantId: norte }]);
    expect(out!.results).toEqual([
      {
        tenantId: norte,
        status: 'SKIPPED',
        reason: 'POSSIBLE_DUPLICATE',
        candidates: [
          {
            customerId: real.id,
            customerName: 'Ana Real',
            matchedBy: ['EMAIL'],
          },
        ],
      },
    ]);
  });

  it('DISTINCT pairs and archived customers are excluded before the 20-row cap: a real candidate is never cut', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    await member(actor, centro, FULL);
    await member(actor, norte, FULL);
    const src = await sourceCustomer(centro, '5512340007');
    const base = Date.now() - 3_600_000;
    for (let i = 0; i < 21; i += 1) {
      const c = await db().customer.create({
        data: {
          tenantId: norte,
          firstName: `Distinto ${i}`,
          email: src.email,
          createdAt: new Date(base + i * 1000),
        },
      });
      await db().customerPairDecision.create({
        data: { ...pairOf(src, c), status: 'DISTINCT', matchedBy: ['EMAIL'] },
      });
    }
    for (let i = 0; i < 21; i += 1) {
      await db().customer.create({
        data: {
          tenantId: norte,
          firstName: `Archivado ${i}`,
          email: src.email,
          archivedAt: new Date(),
          createdAt: new Date(base + 30_000 + i * 1000),
        },
      });
    }
    const real = await plain(norte, 'El Real', src.email!);

    const out = await copy(actor, centro, src.id, [{ tenantId: norte }]);
    expect(out!.results[0]).toMatchObject({
      status: 'SKIPPED',
      reason: 'POSSIBLE_DUPLICATE',
      candidates: [
        { customerId: real.id, customerName: 'El Real', matchedBy: ['EMAIL'] },
      ],
    });
  });

  it('two concurrent copies of one source to one branch: one CREATED, the other ALREADY_LINKED and its copy deleted', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    await member(actor, centro, FULL);
    await member(actor, norte, FULL);
    const src = await sourceCustomer(centro, '5533334444');

    // Without `data` there is nothing to match: an in-flight copy of the
    // other request would otherwise be (safely) a POSSIBLE_DUPLICATE.
    const target: CustomerCopyTarget = {
      tenantId: norte,
      include: { data: false },
    };
    const [a, b] = await Promise.all([
      copy(actor, centro, src.id, [target]),
      copy(actor, centro, src.id, [target]),
    ]);
    const statuses = [a!.results[0], b!.results[0]]
      .map((r) => (r.status === 'SKIPPED' ? r.reason : r.status))
      .sort();
    expect(statuses).toEqual(['ALREADY_LINKED', 'CREATED']);
    const there = await db().customer.findMany({
      where: { tenantId: norte },
      select: { id: true },
    });
    expect(there).toHaveLength(1);
    const linked = await db().customerLinkMember.findFirstOrThrow({
      where: { tenantId: norte },
    });
    expect(linked.customerId).toBe(there[0].id);
    expect(await db().customerPet.count({ where: { tenantId: norte } })).toBe(
      1,
    );
  });
});
