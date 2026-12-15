/**
 * linked-customers / T3 (S3, S4, S8, doc 76 §4.1) — CustomerLinkCopies with
 * every collaborator mocked: reasons per target, include groups (what is
 * copied and what never is), onDuplicate ASK / LINK / CREATE (ambiguity,
 * DISTINCT rows), idempotency, the race → ALREADY_LINKED with cleanup, the
 * audit rows, and that the create runs as the person in the target.
 */
import { Prisma } from '@prisma/client';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { CustomerPetValidationError } from '../../customer-pets/domain/customer-pet-error';
import { CustomerLinkCopies } from './customer-link-copies.service';
import {
  AlreadyLinkedError,
  GroupConflictError,
} from './customer-link-copy.store';
import type {
  CustomerCopyTarget,
  DuplicateCandidate,
  SourceCustomer,
} from './customer-copy.types';

const ACTOR = 'user-ana';

function sourceCustomer(over: Partial<SourceCustomer> = {}): SourceCustomer {
  return {
    tenantId: 'centro',
    id: 'c-src',
    firstName: 'Roberto',
    lastName: 'Pérez',
    phoneCountryCode: '52',
    phone: '5512345678',
    email: 'roberto@mail.mx',
    comments: 'Nota',
    globalPriceListId: 'gpl-1',
    preferredPaymentMethod: 'CARD',
    businessName: null,
    fiscalZipCode: null,
    rfc: null,
    fiscalRegime: null,
    billingStreet: null,
    billingExteriorNumber: null,
    billingInteriorNumber: null,
    billingZipCode: null,
    billingNeighborhood: null,
    billingMunicipality: null,
    billingCity: null,
    billingState: null,
    addresses: [
      {
        id: 'a-1',
        street: 'Calle 1',
        exteriorNumber: null,
        interiorNumber: null,
        zipCode: null,
        neighborhood: null,
        municipality: null,
        city: null,
        state: null,
        visualReferences: null,
        carrierPhone: null,
        label: null,
        latitude: null,
        longitude: null,
      },
    ],
    pets: [
      {
        id: 'p-1',
        name: 'Firulais',
        species: 'DOG',
        speciesOther: null,
        breed: null,
        size: null,
        birthDate: null,
        birthDatePrecision: null,
        allergies: null,
        notes: null,
      },
    ],
    ...over,
  };
}

const ability = (grants: string[]) => ({
  can: (action: string, subject: string) =>
    grants.includes(`${action}:${subject}`),
});

const FULL = ['create:Customer', 'read:Customer', 'update:Customer'];

function setup() {
  const store = {
    loadSource: jest.fn().mockResolvedValue(sourceCustomer()),
    // move-user-customer / T8 — no source archived by a move.
    movedSource: jest.fn().mockResolvedValue(null),
    findGroup: jest.fn().mockResolvedValue(null),
    findDuplicates: jest.fn().mockResolvedValue([]),
    finishCopyInTx: jest
      .fn()
      .mockResolvedValue({ groupId: 'g-1', eventId: 'e-1' }),
    linkExistingInTx: jest
      .fn()
      .mockResolvedValue({ groupId: 'g-1', eventId: 'e-1' }),
    recordEvent: jest.fn().mockResolvedValue(undefined),
  };
  const grantsBy: Record<
    string,
    string[] | 'NOT_A_MEMBER' | 'TENANT_INACTIVE'
  > = { centro: FULL, norte: FULL, sur: FULL };
  const authority = {
    abilityIn: jest.fn((_user: string, tenantId: string) => {
      const g = grantsBy[tenantId];
      return Promise.resolve(ability(typeof g === 'string' || !g ? [] : g));
    }),
    accessIn: jest.fn((_user: string, tenantId: string) => {
      const g = grantsBy[tenantId] ?? 'NOT_A_MEMBER';
      return Promise.resolve(
        typeof g === 'string'
          ? { kind: g }
          : { kind: 'OK', ability: ability(g) },
      );
    }),
  };
  const scopes: Array<{ tenantId: string; userId: string; step: string }> = [];
  let current = { tenantId: '', userId: '' };
  const runner = {
    runAsUser: jest.fn(
      async (tenantId: string, userId: string, fn: () => Promise<unknown>) => {
        const prev = current;
        current = { tenantId, userId };
        try {
          return await fn();
        } finally {
          current = prev;
        }
      },
    ),
  };
  const tenantPrisma = {
    runInTransaction: jest.fn((fn: () => Promise<unknown>) => fn()),
  };
  let n = 0;
  const customers = {
    create: jest.fn(() => {
      scopes.push({ ...current, step: 'create' });
      n += 1;
      return Promise.resolve({ id: `copy-${n}` });
    }),
    remove: jest.fn(() => {
      scopes.push({ ...current, step: 'remove' });
      return Promise.resolve();
    }),
  };
  const pets = {
    create: jest.fn(() => {
      scopes.push({ ...current, step: 'pet' });
      return Promise.resolve({ id: 'pet-copy', warnings: [] });
    }),
  };
  store.finishCopyInTx.mockImplementation(() => {
    scopes.push({ ...current, step: 'link' });
    return Promise.resolve({ groupId: 'g-1', eventId: 'e-1' });
  });
  const service = new CustomerLinkCopies(
    store as never,
    authority as never,
    runner as never,
    tenantPrisma as never,
    customers as never,
    pets as never,
  );
  const copy = (targets: CustomerCopyTarget[]) =>
    service.copy({
      actorId: ACTOR,
      sourceTenantId: 'centro',
      sourceCustomerId: 'c-src',
      targets,
    });
  return {
    store,
    grantsBy,
    authority,
    runner,
    tenantPrisma,
    customers,
    pets,
    service,
    scopes,
    copy,
  };
}

const candidate = (
  id: string,
  over: Partial<DuplicateCandidate> = {},
): DuplicateCandidate => ({
  customerId: id,
  customerName: `Cliente ${id}`,
  matchedBy: ['PHONE'],
  groupId: null,
  ...over,
});

describe('CustomerLinkCopies — per-target reasons', () => {
  it.each(['NOT_A_MEMBER', 'TENANT_INACTIVE'] as const)(
    '%s skips and audits, creating nothing',
    async (kind) => {
      const t = setup();
      t.grantsBy.norte = kind;
      const out = await t.copy([{ tenantId: 'norte' }]);
      expect(out!.results).toEqual([
        { tenantId: 'norte', status: 'SKIPPED', reason: kind },
      ]);
      expect(t.customers.create).not.toHaveBeenCalled();
      expect(t.store.recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'SKIPPED',
          reason: kind,
          sourceTenantId: 'centro',
          targetTenantId: 'norte',
          sourceCustomerId: 'c-src',
          targetCustomerId: null,
        }),
      );
    },
  );

  it('NO_PERMISSION without create:Customer there', async () => {
    const t = setup();
    t.grantsBy.norte = ['read:Customer', 'update:Customer'];
    const out = await t.copy([{ tenantId: 'norte' }]);
    expect(out!.results[0]).toEqual({
      tenantId: 'norte',
      status: 'SKIPPED',
      reason: 'NO_PERMISSION',
    });
    expect(t.customers.create).not.toHaveBeenCalled();
  });

  it('NO_PERMISSION when pets are copied without the pet create permission (update:Customer) there', async () => {
    const t = setup();
    t.grantsBy.norte = ['create:Customer', 'read:Customer'];
    const out = await t.copy([{ tenantId: 'norte' }]);
    expect(out!.results[0]).toMatchObject({ reason: 'NO_PERMISSION' });
  });

  it('without update:Customer the copy goes through when pets are not copied, or the source has none', async () => {
    const t = setup();
    t.grantsBy.norte = ['create:Customer'];
    t.grantsBy.sur = ['create:Customer'];
    const first = await t.copy([
      { tenantId: 'norte', include: { pets: false } },
    ]);
    expect(first!.results[0]).toMatchObject({ status: 'CREATED' });
    t.store.loadSource.mockResolvedValue(sourceCustomer({ pets: [] }));
    const second = await t.copy([{ tenantId: 'sur' }]);
    expect(second!.results[0]).toMatchObject({ status: 'CREATED' });
    expect(t.pets.create).not.toHaveBeenCalled();
  });

  it('ALREADY_LINKED when the group has a member there (customerId only with read:Customer) — idempotent retry', async () => {
    const t = setup();
    t.store.findGroup.mockResolvedValue({
      groupId: 'g-1',
      members: [
        { tenantId: 'centro', customerId: 'c-src' },
        { tenantId: 'norte', customerId: 'c-n' },
        { tenantId: 'sur', customerId: 'c-s' },
      ],
    });
    t.grantsBy.sur = ['create:Customer', 'update:Customer'];
    const out = await t.copy([{ tenantId: 'norte' }, { tenantId: 'sur' }]);
    expect(out).toEqual({
      groupId: 'g-1',
      results: [
        {
          tenantId: 'norte',
          status: 'SKIPPED',
          reason: 'ALREADY_LINKED',
          customerId: 'c-n',
        },
        {
          tenantId: 'sur',
          status: 'SKIPPED',
          reason: 'ALREADY_LINKED',
          customerId: null,
        },
      ],
    });
    expect(t.customers.create).not.toHaveBeenCalled();
    expect(t.store.findDuplicates).not.toHaveBeenCalled();
    expect(t.store.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'ALREADY_LINKED',
        targetCustomerId: 'c-s',
        groupId: 'g-1',
      }),
    );
  });

  it('returns null when the source is not in the session branch', async () => {
    const t = setup();
    t.store.loadSource.mockResolvedValue(null);
    expect(await t.copy([{ tenantId: 'norte' }])).toBeNull();
  });

  it('one target failing never stops the others', async () => {
    const t = setup();
    t.grantsBy.norte = 'NOT_A_MEMBER';
    t.customers.create.mockRejectedValueOnce(new Error('db down'));
    t.grantsBy.oeste = FULL;
    const out = await t.copy([
      { tenantId: 'norte' },
      { tenantId: 'sur' },
      { tenantId: 'oeste' },
    ]);
    expect(out!.results.map((r) => r.status)).toEqual([
      'SKIPPED',
      'FAILED',
      'CREATED',
    ]);
    expect(out!.results[1]).toEqual({
      tenantId: 'sur',
      status: 'FAILED',
      reason: 'UNEXPECTED',
    });
    expect(t.store.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        targetTenantId: 'sur',
        status: 'FAILED',
        reason: 'UNEXPECTED',
      }),
    );
  });
});

describe('CustomerLinkCopies — create and link', () => {
  it('creates through the normal create path as the person in the target, pets through the pet path, then links in a second transaction', async () => {
    const t = setup();
    const out = await t.copy([{ tenantId: 'norte' }]);
    expect(out!.results).toEqual([
      { tenantId: 'norte', status: 'CREATED', customerId: 'copy-1' },
    ]);
    expect(t.scopes).toEqual([
      { tenantId: 'norte', userId: ACTOR, step: 'create' },
      { tenantId: 'norte', userId: ACTOR, step: 'pet' },
      { tenantId: 'norte', userId: ACTOR, step: 'link' },
    ]);
    expect(t.tenantPrisma.runInTransaction).toHaveBeenCalledTimes(1);
    expect(t.pets.create).toHaveBeenCalledWith(
      'copy-1',
      { name: 'Firulais', species: 'DOG' },
      'POS',
    );
    expect(t.store.finishCopyInTx).toHaveBeenCalledWith({
      actorId: ACTOR,
      source: { tenantId: 'centro', id: 'c-src' },
      targetTenantId: 'norte',
      targetCustomerId: 'copy-1',
      preferredPaymentMethod: null,
      distinctFrom: [],
      fields: expect.arrayContaining([
        'firstName',
        'addAddress:a-1',
        'addPet:p-1',
      ]) as unknown,
    });
    expect(out!.groupId).toBeNull();
  });

  it('default include: data, fiscal, notes, addresses, pets — never commercial, credit, store credit nor isTrusted (S8)', async () => {
    const t = setup();
    t.store.loadSource.mockResolvedValue({
      ...sourceCustomer(),
      creditEnabled: true,
      creditLimitCents: 100,
      storeCreditBalanceCents: 500,
      isTrusted: true,
      archivedAt: new Date(),
    } as unknown as SourceCustomer);
    await t.copy([{ tenantId: 'norte' }]);
    const [dto] = t.customers.create.mock.calls[0] as unknown as [
      Record<string, unknown>,
    ];
    expect(dto).toEqual({
      firstName: 'Roberto',
      lastName: 'Pérez',
      phoneCountryCode: '52',
      phone: '5512345678',
      email: 'roberto@mail.mx',
      comments: 'Nota',
      addresses: [{ street: 'Calle 1' }],
    });
  });

  it('commercial: price list in the create, payment method in the link step', async () => {
    const t = setup();
    await t.copy([{ tenantId: 'norte', include: { commercial: true } }]);
    const [dto] = t.customers.create.mock.calls[0] as unknown as [
      Record<string, unknown>,
    ];
    expect(dto.globalPriceListId).toBe('gpl-1');
    expect(t.store.finishCopyInTx).toHaveBeenCalledWith(
      expect.objectContaining({ preferredPaymentMethod: 'CARD' }),
    );
  });

  it('every group off copies only the first name, no pets', async () => {
    const t = setup();
    await t.copy([
      {
        tenantId: 'norte',
        include: {
          data: false,
          fiscal: false,
          commercial: false,
          notes: false,
          addresses: false,
          pets: false,
        },
      },
    ]);
    expect(t.customers.create).toHaveBeenCalledWith({ firstName: 'Roberto' });
    expect(t.pets.create).not.toHaveBeenCalled();
    expect(t.store.findDuplicates).not.toHaveBeenCalled();
  });

  it('reports the real group id after the copy', async () => {
    const t = setup();
    t.store.findGroup.mockResolvedValueOnce(null).mockResolvedValue({
      groupId: 'g-1',
      members: [
        { tenantId: 'centro', customerId: 'c-src' },
        { tenantId: 'norte', customerId: 'copy-1' },
      ],
    });
    const out = await t.copy([{ tenantId: 'norte' }]);
    expect(out!.groupId).toBe('g-1');
  });

  it('race: the link step finds the branch taken → the fresh copy is deleted as the person and ALREADY_LINKED', async () => {
    const t = setup();
    t.store.finishCopyInTx.mockRejectedValue(new AlreadyLinkedError('c-won'));
    const out = await t.copy([{ tenantId: 'norte' }]);
    expect(out!.results[0]).toEqual({
      tenantId: 'norte',
      status: 'SKIPPED',
      reason: 'ALREADY_LINKED',
      customerId: 'c-won',
    });
    expect(t.customers.remove).toHaveBeenCalledWith('copy-1');
    expect(t.scopes).toContainEqual({
      tenantId: 'norte',
      userId: ACTOR,
      step: 'remove',
    });
    expect(t.store.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'ALREADY_LINKED',
        targetCustomerId: 'c-won',
      }),
    );
  });

  it('race: a unique violation on the link rows re-reads the group → ALREADY_LINKED, copy deleted', async () => {
    const t = setup();
    t.store.finishCopyInTx.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique', {
        code: 'P2002',
        clientVersion: 'x',
        meta: { modelName: 'CustomerLinkMember' },
      }),
    );
    t.store.findGroup.mockResolvedValueOnce(null).mockResolvedValue({
      groupId: 'g-1',
      members: [
        { tenantId: 'centro', customerId: 'c-src' },
        { tenantId: 'norte', customerId: 'c-other' },
      ],
    });
    const out = await t.copy([{ tenantId: 'norte' }]);
    expect(out!.results[0]).toEqual({
      tenantId: 'norte',
      status: 'SKIPPED',
      reason: 'ALREADY_LINKED',
      customerId: 'c-other',
    });
    expect(t.customers.remove).toHaveBeenCalledWith('copy-1');
  });

  it('a pet the target refuses deletes the copy and answers VALIDATION', async () => {
    const t = setup();
    t.pets.create.mockRejectedValue(
      new CustomerPetValidationError([
        { field: 'name', rule: 'maxLength', message: 'too long' },
      ]),
    );
    const out = await t.copy([{ tenantId: 'norte' }]);
    expect(out!.results[0]).toMatchObject({
      status: 'SKIPPED',
      reason: 'VALIDATION',
      code: 'VALIDATION_ERROR',
    });
    expect(t.customers.remove).toHaveBeenCalledWith('copy-1');
    expect(t.store.finishCopyInTx).not.toHaveBeenCalled();
  });

  it('a link failure that is not a race deletes the copy and answers FAILED', async () => {
    const t = setup();
    t.store.finishCopyInTx.mockRejectedValue(new Error('boom'));
    const out = await t.copy([{ tenantId: 'norte' }]);
    expect(out!.results[0]).toEqual({
      tenantId: 'norte',
      status: 'FAILED',
      reason: 'UNEXPECTED',
    });
    expect(t.customers.remove).toHaveBeenCalledWith('copy-1');
  });

  it('a source that does not fit POST /customers answers VALIDATION without creating', async () => {
    const t = setup();
    t.store.loadSource.mockResolvedValue(
      sourceCustomer({ comments: 'x'.repeat(2001) }),
    );
    const out = await t.copy([{ tenantId: 'norte' }]);
    expect(out!.results[0]).toMatchObject({
      status: 'SKIPPED',
      reason: 'VALIDATION',
      code: 'VALIDATION_ERROR',
    });
    expect(t.customers.create).not.toHaveBeenCalled();
  });

  it('a domain error of the create answers VALIDATION with its code', async () => {
    const t = setup();
    t.customers.create.mockRejectedValue(
      new InvalidArgumentError('bad', 'SOMETHING'),
    );
    const out = await t.copy([{ tenantId: 'norte' }]);
    expect(out!.results[0]).toMatchObject({
      reason: 'VALIDATION',
      code: 'SOMETHING',
    });
    expect(t.customers.remove).not.toHaveBeenCalled();
  });
});

describe('CustomerLinkCopies — onDuplicate', () => {
  it('searches the target by the source phone / e-mail, excluding the source group', async () => {
    const t = setup();
    t.store.findGroup.mockResolvedValue({
      groupId: 'g-9',
      members: [
        { tenantId: 'centro', customerId: 'c-src' },
        { tenantId: 'sur', customerId: 'c-s' },
      ],
    });
    await t.copy([{ tenantId: 'norte' }]);
    expect(t.store.findDuplicates).toHaveBeenCalledWith(
      'norte',
      { tenantId: 'centro', id: 'c-src' },
      expect.objectContaining({
        email: 'roberto@mail.mx',
        phonePairs: expect.arrayContaining([
          { phoneCountryCode: '521', phone: '5512345678' },
        ]) as unknown,
      }),
      'g-9',
    );
  });

  it('ASK (default): SKIPPED POSSIBLE_DUPLICATE with candidates; customerId only with read:Customer', async () => {
    const t = setup();
    t.store.findDuplicates.mockResolvedValue([
      candidate('d-1', { matchedBy: ['PHONE', 'EMAIL'] }),
    ]);
    t.grantsBy.sur = ['create:Customer', 'update:Customer'];
    const out = await t.copy([{ tenantId: 'norte' }, { tenantId: 'sur' }]);
    expect(out!.results).toEqual([
      {
        tenantId: 'norte',
        status: 'SKIPPED',
        reason: 'POSSIBLE_DUPLICATE',
        candidates: [
          {
            customerId: 'd-1',
            customerName: 'Cliente d-1',
            matchedBy: ['PHONE', 'EMAIL'],
          },
        ],
      },
      {
        tenantId: 'sur',
        status: 'SKIPPED',
        reason: 'POSSIBLE_DUPLICATE',
        candidates: [
          {
            customerId: null,
            customerName: 'Cliente d-1',
            matchedBy: ['PHONE', 'EMAIL'],
          },
        ],
      },
    ]);
    expect(t.customers.create).not.toHaveBeenCalled();
    expect(t.store.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'POSSIBLE_DUPLICATE' }),
    );
  });

  it('LINK with exactly one candidate links to it (LINKED), creates nothing', async () => {
    const t = setup();
    t.store.findDuplicates.mockResolvedValue([candidate('d-1')]);
    const out = await t.copy([{ tenantId: 'norte', onDuplicate: 'LINK' }]);
    expect(out!.results).toEqual([
      { tenantId: 'norte', status: 'LINKED', customerId: 'd-1' },
    ]);
    expect(t.customers.create).not.toHaveBeenCalled();
    expect(t.store.linkExistingInTx).toHaveBeenCalledWith({
      actorId: ACTOR,
      source: { tenantId: 'centro', id: 'c-src' },
      targetTenantId: 'norte',
      targetCustomerId: 'd-1',
    });
    expect(t.runner.runAsUser).toHaveBeenCalledWith(
      'norte',
      ACTOR,
      expect.any(Function),
    );
  });

  it('LINK without update:Customer in the session branch: SKIPPED NO_PERMISSION, nothing linked nor created (doc 76 §4.1, §5.2)', async () => {
    const t = setup();
    t.grantsBy.centro = ['create:Customer', 'read:Customer'];
    t.store.findDuplicates.mockResolvedValue([candidate('d-1')]);
    const out = await t.copy([{ tenantId: 'norte', onDuplicate: 'LINK' }]);
    expect(out!.results).toEqual([
      { tenantId: 'norte', status: 'SKIPPED', reason: 'NO_PERMISSION' },
    ]);
    expect(t.authority.abilityIn).toHaveBeenCalledWith(ACTOR, 'centro');
    expect(t.store.linkExistingInTx).not.toHaveBeenCalled();
    expect(t.customers.create).not.toHaveBeenCalled();
    expect(t.store.finishCopyInTx).not.toHaveBeenCalled();
    expect(t.store.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'SKIPPED',
        reason: 'NO_PERMISSION',
        targetTenantId: 'norte',
      }),
    );
  });

  it('LINK with update:Customer in the session branch links; the session ability is read once per request', async () => {
    const t = setup();
    t.store.findDuplicates.mockResolvedValue([candidate('d-1')]);
    const out = await t.service.copyItems(ACTOR, 'centro', [
      {
        sourceCustomerId: 'c-src',
        targets: [
          { tenantId: 'norte', onDuplicate: 'LINK' },
          { tenantId: 'sur', onDuplicate: 'LINK' },
        ],
      },
      {
        sourceCustomerId: 'c-src',
        targets: [{ tenantId: 'norte', onDuplicate: 'LINK' }],
      },
    ]);
    expect(out.items.flatMap((i) => i.results.map((r) => r.status))).toEqual([
      'LINKED',
      'LINKED',
      'LINKED',
    ]);
    expect(t.store.linkExistingInTx).toHaveBeenCalledTimes(3);
    expect(t.authority.abilityIn).toHaveBeenCalledTimes(1);
    expect(t.authority.abilityIn).toHaveBeenCalledWith(ACTOR, 'centro');
  });

  it('ASK, CREATE, LINK without candidates and LINK ambiguity never need update:Customer in the session branch', async () => {
    const t = setup();
    t.grantsBy.centro = ['read:Customer'];
    t.store.findDuplicates.mockResolvedValueOnce([candidate('d-1')]);
    const ask = await t.copy([{ tenantId: 'norte' }]);
    expect(ask!.results[0]).toMatchObject({ reason: 'POSSIBLE_DUPLICATE' });

    t.store.findDuplicates.mockResolvedValueOnce([candidate('d-1')]);
    const create = await t.copy([{ tenantId: 'norte', onDuplicate: 'CREATE' }]);
    expect(create!.results[0]).toMatchObject({ status: 'CREATED' });

    t.store.findDuplicates.mockResolvedValueOnce([]);
    const none = await t.copy([{ tenantId: 'sur', onDuplicate: 'LINK' }]);
    expect(none!.results[0]).toMatchObject({ status: 'CREATED' });

    t.store.findDuplicates.mockResolvedValueOnce([
      candidate('d-1'),
      candidate('d-2'),
    ]);
    const many = await t.copy([{ tenantId: 'norte', onDuplicate: 'LINK' }]);
    expect(many!.results[0]).toMatchObject({ reason: 'AMBIGUOUS_DUPLICATE' });

    expect(t.authority.abilityIn).not.toHaveBeenCalled();
  });

  it('LINK hides the linked id without read:Customer there', async () => {
    const t = setup();
    t.grantsBy.norte = ['create:Customer', 'update:Customer'];
    t.store.findDuplicates.mockResolvedValue([candidate('d-1')]);
    const out = await t.copy([{ tenantId: 'norte', onDuplicate: 'LINK' }]);
    expect(out!.results[0]).toEqual({
      tenantId: 'norte',
      status: 'LINKED',
      customerId: null,
    });
  });

  it('LINK with several candidates: SKIPPED AMBIGUOUS_DUPLICATE', async () => {
    const t = setup();
    t.store.findDuplicates.mockResolvedValue([
      candidate('d-1'),
      candidate('d-2', { matchedBy: ['EMAIL'] }),
    ]);
    const out = await t.copy([{ tenantId: 'norte', onDuplicate: 'LINK' }]);
    expect(out!.results[0]).toMatchObject({
      tenantId: 'norte',
      status: 'SKIPPED',
      reason: 'AMBIGUOUS_DUPLICATE',
    });
    expect(t.store.linkExistingInTx).not.toHaveBeenCalled();
    expect(t.customers.create).not.toHaveBeenCalled();
  });

  it('LINK without candidates creates a copy', async () => {
    const t = setup();
    const out = await t.copy([{ tenantId: 'norte', onDuplicate: 'LINK' }]);
    expect(out!.results[0]).toMatchObject({ status: 'CREATED' });
  });

  it('LINK into a group that already has the source branch: VALIDATION GROUP_CONFLICT', async () => {
    const t = setup();
    t.store.findDuplicates.mockResolvedValue([candidate('d-1')]);
    t.store.linkExistingInTx.mockRejectedValue(new GroupConflictError());
    const out = await t.copy([{ tenantId: 'norte', onDuplicate: 'LINK' }]);
    expect(out!.results[0]).toMatchObject({
      status: 'SKIPPED',
      reason: 'VALIDATION',
      code: 'GROUP_CONFLICT',
    });
  });

  it('LINK race: the branch got linked meanwhile → ALREADY_LINKED', async () => {
    const t = setup();
    t.store.findDuplicates.mockResolvedValue([candidate('d-1')]);
    t.store.linkExistingInTx.mockRejectedValue(new AlreadyLinkedError('c-x'));
    const out = await t.copy([{ tenantId: 'norte', onDuplicate: 'LINK' }]);
    expect(out!.results[0]).toEqual({
      tenantId: 'norte',
      status: 'SKIPPED',
      reason: 'ALREADY_LINKED',
      customerId: 'c-x',
    });
  });

  it('CREATE creates anyway and stores a DISTINCT decision per candidate', async () => {
    const t = setup();
    t.store.findDuplicates.mockResolvedValue([
      candidate('d-1'),
      candidate('d-2', { matchedBy: ['EMAIL'] }),
    ]);
    const out = await t.copy([{ tenantId: 'norte', onDuplicate: 'CREATE' }]);
    expect(out!.results[0]).toEqual({
      tenantId: 'norte',
      status: 'CREATED',
      customerId: 'copy-1',
    });
    expect(t.store.finishCopyInTx).toHaveBeenCalledWith(
      expect.objectContaining({
        distinctFrom: [
          { customerId: 'd-1', matchedBy: ['PHONE'] },
          { customerId: 'd-2', matchedBy: ['EMAIL'] },
        ],
      }),
    );
  });

  it('data not included: nothing to match, just create', async () => {
    const t = setup();
    t.store.findDuplicates.mockResolvedValue([candidate('d-1')]);
    const out = await t.copy([{ tenantId: 'norte', include: { data: false } }]);
    expect(t.store.findDuplicates).not.toHaveBeenCalled();
    expect(out!.results[0]).toMatchObject({ status: 'CREATED' });
  });
});

describe('CustomerLinkCopies.copyItems', () => {
  it('validates every item before any copy and reports NOT_FOUND per item', async () => {
    const t = setup();
    await expect(
      t.service.copyItems(ACTOR, 'centro', [
        { sourceCustomerId: 'a', targets: [{ tenantId: 'norte' }] },
        { sourceCustomerId: 'b', targets: [{ tenantId: 'centro' }] },
      ]),
    ).rejects.toMatchObject({ code: 'LINKED_TARGET_IS_SOURCE' });
    expect(t.store.loadSource).not.toHaveBeenCalled();

    t.store.loadSource
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(sourceCustomer());
    const out = await t.service.copyItems(ACTOR, 'centro', [
      { sourceCustomerId: 'missing', targets: [{ tenantId: 'norte' }] },
      { sourceCustomerId: 'c-src', targets: [{ tenantId: 'norte' }] },
    ]);
    expect(out.items[0]).toEqual({
      sourceCustomerId: 'missing',
      groupId: null,
      results: [],
      error: 'NOT_FOUND',
    });
    expect(out.items[1]).toMatchObject({
      sourceCustomerId: 'c-src',
      results: [{ tenantId: 'norte', status: 'CREATED' }],
    });
  });

  it('a source archived by a move → 409 CUSTOMER_MOVED before anything is read or copied (move-user-customer T8)', async () => {
    const t = setup();
    t.store.movedSource.mockResolvedValue({
      tenantId: 'norte',
      name: 'Norte',
      customerId: 'c-norte',
    });
    await expect(
      t.service.copyItems(ACTOR, 'centro', [
        { sourceCustomerId: 'c-ok', targets: [{ tenantId: 'sur' }] },
        { sourceCustomerId: 'c-moved', targets: [{ tenantId: 'sur' }] },
      ]),
    ).rejects.toMatchObject({
      status: 409,
      response: {
        error: 'CUSTOMER_MOVED',
        movedTo: { tenantId: 'norte', name: 'Norte', customerId: 'c-norte' },
      },
    });
    expect(t.store.movedSource).toHaveBeenCalledWith('centro', [
      'c-ok',
      'c-moved',
    ]);
    expect(t.store.loadSource).not.toHaveBeenCalled();
    expect(t.customers.create).not.toHaveBeenCalled();
  });
});
