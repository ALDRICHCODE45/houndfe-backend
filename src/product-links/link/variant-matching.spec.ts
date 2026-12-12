/**
 * linked-products / T10 (S13, doc 75 §6.2) — automatic variant matching of
 * «vincular existentes»: barcode (with its UPC-A ↔ EAN-13 twin) → SKU (trim,
 * case-insensitive) → combinationKey, only when the match is unique in each
 * branch; an already linked variant keeps its key; the rest is unmatched.
 */
import type { PoolVariant, VariantLinkRow } from './link.types';
import { deterministicUuid, matchVariants } from './variant-matching';

const v = (
  id: string,
  tenantId: string,
  data: Partial<PoolVariant> = {},
): PoolVariant => ({
  id,
  tenantId,
  productId: `p-${tenantId}`,
  name: id,
  sku: null,
  barcode: null,
  combinationKey: null,
  ...data,
});

const run = (
  variants: PoolVariant[],
  links: VariantLinkRow[] = [],
  usedKeys: string[] = [],
) =>
  matchVariants({
    tenantIds: ['A', 'B', 'C'],
    variants,
    links,
    usedKeys: new Set(usedKeys),
  });

const ref = (x: PoolVariant) => ({
  tenantId: x.tenantId,
  variantId: x.id,
  name: x.name,
});

describe('matchVariants (doc 75 §6.2)', () => {
  it('matches by barcode, including the UPC-A ↔ EAN-13 twin', () => {
    const a = v('a1', 'A', { barcode: '012345678905' });
    const b = v('b1', 'B', { barcode: '0012345678905' });
    const out = run([a, b]);
    expect(out.matches.matched).toEqual([
      {
        variantLinkKey: deterministicUuid('variant-link:a1,b1'),
        matchedBy: 'BARCODE',
        variants: [ref(a), ref(b)],
      },
    ]);
    expect(out.matches.unmatched).toEqual([]);
    expect(out.newLinks).toEqual([
      {
        variantLinkKey: out.matches.matched[0].variantLinkKey,
        tenantId: 'A',
        variantId: 'a1',
      },
      {
        variantLinkKey: out.matches.matched[0].variantLinkKey,
        tenantId: 'B',
        variantId: 'b1',
      },
    ]);
  });

  it('tries barcode before SKU before combination', () => {
    const a1 = v('a1', 'A', {
      barcode: '111',
      sku: 'X',
      combinationKey: 'rojo|m',
    });
    const b1 = v('b1', 'B', { barcode: '111' });
    const b2 = v('b2', 'B', { sku: ' x ', combinationKey: 'rojo|m' });
    const a2 = v('a2', 'A', { sku: 'other', combinationKey: 'azul|l' });
    const b3 = v('b3', 'B', { combinationKey: 'azul|l' });
    const out = run([a1, a2, b1, b2, b3]);
    expect(
      out.matches.matched.map((m) => [
        m.matchedBy,
        m.variants.map((x) => x.variantId),
      ]),
    ).toEqual([
      ['BARCODE', ['a1', 'b1']],
      ['COMBINATION', ['a2', 'b3']],
    ]);
    expect(out.matches.unmatched).toEqual([ref(b2)]);
  });

  it('matches SKU trimmed and case-insensitive', () => {
    const a = v('a1', 'A', { sku: 'cr-2 ' });
    const b = v('b1', 'B', { sku: 'CR-2' });
    expect(run([a, b]).matches.matched[0].matchedBy).toBe('SKU');
  });

  it('does not match when the code is not unique in a branch', () => {
    const a = v('a1', 'A', { sku: 'S' });
    const b1 = v('b1', 'B', { sku: 'S' });
    const b2 = v('b2', 'B', { sku: 's' });
    const out = run([a, b1, b2]);
    expect(out.matches.matched).toEqual([]);
    expect(out.matches.unmatched.map((x) => x.variantId)).toEqual([
      'a1',
      'b1',
      'b2',
    ]);
  });

  it('does not match when the reverse match is not unique (two here, one there)', () => {
    const a1 = v('a1', 'A', { barcode: '012345678905' });
    const a2 = v('a2', 'A', { barcode: '0012345678905' });
    const b = v('b1', 'B', { barcode: '012345678905' });
    expect(run([a1, a2, b]).matches.matched).toEqual([]);
  });

  it('a variant already linked keeps its key, and a new one joins it', () => {
    const a = v('a1', 'A', { barcode: '777' });
    const b = v('b1', 'B', { barcode: '777' });
    const c = v('c1', 'C', { barcode: '777' });
    const links = [
      { variantLinkKey: 'k1', tenantId: 'A', variantId: 'a1' },
      { variantLinkKey: 'k1', tenantId: 'B', variantId: 'b1' },
    ];
    const out = run([a, b, c], links, ['k1']);
    expect(out.matches.matched).toEqual([
      {
        variantLinkKey: 'k1',
        matchedBy: 'BARCODE',
        variants: [ref(a), ref(b), ref(c)],
      },
    ]);
    expect(out.newLinks).toEqual([
      { variantLinkKey: 'k1', tenantId: 'C', variantId: 'c1' },
    ]);
  });

  it('never joins two existing keys, and leaves untouched keys out of matched', () => {
    const a = v('a1', 'A', { sku: 'S' });
    const b = v('b1', 'B', { sku: 'S' });
    const links = [
      { variantLinkKey: 'k1', tenantId: 'A', variantId: 'a1' },
      { variantLinkKey: 'k1', tenantId: 'Z', variantId: 'z1' },
      { variantLinkKey: 'k2', tenantId: 'B', variantId: 'b1' },
      { variantLinkKey: 'k2', tenantId: 'Y', variantId: 'y1' },
    ];
    const out = run([a, b], links, ['k1', 'k2']);
    expect(out.matches).toEqual({ matched: [], unmatched: [] });
    expect(out.newLinks).toEqual([]);
  });

  it('does not add a second variant of a branch the key already has', () => {
    // k1 already pairs a1 with z1 in branch Z (outside the request); b1 is
    // unique by barcode but its branch is free, c1 too: both join k1.
    const a = v('a1', 'A', { barcode: '5' });
    const b = v('b1', 'B', { barcode: '5' });
    const links = [
      { variantLinkKey: 'k1', tenantId: 'A', variantId: 'a1' },
      { variantLinkKey: 'k1', tenantId: 'B', variantId: 'bx' },
    ];
    const out = run([a, b], links, ['k1']);
    expect(out.newLinks).toEqual([]);
    expect(out.matches.unmatched).toEqual([ref(b)]);
  });

  it('chains a third branch through the same variant', () => {
    const a = v('a1', 'A', { barcode: '9' });
    const b = v('b1', 'B', { barcode: '9' });
    const c = v('c1', 'C', { barcode: '9' });
    const out = run([a, b, c]);
    expect(out.matches.matched).toHaveLength(1);
    expect(out.matches.matched[0].variants.map((x) => x.variantId)).toEqual([
      'a1',
      'b1',
      'c1',
    ]);
    expect(out.newLinks).toHaveLength(3);
  });

  it('avoids a key already used in the group', () => {
    const a = v('a1', 'A', { sku: 'S' });
    const b = v('b1', 'B', { sku: 'S' });
    const taken = deterministicUuid('variant-link:a1,b1');
    const out = run([a, b], [], [taken]);
    expect(out.matches.matched[0].variantLinkKey).not.toBe(taken);
    expect(out.matches.matched[0].variantLinkKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('is deterministic (same input, same keys)', () => {
    const input = [v('a1', 'A', { sku: 'S' }), v('b1', 'B', { sku: 'S' })];
    expect(run(input)).toEqual(run(input));
  });
});
