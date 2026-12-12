/**
 * linked-products / T9 (S13, doc 75 §6.1) — why a candidate matches
 * (`reasons`), its `confidence`, and the grouped row (candidates order,
 * `ambiguousBranches`, `dismissed`). Pure; the SQL only pre-filters
 * candidates, these rules decide what the row says.
 */
import {
  buildSuggestion,
  confidenceOf,
  matchReasons,
  nameKey,
  skuKey,
  type AnchorRow,
  type CandidateRow,
} from './suggestion-matching';

const codes = (
  over: Partial<{ name: string; sku: string | null; barcode: string | null }>,
) => ({ name: 'Croquetas 2kg', sku: null, barcode: null, ...over });

describe('matchReasons', () => {
  it('SKU ignores case and surrounding spaces', () => {
    expect(
      matchReasons(
        codes({ name: 'A', sku: ' CR-2 ' }),
        codes({ name: 'B', sku: 'cr-2' }),
        false,
      ),
    ).toEqual(['SKU']);
  });

  it('BARCODE is the same trimmed code', () => {
    expect(
      matchReasons(
        codes({ name: 'A', barcode: '7501234567890' }),
        codes({ name: 'B', barcode: ' 7501234567890' }),
        false,
      ),
    ).toEqual(['BARCODE']);
  });

  it('BARCODE_TWIN is UPC-A ↔ EAN-13 with one leading zero, both ways', () => {
    const upc = '012345678905';
    const ean = '0012345678905';
    expect(
      matchReasons(
        codes({ name: 'A', barcode: upc }),
        codes({ name: 'B', barcode: ean }),
        false,
      ),
    ).toEqual(['BARCODE_TWIN']);
    expect(
      matchReasons(
        codes({ name: 'A', barcode: ean }),
        codes({ name: 'B', barcode: upc }),
        false,
      ),
    ).toEqual(['BARCODE_TWIN']);
  });

  it('never strips arbitrary zeros (no twin for other lengths)', () => {
    expect(
      matchReasons(
        codes({ name: 'A', barcode: '00123' }),
        codes({ name: 'B', barcode: '0123' }),
        false,
      ),
    ).toEqual([]);
  });

  it('NAME only with includePossible, folded (case, accents, spaces)', () => {
    const a = codes({ name: 'Croquetas  Gatitos   Pequeños' });
    const b = codes({ name: ' croquetas gatitos PEQUENOS' });
    expect(matchReasons(a, b, false)).toEqual([]);
    expect(matchReasons(a, b, true)).toEqual(['NAME']);
  });

  it('lists every reason that holds, codes first', () => {
    expect(
      matchReasons(
        codes({ sku: 'CR-2', barcode: '7501234567890' }),
        codes({ sku: 'cr-2', barcode: '7501234567890' }),
        true,
      ),
    ).toEqual(['BARCODE', 'SKU', 'NAME']);
  });

  it('empty codes never match', () => {
    expect(
      matchReasons(
        codes({ name: 'A', sku: '  ', barcode: '' }),
        codes({ name: 'B', sku: ' ', barcode: '' }),
        true,
      ),
    ).toEqual([]);
    expect(nameKey('   ')).toBeNull();
    expect(skuKey('  ')).toBeNull();
  });
});

describe('confidenceOf', () => {
  it.each([
    [['SKU'], 'EXACT'],
    [['BARCODE'], 'EXACT'],
    [['BARCODE_TWIN'], 'EXACT'],
    [['SKU', 'NAME'], 'EXACT'],
    [['NAME'], 'POSSIBLE'],
    [[], null],
  ] as const)('%j → %s', (reasons, expected) => {
    expect(confidenceOf([...reasons])).toBe(expected);
  });
});

describe('buildSuggestion', () => {
  const anchor: AnchorRow = {
    productId: 'p-1',
    productName: 'Croquetas 2kg',
    sku: 'CR-2',
    barcode: '7501234567890',
    groupId: null,
    linkedBranchCount: 0,
  };
  const branches = new Map([
    ['t-norte', 'Norte'],
    ['t-sur', 'Sur'],
  ]);
  const cand = (over: Partial<CandidateRow>): CandidateRow => ({
    anchorId: 'p-1',
    tenantId: 't-norte',
    productId: 'n-1',
    productName: 'Croquetas 2 kg',
    sku: null,
    barcode: null,
    groupId: null,
    dismissal: null,
    ...over,
  });

  it('one row per product with each candidate, reasons and confidence', () => {
    const row = buildSuggestion(
      anchor,
      [cand({ sku: 'cr-2', barcode: '7501234567890' })],
      branches,
      false,
    );
    expect(row).toEqual({
      product: anchor,
      candidates: [
        {
          tenantId: 't-norte',
          name: 'Norte',
          productId: 'n-1',
          productName: 'Croquetas 2 kg',
          sku: 'cr-2',
          barcode: '7501234567890',
          groupId: null,
          reasons: ['BARCODE', 'SKU'],
          confidence: 'EXACT',
          dismissed: null,
        },
      ],
      ambiguousBranches: [],
    });
  });

  it('drops a name-only candidate without includePossible; no candidates → null', () => {
    const nameOnly = cand({ productName: 'croquetas 2KG' });
    expect(buildSuggestion(anchor, [nameOnly], branches, false)).toBeNull();
    const row = buildSuggestion(anchor, [nameOnly], branches, true);
    expect(row?.candidates[0]).toMatchObject({
      reasons: ['NAME'],
      confidence: 'POSSIBLE',
    });
  });

  it('flags branches with more than one candidate as ambiguous', () => {
    const row = buildSuggestion(
      anchor,
      [
        cand({ tenantId: 't-sur', productId: 's-1', sku: 'CR-2' }),
        cand({ productId: 'n-2', sku: 'CR-2' }),
        cand({ productId: 'n-1', barcode: '7501234567890' }),
      ],
      branches,
      false,
    );
    expect(row?.ambiguousBranches).toEqual(['t-norte']);
    // branch name, then product name / id
    expect(row?.candidates.map((c) => c.productId)).toEqual([
      'n-1',
      'n-2',
      's-1',
    ]);
  });

  it('EXACT candidates come before POSSIBLE ones in a branch', () => {
    const row = buildSuggestion(
      anchor,
      [
        cand({ productId: 'n-1', productName: 'Croquetas 2kg' }),
        cand({ productId: 'n-2', productName: 'Zeta', sku: 'cr-2' }),
      ],
      branches,
      true,
    );
    expect(row?.candidates.map((c) => c.confidence)).toEqual([
      'EXACT',
      'POSSIBLE',
    ]);
  });

  it('a dismissed pair carries dismissed {id, by, at}', () => {
    const at = new Date('2026-12-12T10:00:00.000Z');
    const row = buildSuggestion(
      anchor,
      [
        cand({
          sku: 'CR-2',
          dismissal: { id: 'd-1', at, userId: 'u-1', userName: 'Ana' },
        }),
        cand({
          productId: 'n-2',
          sku: 'CR-2',
          dismissal: { id: 'd-2', at, userId: null, userName: null },
        }),
      ],
      branches,
      false,
    );
    expect(row?.candidates.map((c) => c.dismissed)).toEqual([
      { id: 'd-1', by: { userId: 'u-1', name: 'Ana' }, at },
      { id: 'd-2', by: null, at },
    ]);
  });
});
