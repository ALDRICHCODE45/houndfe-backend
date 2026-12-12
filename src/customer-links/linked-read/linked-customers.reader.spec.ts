/**
 * linked-customers / T2 (S3, S5, S8, doc 76 §3.3) — `GET
 * /customers/:id/linked`: per linked branch, `access` from the person's
 * membership + permissions IN THAT branch (real `BranchAuthority` and CASL
 * factory over an in-memory membership table). NONE shows the customer's
 * name and the branch, nothing else (S5 «Nombre y sucursal, nada más»);
 * READ / EDIT add differingFields / differingValues (phone only with
 * read:CustomerPhone in both branches); decisions are always listed, the
 * other customer's id only with read:Customer there.
 */
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { BranchAuthority } from '../../product-links/branch-authority';
import {
  fakeMembershipDb,
  type Fixture,
} from '../../product-links/test-support/fake-membership-db';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import {
  customerSnapshot,
  type LinkedCustomerRow,
  type LinkedCustomerSnapshot,
} from './linked-customer-fields';
import { LinkedCustomersReader } from './linked-customers.reader';
import type {
  LinkedCustomerDecisionRow,
  LinkedCustomerMember,
  LinkedCustomersRepository,
} from './linked-customers.repository';

const FIXTURE: Fixture = {
  tenants: [
    { id: 't-centro', name: 'Centro', isActive: true },
    { id: 't-norte', name: 'Norte', isActive: true },
    { id: 't-sur', name: 'Sur', isActive: true },
    { id: 't-ajena', name: 'Ajena', isActive: true },
    { id: 't-cerrada', name: 'Cerrada', isActive: false },
    { id: 't-vacia', name: 'Vacía', isActive: true },
  ],
  memberships: [
    {
      userId: 'u1',
      tenantId: 't-centro',
      grants: [
        ['read', 'Customer'],
        ['read', 'CustomerPhone'],
      ],
    },
    {
      userId: 'u1',
      tenantId: 't-norte',
      grants: [
        ['read', 'Customer'],
        ['update', 'Customer'],
        ['read', 'CustomerPhone'],
      ],
    },
    // Sur: read, but no phone there.
    { userId: 'u1', tenantId: 't-sur', grants: [['read', 'Customer']] },
    { userId: 'u1', tenantId: 't-cerrada', grants: [['read', 'Customer']] },
    // Vacía: member without read:Customer.
    { userId: 'u1', tenantId: 't-vacia', grants: [['update', 'Product']] },
    // u2: no phone in the session branch.
    { userId: 'u2', tenantId: 't-centro', grants: [['read', 'Customer']] },
    {
      userId: 'u2',
      tenantId: 't-norte',
      grants: [
        ['read', 'Customer'],
        ['read', 'CustomerPhone'],
      ],
    },
  ],
};

const GROUP = 'g-1';

const ROW: LinkedCustomerRow = {
  id: 'c-centro',
  firstName: 'Roberto',
  lastName: 'Pérez',
  phoneCountryCode: '52',
  phone: '5512345678',
  email: 'roberto@mail.mx',
  businessName: null,
  rfc: null,
  fiscalRegime: null,
  fiscalZipCode: null,
  billingStreet: null,
  billingExteriorNumber: null,
  billingInteriorNumber: null,
  billingZipCode: null,
  billingNeighborhood: null,
  billingMunicipality: null,
  billingCity: null,
  billingState: null,
  comments: null,
  globalPriceListId: null,
  preferredPaymentMethod: null,
  archivedAt: null,
};

const snap = (
  tenantId: string,
  customerId: string,
  over: Partial<LinkedCustomerRow> = {},
): LinkedCustomerSnapshot =>
  customerSnapshot(tenantId, { ...ROW, id: customerId, ...over });

const member = (
  tenantId: string,
  branchName: string,
  customerName = 'Roberto Pérez',
): LinkedCustomerMember => ({
  tenantId,
  customerId: `c-${tenantId.slice(2)}`,
  branchName,
  customerName,
});

const ALL_MEMBERS = [
  member('t-centro', 'Centro'),
  member('t-sur', 'Sur'),
  member('t-norte', 'Norte'),
  member('t-ajena', 'Ajena', 'Roberto P. Ajeno'),
  member('t-cerrada', 'Cerrada'),
  member('t-vacia', 'Vacía', 'Beto Vacía'),
];

interface RepoOptions {
  source?: LinkedCustomerSnapshot | null;
  groupId?: string | null;
  members?: LinkedCustomerMember[];
  decisions?: LinkedCustomerDecisionRow[];
}

function fakeRepo(options: RepoOptions = {}) {
  const snapshots: Record<string, LinkedCustomerSnapshot> = {
    't-centro':
      options.source === undefined
        ? snap('t-centro', 'c-centro')
        : (options.source as LinkedCustomerSnapshot),
    't-norte': snap('t-norte', 'c-norte', {
      email: 'roberto@otro.mx',
      phone: '5599999999',
    }),
    't-sur': snap('t-sur', 'c-sur', {
      archivedAt: new Date('2026-12-01T00:00:00Z'),
      phone: '5588888888',
      comments: 'Cliente de Sur',
    }),
    't-cerrada': snap('t-cerrada', 'c-cerrada', { email: 'x@y.mx' }),
    't-vacia': snap('t-vacia', 'c-vacia', { email: 'x@y.mx' }),
    't-ajena': snap('t-ajena', 'c-ajena', { email: 'x@y.mx' }),
  };
  return {
    snapshot: jest.fn((tenantId: string) =>
      Promise.resolve(
        tenantId === 't-centro' && options.source === null
          ? null
          : (snapshots[tenantId] ?? null),
      ),
    ),
    groupOf: jest.fn(() =>
      Promise.resolve(options.groupId === undefined ? GROUP : options.groupId),
    ),
    members: jest.fn(() => Promise.resolve(options.members ?? ALL_MEMBERS)),
    decisions: jest.fn(() => Promise.resolve(options.decisions ?? [])),
  };
}

function reader(repo: ReturnType<typeof fakeRepo>) {
  const db = fakeMembershipDb(FIXTURE) as unknown as PrismaService;
  return new LinkedCustomersReader(
    repo as unknown as LinkedCustomersRepository,
    new BranchAuthority(db, new CaslAbilityFactory(db)),
  );
}

describe('LinkedCustomersReader (linked-customers T2, S3, S5, S8)', () => {
  it('answers the customer-detail 404 for a customer outside the session branch', async () => {
    const repo = fakeRepo({ source: null });

    await expect(
      reader(repo).read('u1', 't-centro', 'c-other'),
    ).rejects.toBeInstanceOf(EntityNotFoundError);
    expect(repo.snapshot).toHaveBeenCalledWith('t-centro', 'c-other');
    expect(repo.groupOf).not.toHaveBeenCalled();
    expect(repo.decisions).not.toHaveBeenCalled();
  });

  it('reads an archived session customer like an active one', async () => {
    const repo = fakeRepo({
      source: snap('t-centro', 'c-centro', {
        archivedAt: new Date('2026-12-01T00:00:00Z'),
      }),
      groupId: null,
    });

    await expect(
      reader(repo).read('u1', 't-centro', 'c-centro'),
    ).resolves.toEqual({ groupId: null, branches: [], decisions: [] });
  });

  it('returns no branches for an unlinked customer', async () => {
    const repo = fakeRepo({ groupId: null });
    await expect(
      reader(repo).read('u1', 't-centro', 'c-centro'),
    ).resolves.toEqual({ groupId: null, branches: [], decisions: [] });
    expect(repo.members).not.toHaveBeenCalled();
  });

  it('reads a group left with one member as unlinked', async () => {
    const repo = fakeRepo({ members: [member('t-centro', 'Centro')] });
    await expect(
      reader(repo).read('u1', 't-centro', 'c-centro'),
    ).resolves.toEqual({ groupId: null, branches: [], decisions: [] });
  });

  it('computes EDIT / READ / NONE per branch, sorted by branch name', async () => {
    const repo = fakeRepo();

    const result = await reader(repo).read('u1', 't-centro', 'c-centro');

    expect(result.groupId).toBe(GROUP);
    expect(result.branches.map((b) => [b.name, b.access])).toEqual([
      ['Ajena', 'NONE'], // not a member
      ['Cerrada', 'NONE'], // inactive branch
      ['Norte', 'EDIT'],
      ['Sur', 'READ'],
      ['Vacía', 'NONE'], // member without read:Customer
    ]);
  });

  it('NONE shows exactly the customer name and the branch, and reads nothing there (S5)', async () => {
    const repo = fakeRepo();

    const { branches } = await reader(repo).read('u1', 't-centro', 'c-centro');

    const byName = Object.fromEntries(branches.map((b) => [b.name, b]));
    expect(byName['Ajena']).toStrictEqual({
      tenantId: 't-ajena',
      name: 'Ajena',
      access: 'NONE',
      customerId: null,
      customerName: 'Roberto P. Ajeno',
      archived: null,
    });
    expect(byName['Cerrada']).toStrictEqual({
      tenantId: 't-cerrada',
      name: 'Cerrada',
      access: 'NONE',
      customerId: null,
      customerName: 'Roberto Pérez',
      archived: null,
    });
    expect(byName['Vacía']).toStrictEqual({
      tenantId: 't-vacia',
      name: 'Vacía',
      access: 'NONE',
      customerId: null,
      customerName: 'Beto Vacía',
      archived: null,
    });
    const read = repo.snapshot.mock.calls.map(([tenantId]) => tenantId);
    for (const t of ['t-ajena', 't-cerrada', 't-vacia'])
      expect(read).not.toContain(t);
  });

  it('READ / EDIT carry id, name, archived and the differing fields / values; phone with read:CustomerPhone in both', async () => {
    const { branches } = await reader(fakeRepo()).read(
      'u1',
      't-centro',
      'c-centro',
    );
    const byName = Object.fromEntries(branches.map((b) => [b.name, b]));

    // Norte: phone readable in Centro AND Norte → compared and shown.
    expect(byName['Norte']).toStrictEqual({
      tenantId: 't-norte',
      name: 'Norte',
      access: 'EDIT',
      customerId: 'c-norte',
      customerName: 'Roberto Pérez',
      archived: false,
      differingFields: ['phone', 'email'],
      differingValues: {
        phone: { phoneCountryCode: '52', phone: '5599999999' },
        email: 'roberto@otro.mx',
      },
    });
    // Sur: no read:CustomerPhone there → phone omitted.
    expect(byName['Sur']).toStrictEqual({
      tenantId: 't-sur',
      name: 'Sur',
      access: 'READ',
      customerId: 'c-sur',
      customerName: 'Roberto Pérez',
      archived: true,
      differingFields: ['comments'],
      differingValues: { comments: 'Cliente de Sur' },
    });
  });

  it('omits phone when the session branch lacks read:CustomerPhone', async () => {
    const repo = fakeRepo({
      members: [member('t-centro', 'Centro'), member('t-norte', 'Norte')],
    });

    const { branches } = await reader(repo).read('u2', 't-centro', 'c-centro');

    expect(branches).toHaveLength(1);
    expect(branches[0]).toMatchObject({
      access: 'READ',
      differingFields: ['email'],
      differingValues: { email: 'roberto@otro.mx' },
    });
  });

  it('never returns money, isTrusted or sales data (S8)', async () => {
    const result = await reader(fakeRepo()).read('u1', 't-centro', 'c-centro');
    const json = JSON.stringify(result);
    for (const key of [
      'credit',
      'storeCredit',
      'isTrusted',
      'sales',
      'debt',
      'Cents',
    ])
      expect(json).not.toContain(key);
  });

  it('lists the decisions even without a group; the other id only with read:Customer there', async () => {
    const at = new Date('2026-12-10T12:00:00.000Z');
    const decisions: LinkedCustomerDecisionRow[] = [
      {
        id: 'd-norte',
        status: 'DISTINCT',
        matchedBy: ['PHONE'],
        other: {
          tenantId: 't-norte',
          branchName: 'Norte',
          customerId: 'c-n2',
          customerName: 'Roberto Pérez',
        },
        by: { userId: 'u9', name: 'Ana' },
        at,
      },
      {
        id: 'd-vacia',
        status: 'PENDING',
        matchedBy: ['EMAIL', 'PHONE'],
        other: {
          tenantId: 't-vacia',
          branchName: 'Vacía',
          customerId: 'c-v2',
          customerName: 'Roberto P.',
        },
        by: null,
        at,
      },
      {
        id: 'd-ajena',
        status: 'DISTINCT',
        matchedBy: ['EMAIL'],
        other: {
          tenantId: 't-ajena',
          branchName: 'Ajena',
          customerId: 'c-a2',
          customerName: 'Roberta',
        },
        by: null,
        at,
      },
      {
        id: 'd-cerrada',
        status: 'PENDING',
        matchedBy: ['EMAIL'],
        other: {
          tenantId: 't-cerrada',
          branchName: 'Cerrada',
          customerId: 'c-x2',
          customerName: 'Rob',
        },
        by: null,
        at,
      },
    ];
    const repo = fakeRepo({ groupId: null, decisions });

    const result = await reader(repo).read('u1', 't-centro', 'c-centro');

    expect(repo.decisions).toHaveBeenCalledWith('t-centro', 'c-centro');
    expect(result.groupId).toBeNull();
    expect(result.branches).toEqual([]);
    expect(result.decisions).toStrictEqual([
      {
        id: 'd-norte',
        status: 'DISTINCT',
        other: {
          tenantId: 't-norte',
          name: 'Norte',
          customerId: 'c-n2',
          customerName: 'Roberto Pérez',
        },
        matchedBy: ['PHONE'],
        by: { userId: 'u9', name: 'Ana' },
        at: '2026-12-10T12:00:00.000Z',
      },
      {
        id: 'd-vacia',
        status: 'PENDING',
        other: {
          tenantId: 't-vacia',
          name: 'Vacía',
          customerId: null,
          customerName: 'Roberto P.',
        },
        matchedBy: ['EMAIL', 'PHONE'],
        by: null,
        at: '2026-12-10T12:00:00.000Z',
      },
      {
        id: 'd-ajena',
        status: 'DISTINCT',
        other: {
          tenantId: 't-ajena',
          name: 'Ajena',
          customerId: null,
          customerName: 'Roberta',
        },
        matchedBy: ['EMAIL'],
        by: null,
        at: '2026-12-10T12:00:00.000Z',
      },
      {
        id: 'd-cerrada',
        status: 'PENDING',
        other: {
          tenantId: 't-cerrada',
          name: 'Cerrada',
          customerId: null,
          customerName: 'Rob',
        },
        matchedBy: ['EMAIL'],
        by: null,
        at: '2026-12-10T12:00:00.000Z',
      },
    ]);
  });
});
