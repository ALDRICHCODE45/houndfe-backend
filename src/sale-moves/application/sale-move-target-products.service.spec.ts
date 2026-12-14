/**
 * move-sale / L14 (doc 79 §3.1) — GET /sales/:id/move/target-products:
 * the order of the checks (400 query → 404 sale → 400 SAME_BRANCH → 403
 * target access) and the page. The route guard asks move:Sale in the
 * origin; here: membership + read:Product in the target.
 */
import { HttpException } from '@nestjs/common';
import type { TargetProductItem } from '../domain/move-target-search';
import { SaleMoveTargetProducts } from './sale-move-target-products.service';
import {
  NORTE,
  ORIGIN,
  SUR,
  USER,
  fakeAuthority,
  fakeReader,
  world,
  type FakeWorld,
} from './test-support/move-fakes';

const row = (id: string, over: Partial<TargetProductItem> = {}) => ({
  productId: id,
  name: `Producto ${id}`,
  variantId: null,
  variantName: null,
  sku: null,
  barcode: null,
  linked: false,
  stock: 1,
  ...over,
});

function build(w: FakeWorld) {
  const reader = fakeReader(w);
  return {
    reader,
    service: new SaleMoveTargetProducts(reader, fakeAuthority(w)),
  };
}

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(HttpException);
    const http = error as HttpException;
    return { status: http.getStatus(), body: http.getResponse() };
  }
  throw new Error('expected an HTTP error');
}

describe('SaleMoveTargetProducts (doc 79 §3.1)', () => {
  it('searches ONLY the target, with the folded query, and pages by cursor', async () => {
    const { service, reader } = build(
      world({
        targetProducts: {
          [NORTE]: [row('a'), row('b'), row('c', { variantId: 'v-c' })],
        },
      }),
    );
    const first = await service.search(USER, ORIGIN, 'sale-1', {
      targetTenantId: NORTE,
      q: ' CHAMPÚ ',
      limit: '2',
    });
    expect(first.items.map((i) => i.productId)).toEqual(['a', 'b']);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await service.search(USER, ORIGIN, 'sale-1', {
      targetTenantId: NORTE,
      q: 'champú',
      limit: '2',
      cursor: first.nextCursor!,
    });
    expect(second).toEqual({
      items: [row('c', { variantId: 'v-c' })],
      nextCursor: null,
    });
    expect(reader.calls.filter((c) => c.startsWith('targetProducts'))).toEqual([
      `targetProducts:${NORTE}:champu:2:`,
      `targetProducts:${NORTE}:champu:2:b`,
    ]);
  });

  it('400 INVALID_ARGUMENT for a blank q, before reading anything', async () => {
    const { service, reader } = build(world());
    const res = await failure(
      service.search(USER, ORIGIN, 'sale-1', { targetTenantId: NORTE, q: ' ' }),
    );
    expect(res).toMatchObject({
      status: 400,
      body: { code: 'INVALID_ARGUMENT', error: 'INVALID_ARGUMENT' },
    });
    expect(reader.calls).toEqual([]);
  });

  it('404 SALE_NOT_FOUND for a sale outside the session branch; nothing searched', async () => {
    const { service, reader } = build(world());
    const res = await failure(
      service.search(USER, ORIGIN, 'sale-other', {
        targetTenantId: NORTE,
        q: 'a',
      }),
    );
    expect(res).toMatchObject({
      status: 404,
      body: { code: 'SALE_NOT_FOUND' },
    });
    expect(reader.calls.some((c) => c.startsWith('targetProducts'))).toBe(
      false,
    );
  });

  it('400 SAME_BRANCH when the target is the origin', async () => {
    const { service } = build(world());
    const res = await failure(
      service.search(USER, ORIGIN, 'sale-1', {
        targetTenantId: ORIGIN,
        q: 'a',
      }),
    );
    expect(res).toMatchObject({ status: 400, body: { code: 'SAME_BRANCH' } });
  });

  it.each([
    [
      'not a member (or no such branch)',
      { memberships: { [ORIGIN]: true, [NORTE]: true } },
      'NOT_A_MEMBER',
    ],
    [
      'an inactive branch',
      { memberships: { [ORIGIN]: true, [NORTE]: true, [SUR]: false } },
      'TARGET_INACTIVE',
    ],
    ['no read:Product there', {}, 'NO_PERMISSION'],
  ])('403 %s → %s; nothing searched', async (_label, over, code) => {
    const { service, reader } = build(world(over));
    const res = await failure(
      service.search(USER, ORIGIN, 'sale-1', { targetTenantId: SUR, q: 'a' }),
    );
    expect(res).toMatchObject({ status: 403, body: { code, error: code } });
    expect(reader.calls.some((c) => c.startsWith('targetProducts'))).toBe(
      false,
    );
  });

  it('manage:Product in the target is enough (CASL)', async () => {
    const { service } = build(
      world({
        grants: {
          [ORIGIN]: [['move', 'Sale']],
          [NORTE]: [['manage', 'Product']],
        },
        targetProducts: { [NORTE]: [row('a')] },
      }),
    );
    await expect(
      service.search(USER, ORIGIN, 'sale-1', { targetTenantId: NORTE, q: 'a' }),
    ).resolves.toEqual({ items: [row('a')], nextCursor: null });
  });
});
