import { Prisma } from '@prisma/client';
import {
  barcodeCandidates,
  buildSearchTerm,
  foldedHit,
  folioDigitsSuffix,
  foldSearchText,
  fullFolio,
  normalizeQuery,
  rankSql,
} from './search-text';
import { toGroup } from './search.types';

describe('search-text', () => {
  it('normalizes: trims, collapses whitespace, cuts to 100', () => {
    expect(normalizeQuery('  Croquetas   premium  ')).toBe('Croquetas premium');
    expect(normalizeQuery('x'.repeat(150))).toHaveLength(100);
    expect(normalizeQuery(undefined)).toBe('');
  });

  it('folds accents and case like the SQL translate()', () => {
    expect(foldSearchText('CROQUETÁ Ñandú')).toBe('croqueta nandu');
  });

  it('builds escaped LIKE patterns and word patterns', () => {
    const term = buildSearchTerm('José 50%_off');
    expect(term.folded).toBe('jose 50%_off');
    expect(term.prefix).toBe('jose 50\\%\\_off%');
    expect(term.contains).toBe('%jose 50\\%\\_off%');
    expect(term.wordList).toEqual(['jose', '50%_off']);
    expect(term.words).toEqual(['%jose%', '%50\\%\\_off%']);
    expect(term.digits).toBeNull();
  });

  it('detects digit-only (phone-like) queries', () => {
    expect(buildSearchTerm('+52 (55) 1234-5678').digits).toBe('525512345678');
    expect(buildSearchTerm('55a12').digits).toBeNull();
  });

  it('foldedHit: phrase or every word', () => {
    const term = buildSearchTerm('premium croqueta');
    expect(foldedHit('Croquetas Premium Adulto', term)).toBe(true);
    expect(foldedHit('Arena', term)).toBe(false);
    expect(foldedHit(null, term)).toBe(false);
  });

  it('folio digits suffix targets the running number only', () => {
    expect(folioDigitsSuffix('45')).toBe('000045');
    expect(folioDigitsSuffix('0000045')).toBe('000045');
    expect(folioDigitsSuffix('1234567')).toBe('1234567');
    expect(folioDigitsSuffix('A-202612')).toBeNull();
  });

  it('full folio: A-/C- any case, number re-padded', () => {
    expect(fullFolio('a-202612-45')).toEqual({
      prefix: 'A',
      folio: 'A-202612-000045',
    });
    expect(fullFolio('C-202612-000077')).toEqual({
      prefix: 'C',
      folio: 'C-202612-000077',
    });
    expect(fullFolio('CC-202612-000001')).toBeNull();
    expect(fullFolio('A-2026-1')).toBeNull();
  });

  it('barcode candidates: UPC-A ↔ EAN-13 with ONE leading zero only', () => {
    expect(barcodeCandidates(' 012345678905 ')).toEqual([
      '012345678905',
      '0012345678905',
    ]);
    expect(barcodeCandidates('0012345678905')).toEqual([
      '0012345678905',
      '012345678905',
    ]);
    expect(barcodeCandidates('7501234567890')).toEqual(['7501234567890']);
    expect(barcodeCandidates('12345678905')).toEqual(['12345678905']);
    expect(barcodeCandidates('  ')).toEqual([]);
  });

  it('rankSql binds the query, never inlines it', () => {
    const term = buildSearchTerm("o'brien");
    const sql = rankSql(Prisma.raw('x'), term, { words: true });
    expect(sql.sql).not.toContain("o'brien");
    expect(sql.values).toEqual(
      expect.arrayContaining(["o'brien", "o'brien%", "%o'brien%"]),
    );
  });

  it('toGroup caps total at 100 and derives hasMore', () => {
    expect(toGroup('customers', { total: 101, items: [] })).toEqual({
      scope: 'customers',
      total: 100,
      totalCapped: true,
      hasMore: true,
      items: [],
    });
    const item = { id: '1', title: 't', meta: {} as never };
    expect(toGroup('sales', { total: 1, items: [item] })).toMatchObject({
      total: 1,
      totalCapped: false,
      hasMore: false,
    });
  });
});
