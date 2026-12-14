/**
 * linked-products / T9 (S9, S13, doc 75 §6.1) — GET /product-links/suggestions
 * orchestration: which branches are searched (membership + read:Product IN
 * that branch, real BranchAuthority / CASL over an in-memory membership
 * table), the page (limit + 1 → nextCursor), and the grouped rows.
 */
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { BranchAuthority } from '../branch-authority';
import {
  fakeMembershipDb,
  type Fixture,
} from '../test-support/fake-membership-db';
import { ProductLinkSuggestions } from './product-link-suggestions.service';
import type { AnchorRow, CandidateRow } from './suggestion-matching';
import { decodeCursor, encodeCursor } from './suggestions-cursor';
import type { SuggestionSearch } from './suggestions.sql';
import type { SuggestionsStore } from './suggestions.store';

const FIXTURE: Fixture = {
  tenants: [
    { id: 't-centro', name: 'Centro', isActive: true },
    { id: 't-norte', name: 'Norte', isActive: true },
    { id: 't-sur', name: 'Sur', isActive: true },
    { id: 't-oeste', name: 'Oeste', isActive: true },
    { id: 't-cerrada', name: 'Cerrada', isActive: false },
    { id: 't-ajena', name: 'Ajena', isActive: true },
  ],
  memberships: [
    { userId: 'u1', tenantId: 't-centro', grants: [['read', 'Product']] },
    { userId: 'u1', tenantId: 't-norte', grants: [['read', 'Product']] },
    { userId: 'u1', tenantId: 't-oeste', grants: [['read', 'Product']] },
    // member without read:Product → never searched
    { userId: 'u1', tenantId: 't-sur', grants: [['create', 'Product']] },
    // inactive branch → never searched
    { userId: 'u1', tenantId: 't-cerrada', grants: [['read', 'Product']] },
    { userId: 'u2', tenantId: 't-ajena', grants: [['read', 'Product']] },
  ],
};

const anchor = (id: string, name = `Producto ${id}`): AnchorRow => ({
  productId: id,
  productName: name,
  sku: `SKU-${id}`,
  barcode: null,
  groupId: null,
  linkedBranchCount: 0,
});

const candidate = (
  anchorId: string,
  over: Partial<CandidateRow> = {},
): CandidateRow => ({
  anchorId,
  tenantId: 't-norte',
  productId: `n-${anchorId}`,
  productName: `Producto ${anchorId}`,
  sku: `sku-${anchorId}`,
  barcode: null,
  groupId: null,
  dismissal: null,
  ...over,
});

function setup(
  anchors: AnchorRow[] = [anchor('p1')],
  candidates: CandidateRow[] = [candidate('p1')],
) {
  const db = fakeMembershipDb(FIXTURE) as unknown as PrismaService;
  const authority = new BranchAuthority(db, new CaslAbilityFactory(db));
  const store = {
    pageAnchors: jest.fn((_s: SuggestionSearch, take: number) =>
      Promise.resolve(anchors.slice(0, take)),
    ),
    candidates: jest.fn((_s: SuggestionSearch, ids: string[]) =>
      Promise.resolve(candidates.filter((c) => ids.includes(c.anchorId))),
    ),
  };
  const service = new ProductLinkSuggestions(
    authority,
    store as unknown as SuggestionsStore,
  );
  return { service, store };
}

describe('ProductLinkSuggestions', () => {
  it('searches only active member branches with read:Product, never the session one', async () => {
    const { service, store } = setup();
    await service.list('u1', 't-centro', {});
    const search = store.pageAnchors.mock.calls[0][0];
    expect(search.sessionTenantId).toBe('t-centro');
    expect([...search.branchIds].sort()).toEqual(['t-norte', 't-oeste']);
  });

  it('defaults: onlyUnlinked, no NAME, no dismissed, 50 per page', async () => {
    const { service, store } = setup();
    await service.list('u1', 't-centro', {});
    const [search, take] = store.pageAnchors.mock.calls[0];
    expect(search).toMatchObject({
      includePossible: false,
      includeDismissed: false,
      onlyUnlinked: true,
      q: '',
      after: null,
    });
    expect(take).toBe(51);
  });

  it('tenantIds narrows the search to readable branches only', async () => {
    const { service, store } = setup();
    await service.list('u1', 't-centro', {
      tenantIds: ['t-norte', 't-sur', 't-ajena', 't-centro'],
    });
    expect(store.pageAnchors.mock.calls[0][0].branchIds).toEqual(['t-norte']);
  });

  it('no readable branch → empty page without querying products', async () => {
    const { service, store } = setup();
    await expect(
      service.list('u1', 't-centro', { tenantIds: ['t-sur', 't-ajena'] }),
    ).resolves.toEqual({ items: [], nextCursor: null });
    expect(store.pageAnchors).not.toHaveBeenCalled();
  });

  it('groups each page product with its candidates and branch names', async () => {
    const { service } = setup();
    const page = await service.list('u1', 't-centro', {});
    expect(page).toEqual({
      items: [
        {
          product: anchor('p1'),
          candidates: [
            expect.objectContaining({
              tenantId: 't-norte',
              name: 'Norte',
              productId: 'n-p1',
              reasons: ['SKU'],
              confidence: 'EXACT',
            }),
          ],
          ambiguousBranches: [],
        },
      ],
      nextCursor: null,
    });
  });

  it('paginates: limit + 1 rows → nextCursor after the last row of the page', async () => {
    const anchors = ['a', 'b', 'c'].map((id) => anchor(id));
    const { service, store } = setup(
      anchors,
      anchors.map((a) => candidate(a.productId)),
    );
    const page = await service.list('u1', 't-centro', { limit: 2 });
    expect(store.pageAnchors.mock.calls[0][1]).toBe(3);
    expect(page.items.map((i) => i.product.productId)).toEqual(['a', 'b']);
    expect(decodeCursor(page.nextCursor ?? '')).toEqual({
      name: 'Producto b',
      id: 'b',
    });
    // candidates are read for the page rows only
    expect(store.candidates.mock.calls[0][1]).toEqual(['a', 'b']);

    await service.list('u1', 't-centro', {
      limit: 2,
      cursor: page.nextCursor ?? undefined,
    });
    expect(store.pageAnchors.mock.calls[1][0].after).toEqual({
      name: 'Producto b',
      id: 'b',
    });
  });

  it('passes the flags and q through', async () => {
    const { service, store } = setup();
    await service.list('u1', 't-centro', {
      includePossible: true,
      includeDismissed: true,
      onlyUnlinked: false,
      q: '  croq   2kg ',
      cursor: encodeCursor({ name: 'X', id: 'x' }),
    });
    expect(store.pageAnchors.mock.calls[0][0]).toMatchObject({
      includePossible: true,
      includeDismissed: true,
      onlyUnlinked: false,
      q: 'croq 2kg',
      after: { name: 'X', id: 'x' },
    });
  });

  it('omits a product whose candidates no longer match', async () => {
    const { service } = setup(
      [anchor('p1'), anchor('p2')],
      [candidate('p1'), candidate('p2', { sku: 'other' })],
    );
    const page = await service.list('u1', 't-centro', {});
    expect(page.items.map((i) => i.product.productId)).toEqual(['p1']);
  });
});
