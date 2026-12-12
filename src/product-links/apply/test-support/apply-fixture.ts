/**
 * linked-products / T5 — shared offline fixture of the preview / apply specs:
 * memberships per branch (real BranchAuthority + CASL factory over the
 * in-memory membership table) and a fake LinkedProductsRepository.
 */
import { CaslAbilityFactory } from '../../../auth/authorization/casl-ability.factory';
import type { PrismaService } from '../../../shared/prisma/prisma.service';
import { BranchAuthority } from '../../branch-authority';
import type { LinkedProductsRepository } from '../../linked-read/linked-products.repository';
import type { LinkedProductSnapshot } from '../../linked-read/linked-snapshot';
import {
  fakeMembershipDb,
  type Fixture,
} from '../../test-support/fake-membership-db';
import { KEY_1, LIST_MAYOREO, snapshot, variant } from './snapshot-fixture';

const EDIT: Array<[string, string]> = [
  ['read', 'Product'],
  ['update', 'Product'],
];

export const FIXTURE: Fixture = {
  tenants: [
    { id: 't-centro', name: 'Centro', isActive: true },
    { id: 't-norte', name: 'Norte', isActive: true },
    { id: 't-este', name: 'Este', isActive: true },
    { id: 't-sur', name: 'Sur', isActive: true },
    { id: 't-oeste', name: 'Oeste', isActive: true },
    { id: 't-ajena', name: 'Ajena', isActive: true },
    { id: 't-cerrada', name: 'Cerrada', isActive: false },
    { id: 't-libre', name: 'Libre', isActive: true },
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
      // T6 — delete:Product (removeVariant, like DELETE …/variants/:id).
      grants: [...EDIT, ['read', 'ProductCost'], ['delete', 'Product']],
    },
    // Edit without reading cost (nor delete) there.
    { userId: 'u1', tenantId: 't-este', grants: EDIT },
    // Read only.
    { userId: 'u1', tenantId: 't-sur', grants: [['read', 'Product']] },
    // Member without product permissions.
    { userId: 'u1', tenantId: 't-oeste', grants: [] },
    { userId: 'u1', tenantId: 't-cerrada', grants: EDIT },
    // A branch outside the group.
    { userId: 'u1', tenantId: 't-libre', grants: EDIT },
    // u2: no cost reading in the session branch.
    { userId: 'u2', tenantId: 't-centro', grants: [['read', 'Product']] },
    {
      userId: 'u2',
      tenantId: 't-norte',
      grants: [...EDIT, ['read', 'ProductCost']],
    },
    // T7 — u3: per-key permissions that differ from read / update.
    { userId: 'u3', tenantId: 't-centro', grants: [['read', 'Product']] },
    // Read + delete, no update: removeVariant only.
    {
      userId: 'u3',
      tenantId: 't-norte',
      grants: [
        ['read', 'Product'],
        ['delete', 'Product'],
      ],
    },
    // Update without read:Product there.
    { userId: 'u3', tenantId: 't-este', grants: [['update', 'Product']] },
    { userId: 'u3', tenantId: 't-sur', grants: [['read', 'Product']] },
  ],
};

export const GROUP = 'g-1';

export const MEMBERS = [
  { tenantId: 't-centro', productId: 'p-centro', name: 'Centro' },
  { tenantId: 't-norte', productId: 'p-norte', name: 'Norte' },
  { tenantId: 't-este', productId: 'p-este', name: 'Este' },
  { tenantId: 't-sur', productId: 'p-sur', name: 'Sur' },
  { tenantId: 't-oeste', productId: 'p-oeste', name: 'Oeste' },
  { tenantId: 't-ajena', productId: 'p-ajena', name: 'Ajena' },
  { tenantId: 't-cerrada', productId: 'p-cerrada', name: 'Cerrada' },
];

/** Source (Centro) and targets; Norte has its own price, Este no variant. */
export function snapshots(): Record<string, LinkedProductSnapshot> {
  const withVariant = (
    tenantId: string,
    over: Partial<LinkedProductSnapshot['fields']> = {},
    linked = true,
  ) => {
    const s = snapshot(tenantId, `p-${tenantId.slice(2)}`, over);
    s.hasVariants = true;
    s.variants = [
      variant(
        `v-${tenantId}`,
        linked ? KEY_1 : null,
        { sku: `RES-${tenantId}`, priceCents: 900, purchaseCost: 300 },
        { [LIST_MAYOREO]: { priceCents: 800, tiers: [] } },
      ),
    ];
    return s;
  };
  return {
    't-centro': withVariant('t-centro'),
    't-norte': withVariant('t-norte', { priceCents: 12000 }),
    't-este': withVariant('t-este', {}, false),
    't-sur': withVariant('t-sur', { name: 'Croquetas Sur' }),
    't-oeste': withVariant('t-oeste'),
    't-ajena': withVariant('t-ajena'),
    't-cerrada': withVariant('t-cerrada'),
  };
}

export interface RepoOptions {
  exists?: boolean;
  groupId?: string | null;
  members?: typeof MEMBERS;
  snapshots?: Record<string, LinkedProductSnapshot>;
}

export function fakeRepo(options: RepoOptions = {}) {
  const snaps = options.snapshots ?? snapshots();
  return {
    snaps,
    productExists: jest.fn(() => Promise.resolve(options.exists ?? true)),
    groupOf: jest.fn(() =>
      Promise.resolve(options.groupId === undefined ? GROUP : options.groupId),
    ),
    members: jest.fn(() => Promise.resolve(options.members ?? MEMBERS)),
    snapshot: jest.fn((tenantId: string) =>
      Promise.resolve(
        snaps[tenantId] ? structuredClone(snaps[tenantId]) : null,
      ),
    ),
  };
}

export function authority(): BranchAuthority {
  const db = fakeMembershipDb(FIXTURE) as unknown as PrismaService;
  return new BranchAuthority(db, new CaslAbilityFactory(db));
}

export const asRepo = (repo: ReturnType<typeof fakeRepo>) =>
  repo as unknown as LinkedProductsRepository;
