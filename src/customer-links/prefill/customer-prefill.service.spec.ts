/**
 * linked-customers / T6 (S5, S7, S8, doc 76 §5.3) — `GET
 * /customers/:id/linked/:tenantId/prefill` («Traer sus datos»): the linked
 * customer of another branch field by field (§6.1 scalar keys), its
 * addresses and its ACTIVE pets, so the person picks what to bring. Real
 * `BranchAuthority` + CASL over an in-memory membership table:
 *   - 404 like GET /customers/:id when the session customer does not exist;
 *   - 404 CUSTOMER_NOT_LINKED without a real group or without a member in
 *     :tenantId (the session branch itself included);
 *   - 403 without membership / an active branch / read:Customer there;
 *   - phone value only with read:CustomerPhone THERE, else {redacted:true};
 *   - never credit, store credit, isTrusted, archive or sales (S8).
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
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
  LINKED_CUSTOMER_FIELDS,
  type LinkedCustomerRow,
} from '../linked-read/linked-customer-fields';
import { CUSTOMER_NOT_LINKED } from '../unlink/customer-not-linked';
import type {
  CustomerPrefillRepository,
  PrefillAddress,
  PrefillMembership,
  PrefillPet,
} from './customer-prefill.repository';
import { CustomerPrefill } from './customer-prefill.service';

const FIXTURE: Fixture = {
  tenants: [
    { id: 't-centro', name: 'Centro', isActive: true },
    { id: 't-norte', name: 'Norte', isActive: true },
    { id: 't-sur', name: 'Sur', isActive: true },
    { id: 't-vacia', name: 'Vacía', isActive: true },
    { id: 't-cerrada', name: 'Cerrada', isActive: false },
    { id: 't-ajena', name: 'Ajena', isActive: true },
  ],
  memberships: [
    // Session branch: no phone here (only THERE matters for prefill).
    { userId: 'u1', tenantId: 't-centro', grants: [['update', 'Customer']] },
    {
      userId: 'u1',
      tenantId: 't-norte',
      grants: [
        ['read', 'Customer'],
        ['read', 'CustomerPhone'],
      ],
    },
    // Sur: read, but no phone there.
    { userId: 'u1', tenantId: 't-sur', grants: [['read', 'Customer']] },
    // Vacía: member without read:Customer.
    { userId: 'u1', tenantId: 't-vacia', grants: [['update', 'Customer']] },
    { userId: 'u1', tenantId: 't-cerrada', grants: [['read', 'Customer']] },
  ],
};

const ROW: LinkedCustomerRow = {
  id: 'c-norte',
  firstName: 'Roberto',
  lastName: 'Pérez',
  phoneCountryCode: '52',
  phone: '5512345678',
  email: 'roberto@otro.mx',
  businessName: 'Roberto SA',
  rfc: 'PEPR800101AAA',
  fiscalRegime: '612',
  fiscalZipCode: '64000',
  billingStreet: 'Juárez',
  billingExteriorNumber: '10',
  billingInteriorNumber: null,
  billingZipCode: '64000',
  billingNeighborhood: 'Centro',
  billingMunicipality: 'Monterrey',
  billingCity: 'Monterrey',
  billingState: 'Nuevo León',
  comments: 'Prefiere entregas en la tarde',
  globalPriceListId: 'pl-1',
  preferredPaymentMethod: 'CASH',
  archivedAt: null,
};

const ADDRESS: PrefillAddress = {
  id: 'a-1',
  street: 'Hidalgo',
  exteriorNumber: '5',
  interiorNumber: null,
  zipCode: '64000',
  neighborhood: 'Centro',
  municipality: 'Monterrey',
  city: 'Monterrey',
  state: 'Nuevo León',
  visualReferences: 'Portón verde',
  carrierPhone: null,
  label: 'Casa',
  latitude: 25.67,
  longitude: -100.31,
};

const PET: PrefillPet = {
  id: 'p-1',
  name: 'Firulais',
  species: 'DOG',
  speciesOther: null,
  breed: 'Mestizo',
  size: 'MEDIUM',
  birthDate: '2020-05-01',
  birthDatePrecision: 'MONTH',
  allergies: null,
  notes: 'Muerde',
};

const MEMBERS: PrefillMembership = {
  groupId: 'g-1',
  members: [
    { tenantId: 't-centro', customerId: 'c-centro' },
    { tenantId: 't-norte', customerId: 'c-norte' },
    { tenantId: 't-sur', customerId: 'c-sur' },
    { tenantId: 't-vacia', customerId: 'c-vacia' },
    { tenantId: 't-cerrada', customerId: 'c-cerrada' },
    { tenantId: 't-ajena', customerId: 'c-ajena' },
  ],
};

interface RepoOptions {
  exists?: boolean;
  membership?: PrefillMembership | null;
  snapshotMissing?: boolean;
}

function fakeRepo(options: RepoOptions = {}) {
  return {
    customerExists: jest.fn(() => Promise.resolve(options.exists ?? true)),
    membership: jest.fn(() =>
      Promise.resolve(
        options.membership === undefined ? MEMBERS : options.membership,
      ),
    ),
    snapshot: jest.fn((tenantId: string, customerId: string) =>
      Promise.resolve(
        options.snapshotMissing
          ? null
          : customerSnapshot(tenantId, { ...ROW, id: customerId }),
      ),
    ),
    addresses: jest.fn(() => Promise.resolve([ADDRESS])),
    pets: jest.fn(() => Promise.resolve([PET])),
  };
}

function service(repo: ReturnType<typeof fakeRepo>) {
  const db = fakeMembershipDb(FIXTURE) as unknown as PrismaService;
  return new CustomerPrefill(
    repo as unknown as CustomerPrefillRepository,
    new BranchAuthority(db, new CaslAbilityFactory(db)),
  );
}

async function errorOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
}

const codeOf = (e: unknown) =>
  (
    (e as NotFoundException).getResponse() as {
      code?: string;
    }
  ).code;

describe('CustomerPrefill (linked-customers T6, S5, S7, S8, doc 76 §5.3)', () => {
  it('returns every §6.1 scalar key as {value}, the addresses and the active pets of the linked customer there', async () => {
    const repo = fakeRepo();

    const view = await service(repo).prefill(
      'u1',
      't-centro',
      'c-centro',
      't-norte',
    );

    expect(Object.keys(view.fields)).toEqual([...LINKED_CUSTOMER_FIELDS]);
    expect(view.fields).toEqual({
      firstName: { value: 'Roberto' },
      lastName: { value: 'Pérez' },
      phone: { value: { phoneCountryCode: '52', phone: '5512345678' } },
      email: { value: 'roberto@otro.mx' },
      businessName: { value: 'Roberto SA' },
      rfc: { value: 'PEPR800101AAA' },
      fiscalRegime: { value: '612' },
      fiscalZipCode: { value: '64000' },
      billingAddress: {
        value: {
          billingStreet: 'Juárez',
          billingExteriorNumber: '10',
          billingInteriorNumber: null,
          billingZipCode: '64000',
          billingNeighborhood: 'Centro',
          billingMunicipality: 'Monterrey',
          billingCity: 'Monterrey',
          billingState: 'Nuevo León',
        },
      },
      comments: { value: 'Prefiere entregas en la tarde' },
      globalPriceListId: { value: 'pl-1' },
      preferredPaymentMethod: { value: 'CASH' },
    });
    expect(view.addresses).toEqual([ADDRESS]);
    expect(view.pets).toEqual([PET]);
    expect(Object.keys(view).sort()).toEqual(['addresses', 'fields', 'pets']);
    // Explicit tenant on every read of the other branch.
    expect(repo.customerExists).toHaveBeenCalledWith('t-centro', 'c-centro');
    expect(repo.membership).toHaveBeenCalledWith('t-centro', 'c-centro');
    expect(repo.snapshot).toHaveBeenCalledWith('t-norte', 'c-norte');
    expect(repo.addresses).toHaveBeenCalledWith('t-norte', 'c-norte');
    expect(repo.pets).toHaveBeenCalledWith('t-norte', 'c-norte');
  });

  it('never carries money, isTrusted, archive or sales (S8)', async () => {
    const view = await service(fakeRepo()).prefill(
      'u1',
      't-centro',
      'c-centro',
      't-norte',
    );
    const json = JSON.stringify(view);
    for (const forbidden of [
      'credit',
      'Credit',
      'isTrusted',
      'archived',
      'archivedAt',
      'sales',
      'storeCredit',
    ]) {
      expect(json).not.toContain(forbidden);
    }
  });

  it('redacts the phone without read:CustomerPhone in that branch (the session branch does not matter)', async () => {
    const view = await service(fakeRepo()).prefill(
      'u1',
      't-centro',
      'c-centro',
      't-sur',
    );

    expect(view.fields.phone).toEqual({ redacted: true });
    expect(JSON.stringify(view)).not.toContain('5512345678');
    expect(view.fields.email).toEqual({ value: 'roberto@otro.mx' });
  });

  it('a missing phone with read:CustomerPhone is {value: null}', async () => {
    const repo = fakeRepo();
    repo.snapshot.mockResolvedValueOnce(
      customerSnapshot('t-norte', {
        ...ROW,
        phone: null,
        phoneCountryCode: null,
      }),
    );

    const view = await service(repo).prefill(
      'u1',
      't-centro',
      'c-centro',
      't-norte',
    );

    expect(view.fields.phone).toEqual({ value: null });
  });

  it('answers the customer-detail 404 when the session customer does not exist', async () => {
    const repo = fakeRepo({ exists: false });

    await expect(
      service(repo).prefill('u1', 't-centro', 'c-x', 't-norte'),
    ).rejects.toBeInstanceOf(EntityNotFoundError);
    expect(repo.membership).not.toHaveBeenCalled();
  });

  it.each([
    ['no group', null],
    [
      'a group of one',
      {
        groupId: 'g-1',
        members: [{ tenantId: 't-centro', customerId: 'c-centro' }],
      },
    ],
  ])('404 CUSTOMER_NOT_LINKED with %s', async (_label, membership) => {
    const repo = fakeRepo({ membership });

    const e = await errorOf(
      service(repo).prefill('u1', 't-centro', 'c-centro', 't-norte'),
    );

    expect(e).toBeInstanceOf(NotFoundException);
    expect(codeOf(e)).toBe(CUSTOMER_NOT_LINKED);
    expect(repo.snapshot).not.toHaveBeenCalled();
  });

  it.each([
    ['a branch without a member in the group', 't-otra'],
    ['the session branch itself', 't-centro'],
  ])('404 CUSTOMER_NOT_LINKED for %s', async (_label, tenantId) => {
    const repo = fakeRepo({
      membership: {
        groupId: 'g-1',
        members: MEMBERS.members.slice(0, 2),
      },
    });

    const e = await errorOf(
      service(repo).prefill('u1', 't-centro', 'c-centro', tenantId),
    );

    expect(codeOf(e)).toBe(CUSTOMER_NOT_LINKED);
    expect(repo.snapshot).not.toHaveBeenCalled();
  });

  it.each([
    ['not a member', 't-ajena'],
    ['an inactive branch', 't-cerrada'],
    ['no read:Customer there', 't-vacia'],
  ])('403 when %s (nothing of that branch is read)', async (_l, tenantId) => {
    const repo = fakeRepo();

    await expect(
      service(repo).prefill('u1', 't-centro', 'c-centro', tenantId),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.snapshot).not.toHaveBeenCalled();
    expect(repo.addresses).not.toHaveBeenCalled();
    expect(repo.pets).not.toHaveBeenCalled();
  });

  it('404 CUSTOMER_NOT_LINKED when the linked customer vanished meanwhile', async () => {
    const e = await errorOf(
      service(fakeRepo({ snapshotMissing: true })).prefill(
        'u1',
        't-centro',
        'c-centro',
        't-norte',
      ),
    );

    expect(codeOf(e)).toBe(CUSTOMER_NOT_LINKED);
  });
});
