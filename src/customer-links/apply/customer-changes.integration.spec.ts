/**
 * linked-customers / T8 (S2, S4, S5, S8, doc 76 §6) — linked customer
 * preview / apply on real PostgreSQL with real tenants. Nothing is mocked
 * below the services: CustomersService update / archive / restore and
 * CustomerPetsService.create run on their real repositories and the
 * tenant-scoped Prisma; BranchAuthority reads real memberships and roles;
 * TenantRunnerService opens the target scope on an AsyncLocalStorage CLS
 * that honours nestjs-cls `ifNested`.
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
import { LinkedCustomersRepository } from '../linked-read/linked-customers.repository';
import { CustomerApplyExecutor } from './customer-apply.executor';
import { CustomerApplyStore } from './customer-apply.store';
import { LinkedCustomerChangesApply } from './customer-changes.apply';
import { LinkedCustomerChangesPreview } from './customer-changes.preview';
import type { ApplyInput, PreviewBranch } from './customer-changes.types';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const describeIfDb = SKIP ? describe.skip : describe;

describeIfDb('Linked customer preview / apply (PostgreSQL)', () => {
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
  const authority = new BranchAuthority(
    prismaService,
    new CaslAbilityFactory(prismaService),
  );
  const repo = new LinkedCustomersRepository(prismaService);
  const store = new CustomerApplyStore(prismaService, tenantPrisma);
  const previewer = new LinkedCustomerChangesPreview(repo, store, authority);
  const applier = new LinkedCustomerChangesApply(
    repo,
    store,
    authority,
    new TenantRunnerService(cls),
    tenantPrisma,
    new CustomerApplyExecutor(customers, pets, store, tenantPrisma),
  );

  const tenants: string[] = [];
  const users: string[] = [];

  async function tenant(name: string) {
    const id = randomUUID();
    await db().tenant.create({ data: { id, name, slug: `lca-${id}` } });
    tenants.push(id);
    return id;
  }

  async function user() {
    const id = randomUUID();
    await db().user.create({
      data: {
        id,
        email: `${id}@linked-customer-apply.invalid`,
        name: 'Ana Aplica',
        hashedPassword: 'not-a-login-hash',
      },
    });
    users.push(id);
    return id;
  }

  async function member(userId: string, tenantId: string, grants: string[][]) {
    const roleId = randomUUID();
    await db().role.create({
      data: { id: roleId, tenantId, name: `Linked apply ${roleId}` },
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
    ['read', 'Customer'],
    ['update', 'Customer'],
    ['read', 'CustomerPhone'],
  ];

  /** A customer with money fields that must never move (S8). */
  async function customer(
    tenantId: string,
    data: Record<string, unknown> = {},
  ) {
    return db().customer.create({
      data: {
        tenantId,
        firstName: 'Roberto',
        lastName: 'Pérez',
        phoneCountryCode: '52',
        phone: '5512345678',
        email: `roberto-${randomUUID().slice(0, 8)}@mail.mx`,
        isTrusted: true,
        creditEnabled: true,
        creditLimitCents: 50000,
        creditDays: 30,
        creditNote: 'Buen pagador',
        storeCreditBalanceCents: 1200,
        ...data,
      },
    });
  }

  async function link(
    actor: string,
    refs: Array<{ tenantId: string; id: string }>,
  ) {
    const group = await db().customerLinkGroup.create({
      data: { createdById: actor },
    });
    for (const r of refs) {
      await db().customerLinkMember.create({
        data: {
          groupId: group.id,
          tenantId: r.tenantId,
          customerId: r.id,
          origin: 'LINK',
          linkedById: actor,
        },
      });
    }
    return group.id;
  }

  /** Session Centro + Norte, both linked, the person with FULL in both. */
  async function world(target: Record<string, unknown> = {}) {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    await member(actor, centro, FULL);
    await member(actor, norte, FULL);
    const src = await customer(centro, {
      firstName: 'Roberto',
      comments: 'Nota de Centro',
      businessName: 'Roberto SA',
    });
    const dst = await customer(norte, {
      firstName: 'Beto',
      comments: 'Nota de Norte',
      businessName: null,
      isTrusted: false,
      creditLimitCents: 1000,
      storeCreditBalanceCents: 300,
      ...target,
    });
    const groupId = await link(actor, [
      { tenantId: centro, id: src.id },
      { tenantId: norte, id: dst.id },
    ]);
    return { actor, centro, norte, src, dst, groupId };
  }

  const apply = (
    actor: string,
    tenantId: string,
    customerId: string,
    input: ApplyInput,
  ) => applier.apply(actor, tenantId, customerId, input);

  const moneyOf = (id: string) =>
    db().customer.findUniqueOrThrow({
      where: { id },
      select: {
        isTrusted: true,
        creditEnabled: true,
        creditLimitCents: true,
        creditDays: true,
        creditNote: true,
        storeCreditBalanceCents: true,
      },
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

  it('preview shows the own value there (sameAsSource false); apply with excludeChanges writes only the included keys; money untouched; APPLY audit row', async () => {
    const w = await world();
    const moneyBefore = await moneyOf(w.dst.id);

    const preview = await previewer.preview(w.actor, w.centro, w.src.id, [
      'firstName',
      'comments',
      'businessName',
    ]);
    expect(preview.groupId).toBe(w.groupId);
    expect(preview.source.values).toEqual({
      firstName: 'Roberto',
      comments: 'Nota de Centro',
      businessName: 'Roberto SA',
    });
    const norte = preview.branches[0] as Extract<
      PreviewBranch,
      { access: 'EDIT' | 'READ' }
    >;
    expect(norte).toMatchObject({
      tenantId: w.norte,
      access: 'EDIT',
      customerId: w.dst.id,
      fields: {
        firstName: { value: 'Beto', sameAsSource: false },
        comments: { value: 'Nota de Norte', sameAsSource: false },
        businessName: { value: null, sameAsSource: false },
      },
    });
    // Preview is read-only.
    expect(
      await db().customer.findUniqueOrThrow({ where: { id: w.dst.id } }),
    ).toMatchObject({ firstName: 'Beto', comments: 'Nota de Norte' });

    const out = await apply(w.actor, w.centro, w.src.id, {
      changes: ['firstName', 'comments', 'businessName'],
      targets: [
        { tenantId: w.norte, token: norte.token, excludeChanges: ['comments'] },
      ],
    });
    expect(out.results).toEqual([
      {
        tenantId: w.norte,
        status: 'APPLIED',
        applied: ['firstName', 'businessName'],
        excluded: ['comments'],
      },
    ]);
    const after = await db().customer.findUniqueOrThrow({
      where: { id: w.dst.id },
    });
    expect(after).toMatchObject({
      firstName: 'Roberto',
      businessName: 'Roberto SA',
      comments: 'Nota de Norte',
    });
    expect(await moneyOf(w.dst.id)).toEqual(moneyBefore);
    // The source is never written.
    expect(
      await db().customer.findUniqueOrThrow({ where: { id: w.src.id } }),
    ).toMatchObject({ firstName: 'Roberto', comments: 'Nota de Centro' });

    const events = await db().customerLinkEvent.findMany({
      where: { actorId: w.actor, op: 'APPLY' },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      groupId: w.groupId,
      sourceTenantId: w.centro,
      targetTenantId: w.norte,
      sourceCustomerId: w.src.id,
      targetCustomerId: w.dst.id,
      fields: ['firstName', 'businessName'],
      excludedKeys: ['comments'],
      warnings: [],
      status: 'APPLIED',
      reason: null,
      code: null,
    });
  });

  it('a stale token → SKIPPED CONFLICT and nothing is written there', async () => {
    const w = await world();
    const preview = await previewer.preview(w.actor, w.centro, w.src.id, [
      'firstName',
    ]);
    const token = (preview.branches[0] as { token: string }).token;
    // Someone edits Norte after the preview.
    await db().customer.update({
      where: { id: w.dst.id },
      data: { firstName: 'Alberto' },
    });
    const out = await apply(w.actor, w.centro, w.src.id, {
      changes: ['firstName'],
      targets: [{ tenantId: w.norte, token }],
    });
    expect(out.results).toEqual([
      {
        tenantId: w.norte,
        status: 'SKIPPED',
        reason: 'CONFLICT',
        fields: { firstName: { value: 'Alberto' } },
      },
    ]);
    expect(
      (await db().customer.findUniqueOrThrow({ where: { id: w.dst.id } }))
        .firstName,
    ).toBe('Alberto');
    const events = await db().customerLinkEvent.findMany({
      where: { actorId: w.actor, op: 'APPLY' },
    });
    expect(events.map((e) => [e.status, e.reason])).toEqual([
      ['SKIPPED', 'CONFLICT'],
    ]);
  });

  it('addAddress / addPet add copies there (as the person); a second apply is UNCHANGED', async () => {
    const w = await world();
    const addr = await db().customerAddress.create({
      data: {
        tenantId: w.centro,
        customerId: w.src.id,
        street: 'Calle Uno',
        zipCode: '01000',
        label: 'Casa',
      },
    });
    const firu = await db().customerPet.create({
      data: {
        tenantId: w.centro,
        customerId: w.src.id,
        name: 'Firulais',
        nameKey: 'firulais',
        species: 'DOG',
        breed: 'Mestizo',
        createdVia: 'POS',
      },
    });
    const keys = [`addAddress:${addr.id}`, `addPet:${firu.id}`];
    const first = await apply(w.actor, w.centro, w.src.id, {
      changes: keys,
      targets: [{ tenantId: w.norte }],
    });
    expect(first.results[0]).toMatchObject({ status: 'APPLIED' });
    const there = await db().customer.findUniqueOrThrow({
      where: { id: w.dst.id },
      include: { addresses: true, pets: true },
    });
    expect(there.addresses).toHaveLength(1);
    expect(there.addresses[0]).toMatchObject({
      tenantId: w.norte,
      street: 'Calle Uno',
      zipCode: '01000',
      label: 'Casa',
    });
    expect(there.addresses[0].id).not.toBe(addr.id);
    expect(there.pets).toHaveLength(1);
    expect(there.pets[0]).toMatchObject({
      tenantId: w.norte,
      name: 'Firulais',
      species: 'DOG',
      breed: 'Mestizo',
      status: 'ACTIVE',
    });

    const preview = await previewer.preview(w.actor, w.centro, w.src.id, keys);
    expect(preview.branches[0]).toMatchObject({
      fields: {
        [keys[0]]: { sameAsSource: true },
        [keys[1]]: { sameAsSource: true },
      },
    });
    const again = await apply(w.actor, w.centro, w.src.id, {
      changes: keys,
      targets: [{ tenantId: w.norte }],
    });
    expect(again.results[0]).toEqual({
      tenantId: w.norte,
      status: 'UNCHANGED',
      excluded: [],
    });
    expect(
      await db().customerAddress.count({ where: { customerId: w.dst.id } }),
    ).toBe(1);
    expect(
      await db().customerPet.count({ where: { customerId: w.dst.id } }),
    ).toBe(1);
  });

  it('all or nothing: a key failing there rolls the whole branch back (fields and address included)', async () => {
    const w = await world();
    const addr = await db().customerAddress.create({
      data: { tenantId: w.centro, customerId: w.src.id, street: 'Calle Dos' },
    });
    // A legacy pet the pet route refuses (birth date in the future).
    const bad = await db().customerPet.create({
      data: {
        tenantId: w.centro,
        customerId: w.src.id,
        name: 'Futuro',
        nameKey: 'futuro',
        species: 'CAT',
        birthDate: new Date('2999-01-01T00:00:00.000Z'),
        birthDatePrecision: 'EXACT',
        createdVia: 'POS',
      },
    });
    const out = await apply(w.actor, w.centro, w.src.id, {
      changes: [
        'firstName',
        'comments',
        `addAddress:${addr.id}`,
        `addPet:${bad.id}`,
      ],
      targets: [{ tenantId: w.norte }],
    });
    expect(out.results[0]).toMatchObject({
      tenantId: w.norte,
      status: 'SKIPPED',
      reason: 'VALIDATION',
    });
    const there = await db().customer.findUniqueOrThrow({
      where: { id: w.dst.id },
      include: { addresses: true, pets: true },
    });
    expect(there).toMatchObject({
      firstName: 'Beto',
      comments: 'Nota de Norte',
    });
    expect(there.addresses).toEqual([]);
    expect(there.pets).toEqual([]);
    const events = await db().customerLinkEvent.findMany({
      where: { actorId: w.actor, op: 'APPLY' },
    });
    expect(events.map((e) => [e.status, e.reason])).toEqual([
      ['SKIPPED', 'VALIDATION'],
    ]);
  });

  it('phone / email / archive: writes, warns POSSIBLE_DUPLICATE_THERE for another customer there, and never touches money', async () => {
    const w = await world({ phone: '5599999999' });
    const moneyBefore = await moneyOf(w.dst.id);
    // Another (unlinked) customer of Norte already has Centro's phone.
    await customer(w.norte, { firstName: 'Otro', phone: '5512345678' });
    const out = await apply(w.actor, w.centro, w.src.id, {
      changes: ['phone', 'email', 'preferredPaymentMethod', 'archiveCustomer'],
      targets: [{ tenantId: w.norte }],
    });
    expect(out.results[0]).toMatchObject({
      status: 'APPLIED',
      warnings: ['POSSIBLE_DUPLICATE_THERE'],
    });
    const after = await db().customer.findUniqueOrThrow({
      where: { id: w.dst.id },
    });
    expect(after).toMatchObject({
      phoneCountryCode: '52',
      phone: '5512345678',
      email: w.src.email,
      archivedBy: w.actor,
    });
    expect(after.archivedAt).not.toBeNull();
    expect(await moneyOf(w.dst.id)).toEqual(moneyBefore);

    const back = await apply(w.actor, w.centro, w.src.id, {
      changes: ['restoreCustomer'],
      targets: [{ tenantId: w.norte }],
    });
    expect(back.results[0]).toMatchObject({ status: 'APPLIED' });
    expect(
      (await db().customer.findUniqueOrThrow({ where: { id: w.dst.id } }))
        .archivedAt,
    ).toBeNull();
  });

  it('per-target permissions: without update:Customer there → SKIPPED NO_PERMISSION; NONE shows name and branch only', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const sur = await tenant('Sur');
    await member(actor, centro, FULL);
    await member(actor, sur, [['create', 'Customer']]);
    const src = await customer(centro);
    const dst = await customer(sur, { firstName: 'Rob' });
    await link(actor, [
      { tenantId: centro, id: src.id },
      { tenantId: sur, id: dst.id },
    ]);
    const preview = await previewer.preview(actor, centro, src.id, [
      'firstName',
    ]);
    expect(preview.branches).toEqual([
      {
        tenantId: sur,
        name: 'Sur',
        access: 'NONE',
        customerId: null,
        customerName: 'Rob Pérez',
        skipReason: 'NO_PERMISSION',
      },
    ]);
    const out = await apply(actor, centro, src.id, {
      changes: ['firstName'],
      targets: [{ tenantId: sur }],
    });
    expect(out.results).toEqual([
      { tenantId: sur, status: 'SKIPPED', reason: 'NO_PERMISSION' },
    ]);
    expect(
      (await db().customer.findUniqueOrThrow({ where: { id: dst.id } }))
        .firstName,
    ).toBe('Rob');
  });
});
