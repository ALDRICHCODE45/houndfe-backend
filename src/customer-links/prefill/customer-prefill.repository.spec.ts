/**
 * linked-customers / T6 (S7, S8, doc 76 §5.3) — the prefill reads name their
 * tenant explicitly (root client), select no money / isTrusted / sales,
 * list addresses oldest first and ONLY active pets (birthDate as a date).
 */
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { CustomerPrefillRepository } from './customer-prefill.repository';

function fakePrisma() {
  return {
    customer: {
      findFirst: jest.fn<Promise<unknown>, [unknown]>().mockResolvedValue(null),
    },
    customerLinkMember: {
      findUnique: jest
        .fn<Promise<unknown>, [unknown]>()
        .mockResolvedValue(null),
    },
    customerAddress: {
      findMany: jest.fn<Promise<unknown[]>, [unknown]>().mockResolvedValue([]),
    },
    customerPet: {
      findMany: jest.fn<Promise<unknown[]>, [unknown]>().mockResolvedValue([]),
    },
  };
}

const repoOf = (prisma: ReturnType<typeof fakePrisma>) =>
  new CustomerPrefillRepository(prisma as unknown as PrismaService);

type Args = {
  where: Record<string, unknown>;
  select: Record<string, unknown>;
  orderBy?: unknown;
};

const MONEY = [
  'creditEnabled',
  'creditLimitCents',
  'creditDays',
  'creditNote',
  'storeCreditBalanceCents',
  'isTrusted',
  'sales',
];

describe('CustomerPrefillRepository (linked-customers T6)', () => {
  it('customerExists names the session tenant', async () => {
    const prisma = fakePrisma();
    prisma.customer.findFirst.mockResolvedValueOnce({ id: 'c-1' });

    await expect(repoOf(prisma).customerExists('t-1', 'c-1')).resolves.toBe(
      true,
    );
    await expect(repoOf(prisma).customerExists('t-1', 'c-2')).resolves.toBe(
      false,
    );
    expect(prisma.customer.findFirst.mock.calls[0][0]).toMatchObject({
      where: { id: 'c-1', tenantId: 't-1' },
    });
  });

  it('membership reads the group of (tenant, customer) and its members', async () => {
    const prisma = fakePrisma();
    prisma.customerLinkMember.findUnique.mockResolvedValueOnce({
      groupId: 'g-1',
      group: {
        members: [
          { tenantId: 't-1', customerId: 'c-1' },
          { tenantId: 't-2', customerId: 'c-2' },
        ],
      },
    });

    await expect(repoOf(prisma).membership('t-1', 'c-1')).resolves.toEqual({
      groupId: 'g-1',
      members: [
        { tenantId: 't-1', customerId: 'c-1' },
        { tenantId: 't-2', customerId: 'c-2' },
      ],
    });
    expect(prisma.customerLinkMember.findUnique.mock.calls[0][0]).toMatchObject(
      {
        where: { tenantId_customerId: { tenantId: 't-1', customerId: 'c-1' } },
      },
    );
    await expect(repoOf(prisma).membership('t-1', 'c-9')).resolves.toBeNull();
  });

  it('snapshot names the tenant and selects no money', async () => {
    const prisma = fakePrisma();

    await expect(repoOf(prisma).snapshot('t-2', 'c-2')).resolves.toBeNull();
    const args = prisma.customer.findFirst.mock.calls[0][0] as Args;
    expect(args.where).toEqual({ id: 'c-2', tenantId: 't-2' });
    for (const key of MONEY) expect(args.select).not.toHaveProperty(key);
  });

  it('addresses: explicit tenant + customer, oldest first', async () => {
    const prisma = fakePrisma();
    const row = {
      id: 'a-1',
      street: 'Hidalgo',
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
    };
    prisma.customerAddress.findMany.mockResolvedValueOnce([row]);

    await expect(repoOf(prisma).addresses('t-2', 'c-2')).resolves.toEqual([
      row,
    ]);
    const args = prisma.customerAddress.findMany.mock.calls[0][0] as Args;
    expect(args.where).toEqual({ tenantId: 't-2', customerId: 'c-2' });
    expect(args.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
    expect(args.select).toHaveProperty('id', true);
  });

  it('pets: only ACTIVE ones of that tenant, birthDate as YYYY-MM-DD', async () => {
    const prisma = fakePrisma();
    prisma.customerPet.findMany.mockResolvedValueOnce([
      {
        id: 'p-1',
        name: 'Firulais',
        species: 'DOG',
        speciesOther: null,
        breed: null,
        size: null,
        birthDate: new Date('2020-05-01T00:00:00Z'),
        birthDatePrecision: 'MONTH',
        allergies: null,
        notes: null,
      },
      {
        id: 'p-2',
        name: 'Michi',
        species: 'CAT',
        speciesOther: null,
        breed: null,
        size: null,
        birthDate: null,
        birthDatePrecision: null,
        allergies: null,
        notes: null,
      },
    ]);

    const pets = await repoOf(prisma).pets('t-2', 'c-2');

    expect(pets.map((p) => [p.id, p.birthDate])).toEqual([
      ['p-1', '2020-05-01'],
      ['p-2', null],
    ]);
    const args = prisma.customerPet.findMany.mock.calls[0][0] as Args;
    expect(args.where).toEqual({
      tenantId: 't-2',
      customerId: 'c-2',
      status: 'ACTIVE',
    });
    expect(args.select).not.toHaveProperty('status');
    expect(args.select).not.toHaveProperty('archivedAt');
  });
});
