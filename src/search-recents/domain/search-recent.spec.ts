import {
  InvalidSearchRecentError,
  normalizeSearchRecent,
  toSearchRecentView,
} from './search-recent';

const UUID = '6F0C2E1A-1B2C-4D3E-8F90-0123456789AB';

describe('normalizeSearchRecent', () => {
  it('query: trims and collapses the label, dedupes by lower(label)', () => {
    expect(
      normalizeSearchRecent({ kind: 'query', label: '  Croqueta   Premium ' }),
    ).toEqual({
      kind: 'query',
      refId: null,
      label: 'Croqueta Premium',
      dedupeKey: 'croqueta premium',
    });
  });

  it('query: refId is rejected; null/absent is fine', () => {
    expect(() =>
      normalizeSearchRecent({ kind: 'query', refId: 'x', label: 'a' }),
    ).toThrow(InvalidSearchRecentError);
    expect(
      normalizeSearchRecent({ kind: 'query', refId: null, label: 'a' }).refId,
    ).toBeNull();
  });

  it.each(['product', 'customer', 'sale', 'quotation'] as const)(
    '%s: refId must be a uuid; dedupes by the lower-cased refId',
    (kind) => {
      expect(() => normalizeSearchRecent({ kind, label: 'a' })).toThrow(
        InvalidSearchRecentError,
      );
      expect(() =>
        normalizeSearchRecent({ kind, refId: 'nope', label: 'a' }),
      ).toThrow(InvalidSearchRecentError);
      expect(normalizeSearchRecent({ kind, refId: UUID, label: 'a' })).toEqual({
        kind,
        refId: UUID.toLowerCase(),
        label: 'a',
        dedupeKey: UUID.toLowerCase(),
      });
    },
  );

  it('page: optional free refId (route path) up to 200 characters', () => {
    expect(
      normalizeSearchRecent({
        kind: 'page',
        refId: '/ventas',
        label: 'Ventas',
      }),
    ).toMatchObject({ refId: '/ventas', dedupeKey: '/ventas' });
    expect(
      normalizeSearchRecent({ kind: 'page', refId: ' ', label: 'Ventas' }),
    ).toMatchObject({ refId: null, dedupeKey: 'ventas' });
    expect(() =>
      normalizeSearchRecent({
        kind: 'page',
        refId: `/${'x'.repeat(200)}`,
        label: 'a',
      }),
    ).toThrow(InvalidSearchRecentError);
  });

  it('label: blank or longer than 120 after trimming is rejected', () => {
    expect(() =>
      normalizeSearchRecent({ kind: 'query', label: '   ' }),
    ).toThrow('label is required');
    expect(
      normalizeSearchRecent({ kind: 'query', label: ` ${'a'.repeat(120)} ` })
        .label,
    ).toHaveLength(120);
    expect(() =>
      normalizeSearchRecent({ kind: 'query', label: 'a'.repeat(121) }),
    ).toThrow(InvalidSearchRecentError);
  });
});

describe('toSearchRecentView', () => {
  it('omits a null refId and serializes `at`', () => {
    const at = new Date('2026-12-05T10:00:00.000Z');
    expect(
      toSearchRecentView({ kind: 'query', refId: null, label: 'x', at }),
    ).toEqual({ kind: 'query', label: 'x', at: '2026-12-05T10:00:00.000Z' });
    expect(
      toSearchRecentView({ kind: 'sale', refId: 'id', label: 'x', at }),
    ).toEqual({
      kind: 'sale',
      refId: 'id',
      label: 'x',
      at: '2026-12-05T10:00:00.000Z',
    });
  });
});
