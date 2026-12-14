/**
 * linked-products / T2 (S6, S7, S9, doc 75 §3.3, §9) — `GET
 * /products/:id/linked`: per linked branch, `access` from the person's
 * membership + permissions IN THAT branch (real `BranchAuthority` and CASL
 * factory over an in-memory membership table); `NONE` shows only the branch
 * name and reads nothing from it; READ / EDIT add stock and differingFields.
 */
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import type { ReservedStockIndex } from '../../inventory/infrastructure/backorder-reserved-stock';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { BranchAuthority } from '../branch-authority';
import {
  fakeMembershipDb,
  type Fixture,
} from '../test-support/fake-membership-db';
import type { LinkedProductsRepository } from './linked-products.repository';
import { LinkedProductsReader } from './linked-products.reader';
import type { LinkedProductSnapshot } from './linked-snapshot';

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
        ['read', 'Product'],
        ['read', 'ProductCost'],
      ],
    },
    {
      userId: 'u1',
      tenantId: 't-norte',
      grants: [
        ['read', 'Product'],
        ['update', 'Product'],
        ['read', 'ProductCost'],
      ],
    },
    { userId: 'u1', tenantId: 't-sur', grants: [['read', 'Product']] },
    { userId: 'u1', tenantId: 't-cerrada', grants: [['read', 'Product']] },
    { userId: 'u1', tenantId: 't-vacia', grants: [] },
    // u2: same branches, no cost permission in the session branch.
    { userId: 'u2', tenantId: 't-centro', grants: [['read', 'Product']] },
    {
      userId: 'u2',
      tenantId: 't-norte',
      grants: [
        ['read', 'Product'],
        ['read', 'ProductCost'],
      ],
    },
  ],
};

const GROUP = 'g-1';

function snap(
  tenantId: string,
  productId: string,
  over: Partial<LinkedProductSnapshot['fields']> = {},
): LinkedProductSnapshot {
  return {
    tenantId,
    productId,
    name: `Croquetas ${tenantId}`,
    archived: tenantId === 't-sur',
    hasVariants: false,
    quantity: 7,
    unit: 'UNIDAD',
    soldInBulk: false,
    quantityScale: 1,
    fields: {
      name: 'Croquetas',
      priceCents: 10000,
      purchaseCost: { mode: 'NET', netCents: 1, grossCents: 1 },
      ...over,
    } as LinkedProductSnapshot['fields'],
    priceLists: {},
    variants: [],
  };
}

const NO_RESERVED: ReservedStockIndex = {
  forProduct: () => 0,
  forLine: () => 0,
  deferredForProduct: () => 0,
  deferredForLine: () => 0,
};

interface RepoOptions {
  exists?: boolean;
  groupId?: string | null;
  members?: Array<{ tenantId: string; productId: string; name: string }>;
}

function fakeRepo(options: RepoOptions = {}) {
  const snapshots: Record<string, LinkedProductSnapshot> = {
    't-centro': snap('t-centro', 'p-centro'),
    't-norte': snap('t-norte', 'p-norte', {
      priceCents: 12000,
      purchaseCost: { mode: 'NET', netCents: 2, grossCents: 2 },
    }),
    't-sur': snap('t-sur', 'p-sur', {
      purchaseCost: { mode: 'NET', netCents: 3, grossCents: 3 },
    }),
  };
  const repo = {
    productExists: jest.fn(() => Promise.resolve(options.exists ?? true)),
    groupOf: jest.fn(() =>
      Promise.resolve(options.groupId === undefined ? GROUP : options.groupId),
    ),
    members: jest.fn(() =>
      Promise.resolve(
        options.members ?? [
          { tenantId: 't-centro', productId: 'p-centro', name: 'Centro' },
          { tenantId: 't-sur', productId: 'p-sur', name: 'Sur' },
          { tenantId: 't-norte', productId: 'p-norte', name: 'Norte' },
          { tenantId: 't-ajena', productId: 'p-ajena', name: 'Ajena' },
          { tenantId: 't-cerrada', productId: 'p-cerrada', name: 'Cerrada' },
          { tenantId: 't-vacia', productId: 'p-vacia', name: 'Vacía' },
        ],
      ),
    ),
    snapshot: jest.fn((tenantId: string) =>
      Promise.resolve(snapshots[tenantId] ?? null),
    ),
    reserved: jest.fn(() => Promise.resolve(NO_RESERVED)),
  };
  return repo;
}

function reader(repo: ReturnType<typeof fakeRepo>) {
  const db = fakeMembershipDb(FIXTURE) as unknown as PrismaService;
  return new LinkedProductsReader(
    repo as unknown as LinkedProductsRepository,
    new BranchAuthority(db, new CaslAbilityFactory(db)),
  );
}

const STOCK_7 = {
  stockOnHand: 7,
  availableToSell: 7,
  stockOnHandDisplay: '7',
  availableToSellDisplay: '7',
  displayUnit: null,
  variants: [],
};

describe('LinkedProductsReader (linked-products T2, S6, S7, S9)', () => {
  it('answers the product-detail 404 for a product outside the session branch', async () => {
    const repo = fakeRepo({ exists: false });

    await expect(
      reader(repo).read('u1', 't-centro', 'p-other-tenant'),
    ).rejects.toBeInstanceOf(EntityNotFoundError);
    expect(repo.productExists).toHaveBeenCalledWith(
      't-centro',
      'p-other-tenant',
    );
    expect(repo.groupOf).not.toHaveBeenCalled();
  });

  it('returns no branches for an unlinked product', async () => {
    await expect(
      reader(fakeRepo({ groupId: null })).read('u1', 't-centro', 'p-centro'),
    ).resolves.toEqual({ groupId: null, branches: [] });
  });

  it('reads a group left with one member as unlinked', async () => {
    const repo = fakeRepo({
      members: [
        { tenantId: 't-centro', productId: 'p-centro', name: 'Centro' },
      ],
    });

    await expect(
      reader(repo).read('u1', 't-centro', 'p-centro'),
    ).resolves.toEqual({ groupId: null, branches: [] });
  });

  it('computes EDIT / READ / NONE per branch; NONE shows only the name and reads nothing there', async () => {
    const repo = fakeRepo();

    const result = await reader(repo).read('u1', 't-centro', 'p-centro');

    expect(result.groupId).toBe(GROUP);
    expect(result.branches.map((b) => [b.name, b.access])).toEqual([
      ['Ajena', 'NONE'], // not a member
      ['Cerrada', 'NONE'], // inactive branch
      ['Norte', 'EDIT'],
      ['Sur', 'READ'],
      ['Vacía', 'NONE'], // member without read:Product
    ]);
    for (const none of result.branches.filter((b) => b.access === 'NONE')) {
      expect(none).toEqual({
        tenantId: none.tenantId,
        name: none.name,
        access: 'NONE',
        productId: null,
        productName: null,
        archived: null,
      });
    }
    const readTenants = repo.snapshot.mock.calls.map((c) => c[0]);
    expect(new Set(readTenants)).toEqual(
      new Set(['t-centro', 't-norte', 't-sur']),
    );
    expect(repo.reserved.mock.calls.map((c) => c[0]).sort()).toEqual([
      't-norte',
      't-sur',
    ]);
  });

  it('adds productId, stock and differingFields for READ / EDIT branches', async () => {
    const result = await reader(fakeRepo()).read('u1', 't-centro', 'p-centro');
    const norte = result.branches.find((b) => b.tenantId === 't-norte');
    const sur = result.branches.find((b) => b.tenantId === 't-sur');

    expect(norte).toEqual({
      tenantId: 't-norte',
      name: 'Norte',
      access: 'EDIT',
      productId: 'p-norte',
      productName: 'Croquetas t-norte',
      archived: false,
      stock: STOCK_7,
      // read:ProductCost in Centro AND Norte → cost compared.
      differingFields: ['purchaseCost', 'priceCents'],
      // T8 — Norte's own value of each differing key.
      differingValues: {
        purchaseCost: { mode: 'NET', netCents: 2, grossCents: 2 },
        priceCents: 12000,
      },
    });
    // No read:ProductCost in Sur → the (different) cost is omitted.
    expect(sur).toMatchObject({
      access: 'READ',
      productId: 'p-sur',
      archived: true,
      stock: STOCK_7,
      differingFields: [],
      differingValues: {},
    });
  });

  it('gives NONE branches no differingValues (T8)', async () => {
    const result = await reader(fakeRepo()).read('u1', 't-centro', 'p-centro');

    for (const b of result.branches.filter((x) => x.access === 'NONE')) {
      expect(b).not.toHaveProperty('differingValues');
      expect(b).not.toHaveProperty('differingFields');
    }
  });

  it('omits cost keys when the session branch lacks read:ProductCost', async () => {
    const repo = fakeRepo({
      members: [
        { tenantId: 't-centro', productId: 'p-centro', name: 'Centro' },
        { tenantId: 't-norte', productId: 'p-norte', name: 'Norte' },
      ],
    });

    const result = await reader(repo).read('u2', 't-centro', 'p-centro');

    expect(result.branches).toEqual([
      expect.objectContaining({
        tenantId: 't-norte',
        access: 'READ',
        differingFields: ['priceCents'],
        // T8 — no cost value without read:ProductCost in the session branch.
        differingValues: { priceCents: 12000 },
      }),
    ]);
  });
});
