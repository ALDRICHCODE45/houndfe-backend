/**
 * linked-products / T10 (S13, doc 75 §6.3) — manual pairing in memory:
 * pair (moving an existing pair), unpair, at most one variant per branch per
 * key, keys left with a single row are dropped, and every variant must be
 * one of those products (else INVALID_ARGUMENT).
 */
import type { VariantLinkRow } from './link.types';
import { planPairing } from './variant-pairing.plan';

const row = (
  variantLinkKey: string,
  tenantId: string,
  variantId: string,
): VariantLinkRow => ({ variantLinkKey, tenantId, variantId });

function plan(
  rows: VariantLinkRow[],
  links: Array<{
    variantId: string;
    tenantId: string;
    targetVariantId: string | null;
  }>,
) {
  let n = 0;
  return planPairing({
    sessionTenantId: 'A',
    sessionVariantIds: ['a1', 'a2'],
    memberVariants: new Map([
      ['B', ['b1', 'b2']],
      ['C', ['c1']],
    ]),
    rows,
    links,
    newKey: () => `new${++n}`,
  });
}

describe('planPairing (doc 75 §6.3)', () => {
  it('pairs two unlinked variants under a new key', () => {
    expect(
      plan([], [{ variantId: 'a1', tenantId: 'B', targetVariantId: 'b1' }]),
    ).toEqual({
      ok: true,
      deletes: [],
      inserts: [row('new1', 'A', 'a1'), row('new1', 'B', 'b1')],
    });
  });

  it('joins the key the session variant already has', () => {
    expect(
      plan(
        [row('k1', 'A', 'a1'), row('k1', 'C', 'c1')],
        [{ variantId: 'a1', tenantId: 'B', targetVariantId: 'b1' }],
      ),
    ).toEqual({ ok: true, deletes: [], inserts: [row('k1', 'B', 'b1')] });
  });

  it('moves: the target leaves its old pair, the old partner of this branch is unlinked, single-row keys are dropped', () => {
    // a1↔b1 (k1), a2↔b2 (k2). Pair a1 with b2: b1 loses a1, b2 leaves k2,
    // so k2 keeps only a2 and is dropped, and k1 becomes a1↔b2.
    expect(
      plan(
        [
          row('k1', 'A', 'a1'),
          row('k1', 'B', 'b1'),
          row('k2', 'A', 'a2'),
          row('k2', 'B', 'b2'),
        ],
        [{ variantId: 'a1', tenantId: 'B', targetVariantId: 'b2' }],
      ),
    ).toEqual({
      ok: true,
      deletes: [
        row('k1', 'B', 'b1'),
        row('k2', 'A', 'a2'),
        row('k2', 'B', 'b2'),
      ],
      inserts: [row('k1', 'B', 'b2')],
    });
  });

  it('is a no-op for a pair that already exists', () => {
    expect(
      plan(
        [row('k1', 'A', 'a1'), row('k1', 'B', 'b1')],
        [{ variantId: 'a1', tenantId: 'B', targetVariantId: 'b1' }],
      ),
    ).toEqual({ ok: true, deletes: [], inserts: [] });
  });

  it('unpairs that branch only (the key stays while it pairs others)', () => {
    expect(
      plan(
        [row('k1', 'A', 'a1'), row('k1', 'B', 'b1'), row('k1', 'C', 'c1')],
        [{ variantId: 'a1', tenantId: 'B', targetVariantId: null }],
      ),
    ).toEqual({ ok: true, deletes: [row('k1', 'B', 'b1')], inserts: [] });
  });

  it('unpairing the last partner drops the key', () => {
    expect(
      plan(
        [row('k1', 'A', 'a1'), row('k1', 'B', 'b1')],
        [{ variantId: 'a1', tenantId: 'B', targetVariantId: null }],
      ),
    ).toEqual({
      ok: true,
      deletes: [row('k1', 'A', 'a1'), row('k1', 'B', 'b1')],
      inserts: [],
    });
  });

  it('applies entries in order (all of the body at once)', () => {
    expect(
      plan(
        [],
        [
          { variantId: 'a1', tenantId: 'B', targetVariantId: 'b1' },
          { variantId: 'a1', tenantId: 'C', targetVariantId: 'c1' },
          { variantId: 'a2', tenantId: 'B', targetVariantId: 'b2' },
        ],
      ),
    ).toEqual({
      ok: true,
      deletes: [],
      inserts: [
        row('new1', 'A', 'a1'),
        row('new1', 'B', 'b1'),
        row('new1', 'C', 'c1'),
        row('new2', 'A', 'a2'),
        row('new2', 'B', 'b2'),
      ],
    });
  });

  it.each([
    [
      { variantId: 'zz', tenantId: 'B', targetVariantId: 'b1' },
      'links[0].variantId',
    ],
    [
      { variantId: 'a1', tenantId: 'B', targetVariantId: 'c1' },
      'links[0].targetVariantId',
    ],
    [
      { variantId: 'a1', tenantId: 'A', targetVariantId: 'a2' },
      'links[0].tenantId',
    ],
    [
      { variantId: 'a1', tenantId: 'Q', targetVariantId: 'q1' },
      'links[0].tenantId',
    ],
  ])(
    'INVALID_ARGUMENT for a variant that is not of those products (%j)',
    (link, field) => {
      const out = plan([], [link]);
      expect(out.ok).toBe(false);
      expect(out.ok === false && out.message).toContain(field);
    },
  );

  it('INVALID_ARGUMENT for the same pair listed twice or a target used twice', () => {
    expect(
      plan(
        [],
        [
          { variantId: 'a1', tenantId: 'B', targetVariantId: 'b1' },
          { variantId: 'a1', tenantId: 'B', targetVariantId: null },
        ],
      ).ok,
    ).toBe(false);
    expect(
      plan(
        [],
        [
          { variantId: 'a1', tenantId: 'B', targetVariantId: 'b1' },
          { variantId: 'a2', tenantId: 'B', targetVariantId: 'b1' },
        ],
      ).ok,
    ).toBe(false);
  });
});
