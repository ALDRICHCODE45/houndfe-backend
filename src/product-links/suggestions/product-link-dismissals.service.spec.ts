/**
 * linked-products / T9 (S9, S13, doc 75 §6.5) — «No son el mismo»:
 * POST outcomes per pair (DISMISSED / ALREADY_DISMISSED / SKIPPED reasons),
 * the unordered pair (A–B = B–A, stored once in canonical order), GET per
 * product of the session branch (the other side redacted without
 * read:Product there) and DELETE (read:Product in both branches).
 * Permissions come from the real BranchAuthority / CASL factory over an
 * in-memory membership table.
 */
import { ForbiddenException } from '@nestjs/common';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { BranchAuthority } from '../branch-authority';
import {
  fakeMembershipDb,
  type Fixture,
} from '../test-support/fake-membership-db';
import { canonicalPair } from './dismissal-pair';
import type {
  CanonicalPair,
  DismissalsStore,
  StoredDismissal,
} from './dismissals.store';
import { ProductLinkDismissals } from './product-link-dismissals.service';

const FIXTURE: Fixture = {
  tenants: [
    { id: 't-centro', name: 'Centro', isActive: true },
    { id: 't-norte', name: 'Norte', isActive: true },
    { id: 't-sur', name: 'Sur', isActive: true },
    { id: 't-cerrada', name: 'Cerrada', isActive: false },
    { id: 't-ajena', name: 'Ajena', isActive: true },
  ],
  memberships: [
    { userId: 'u1', tenantId: 't-centro', grants: [['read', 'Product']] },
    { userId: 'u1', tenantId: 't-norte', grants: [['read', 'Product']] },
    { userId: 'u1', tenantId: 't-sur', grants: [['create', 'Product']] },
    { userId: 'u1', tenantId: 't-cerrada', grants: [['read', 'Product']] },
    { userId: 'u2', tenantId: 't-ajena', grants: [['read', 'Product']] },
  ],
};

const side = (tenantId: string, productId: string) => ({ tenantId, productId });

function setup(products: string[] = ['t-centro/c1', 't-norte/n1', 't-sur/s1']) {
  const db = fakeMembershipDb(FIXTURE) as unknown as PrismaService;
  const authority = new BranchAuthority(db, new CaslAbilityFactory(db));
  const saved = new Map<string, string>();
  const keyOf = (p: CanonicalPair) =>
    `${p.tenantAId}/${p.productAId}|${p.tenantBId}/${p.productBId}`;
  const store = {
    productExists: jest.fn((tenantId: string, productId: string) =>
      Promise.resolve(products.includes(`${tenantId}/${productId}`)),
    ),
    dismiss: jest.fn((pair: CanonicalPair) => {
      const key = keyOf(pair);
      const existing = saved.get(key);
      if (existing) return Promise.resolve({ id: existing, created: false });
      const id = `d-${saved.size + 1}`;
      saved.set(key, id);
      return Promise.resolve({ id, created: true });
    }),
    listForProduct: jest.fn(() => Promise.resolve([])),
    findInvolving: jest.fn(() => Promise.resolve(null)),
    undo: jest.fn(() => Promise.resolve(true)),
  };
  const service = new ProductLinkDismissals(
    authority,
    store as unknown as DismissalsStore,
  );
  return { service, store, saved };
}

describe('canonicalPair', () => {
  it('orders by tenant id (byte order) so A–B = B–A', () => {
    const ab = canonicalPair(side('t-norte', 'n1'), side('t-centro', 'c1'));
    const ba = canonicalPair(side('t-centro', 'c1'), side('t-norte', 'n1'));
    expect(ab).toEqual({
      tenantAId: 't-centro',
      productAId: 'c1',
      tenantBId: 't-norte',
      productBId: 'n1',
    });
    expect(ba).toEqual(ab);
    // byte order, not locale order: 'Z' (0x5a) < 'a' (0x61)
    expect(canonicalPair(side('a', 'x'), side('Z', 'y')).tenantAId).toBe('Z');
  });
});

describe('ProductLinkDismissals.dismiss', () => {
  it('DISMISSED with id; the same pair again (either order) → ALREADY_DISMISSED with that id', async () => {
    const { service, store } = setup();
    const out = await service.dismiss('u1', 't-centro', [
      { a: side('t-centro', 'c1'), b: side('t-norte', 'n1') },
      { a: side('t-norte', 'n1'), b: side('t-centro', 'c1') },
    ]);
    expect(out).toEqual({
      results: [
        { status: 'DISMISSED', id: 'd-1' },
        { status: 'ALREADY_DISMISSED', id: 'd-1' },
      ],
    });
    // stored once, canonical order, with the actor and the session branch
    expect(store.dismiss).toHaveBeenNthCalledWith(
      2,
      {
        tenantAId: 't-centro',
        productAId: 'c1',
        tenantBId: 't-norte',
        productBId: 'n1',
      },
      { actorId: 'u1', sessionTenantId: 't-centro' },
    );
  });

  it.each([
    ['SAME_BRANCH', side('t-centro', 'c1'), side('t-centro', 'c2')],
    ['NOT_A_MEMBER', side('t-centro', 'c1'), side('t-ajena', 'x1')],
    ['NOT_A_MEMBER', side('t-cerrada', 'z1'), side('t-centro', 'c1')],
    ['NO_PERMISSION', side('t-centro', 'c1'), side('t-sur', 's1')],
    ['NOT_FOUND', side('t-centro', 'c1'), side('t-norte', 'missing')],
    ['NOT_FOUND', side('t-centro', 'n1'), side('t-norte', 'c1')],
  ])('SKIPPED %s', async (reason, a, b) => {
    const { service, store } = setup();
    await expect(
      service.dismiss('u1', 't-centro', [{ a, b }]),
    ).resolves.toEqual({ results: [{ status: 'SKIPPED', reason }] });
    expect(store.dismiss).not.toHaveBeenCalled();
  });

  it('T11 — a pair without the session branch → SKIPPED NOT_SESSION_BRANCH, nothing read or written', async () => {
    const { service, store } = setup();
    // u1 may read products in Centro and Norte, but the session is Sur.
    await expect(
      service.dismiss('u1', 't-sur', [
        { a: side('t-centro', 'c1'), b: side('t-norte', 'n1') },
      ]),
    ).resolves.toEqual({
      results: [{ status: 'SKIPPED', reason: 'NOT_SESSION_BRANCH' }],
    });
    expect(store.productExists).not.toHaveBeenCalled();
    expect(store.dismiss).not.toHaveBeenCalled();

    // Either side may be the session branch.
    await expect(
      service.dismiss('u1', 't-norte', [
        { a: side('t-centro', 'c1'), b: side('t-norte', 'n1') },
      ]),
    ).resolves.toEqual({ results: [{ status: 'DISMISSED', id: 'd-1' }] });
  });

  it('checks the product only after the person may read both branches', async () => {
    const { service, store } = setup();
    await service.dismiss('u1', 't-centro', [
      { a: side('t-centro', 'c1'), b: side('t-sur', 's1') },
    ]);
    expect(store.productExists).not.toHaveBeenCalled();
  });

  it('one pair never stops the others', async () => {
    const { service } = setup();
    const out = await service.dismiss('u1', 't-centro', [
      { a: side('t-centro', 'c1'), b: side('t-sur', 's1') },
      { a: side('t-norte', 'n1'), b: side('t-centro', 'c1') },
    ]);
    expect(out.results).toEqual([
      { status: 'SKIPPED', reason: 'NO_PERMISSION' },
      { status: 'DISMISSED', id: 'd-1' },
    ]);
  });
});

describe('ProductLinkDismissals.list', () => {
  const at = new Date('2026-12-12T10:00:00.000Z');

  it('404 for a product that is not of the session branch', async () => {
    const { service, store } = setup();
    await expect(service.list('u1', 't-centro', 'n1')).rejects.toBeInstanceOf(
      EntityNotFoundError,
    );
    expect(store.listForProduct).not.toHaveBeenCalled();
  });

  it('shows the other product only with read:Product there', async () => {
    const { service, store } = setup();
    store.listForProduct.mockResolvedValue([
      {
        id: 'd-1',
        otherTenantId: 't-norte',
        otherTenantName: 'Norte',
        otherProductId: 'n1',
        otherProductName: 'Croquetas',
        by: { userId: 'u1', name: 'Ana' },
        at,
      },
      {
        id: 'd-2',
        otherTenantId: 't-sur',
        otherTenantName: 'Sur',
        otherProductId: 's1',
        otherProductName: 'Secreto',
        by: null,
        at,
      },
    ] as never);
    await expect(service.list('u1', 't-centro', 'c1')).resolves.toEqual({
      items: [
        {
          id: 'd-1',
          other: {
            tenantId: 't-norte',
            name: 'Norte',
            productId: 'n1',
            productName: 'Croquetas',
          },
          by: { userId: 'u1', name: 'Ana' },
          at,
        },
        {
          id: 'd-2',
          other: { tenantId: 't-sur', name: 'Sur' },
          by: null,
          at,
        },
      ],
    });
    expect(store.listForProduct).toHaveBeenCalledWith('t-centro', 'c1');
  });
});

describe('ProductLinkDismissals.undo', () => {
  const stored = (tenantBId: string): StoredDismissal => ({
    id: 'd-1',
    tenantAId: 't-centro',
    productAId: 'c1',
    tenantBId,
    productBId: 'x1',
  });

  it('404 when the dismissal does not involve the session branch (or does not exist)', async () => {
    const { service, store } = setup();
    await expect(service.undo('u1', 't-centro', 'd-1')).rejects.toBeInstanceOf(
      EntityNotFoundError,
    );
    expect(store.findInvolving).toHaveBeenCalledWith('d-1', 't-centro');
    expect(store.undo).not.toHaveBeenCalled();
  });

  it('403 without read:Product in the other branch', async () => {
    const { service, store } = setup();
    store.findInvolving.mockResolvedValue(stored('t-sur') as never);
    await expect(service.undo('u1', 't-centro', 'd-1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(store.undo).not.toHaveBeenCalled();
  });

  it('deletes it with read:Product in both branches', async () => {
    const { service, store } = setup();
    store.findInvolving.mockResolvedValue(stored('t-norte') as never);
    await expect(
      service.undo('u1', 't-centro', 'd-1'),
    ).resolves.toBeUndefined();
    expect(store.undo).toHaveBeenCalledWith(stored('t-norte'), {
      actorId: 'u1',
      sessionTenantId: 't-centro',
    });
  });

  it('404 when it disappeared meanwhile', async () => {
    const { service, store } = setup();
    store.findInvolving.mockResolvedValue(stored('t-norte') as never);
    store.undo.mockResolvedValue(false);
    await expect(service.undo('u1', 't-centro', 'd-1')).rejects.toBeInstanceOf(
      EntityNotFoundError,
    );
  });
});
