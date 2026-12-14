/**
 * move-sale / T4 (FE ask) — LINK_EXISTING with an explicit `targetVariantId`:
 * the origin variant is paired with that target variant exactly like
 * PUT /products/:id/linked/variants (planPairing), after the move's own
 * checks: the target variant must be of the target product, and it must not
 * already be paired to another variant of the group.
 */
import { planMoveVariantPair } from './move-variant-pair';

const base = {
  originTenantId: 'centro',
  originVariantId: 'c-m',
  originVariantIds: ['c-s', 'c-m'],
  targetTenantId: 'norte',
  targetVariantId: 'n-m',
  targetVariantIds: ['n-s', 'n-m', 'n-l'],
  newKey: () => 'k-new',
};
const row = (variantLinkKey: string, tenantId: string, variantId: string) => ({
  variantLinkKey,
  tenantId,
  variantId,
});

describe('planMoveVariantPair (T4)', () => {
  it('both unpaired → one new key for the two variants', () => {
    expect(planMoveVariantPair({ ...base, rows: [] })).toEqual({
      ok: true,
      deletes: [],
      inserts: [row('k-new', 'centro', 'c-m'), row('k-new', 'norte', 'n-m')],
    });
  });

  it('already paired together → nothing to write', () => {
    expect(
      planMoveVariantPair({
        ...base,
        rows: [row('k1', 'centro', 'c-m'), row('k1', 'norte', 'n-m')],
      }),
    ).toEqual({ ok: true, deletes: [], inserts: [] });
  });

  it('the origin variant paired to another target variant → moved, like the PUT', () => {
    const plan = planMoveVariantPair({
      ...base,
      rows: [row('k1', 'centro', 'c-m'), row('k1', 'norte', 'n-l')],
    });
    expect(plan).toEqual({
      ok: true,
      deletes: [row('k1', 'norte', 'n-l')],
      inserts: [row('k1', 'norte', 'n-m')],
    });
  });

  it('a variant of another product → NOT_A_VARIANT_OF_TARGET', () => {
    expect(
      planMoveVariantPair({ ...base, targetVariantId: 'x-m', rows: [] }),
    ).toEqual({ ok: false, reason: 'NOT_A_VARIANT_OF_TARGET' });
  });

  it.each([
    [
      'another origin variant',
      [row('k2', 'centro', 'c-s'), row('k2', 'norte', 'n-m')],
    ],
    [
      'a variant of a third branch',
      [row('k3', 'sur', 's-m'), row('k3', 'norte', 'n-m')],
    ],
  ])(
    'the target variant already paired to %s → VARIANT_ALREADY_LINKED_ELSEWHERE',
    (_label, rows) => {
      expect(planMoveVariantPair({ ...base, rows })).toEqual({
        ok: false,
        reason: 'VARIANT_ALREADY_LINKED_ELSEWHERE',
      });
    },
  );

  it('the origin variant must be of the origin product (pairing rule)', () => {
    expect(
      planMoveVariantPair({ ...base, originVariantIds: ['c-s'], rows: [] }),
    ).toEqual({ ok: false, reason: 'INVALID_PAIRING' });
  });
});
