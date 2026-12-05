import { MAX_SEARCH_WORDS, productSearchTerms } from './product-search-terms';

describe('productSearchTerms (PRODUCTOS-11, CHATBOT-CATALOGO-01)', () => {
  it('splits the search into words', () => {
    expect(productSearchTerms('  alimento   gato ')).toEqual([
      'alimento',
      'gato',
    ]);
  });

  it('drops Spanish connectors unless nothing else is left', () => {
    expect(productSearchTerms('alimento para gato')).toEqual([
      'alimento',
      'gato',
    ]);
    expect(productSearchTerms('para')).toEqual(['para']);
  });

  it('reduces plurals to the singular stem', () => {
    expect(productSearchTerms('croquetas perros collares')).toEqual([
      'croqueta',
      'perro',
      'collar',
    ]);
  });

  it('keeps SKUs, barcodes and short words intact', () => {
    expect(productSearchTerms('AUDIT-PROD-4-CH 7509990000011 3S kg')).toEqual([
      'AUDIT-PROD-4-CH',
      '7509990000011',
      '3S',
      'kg',
    ]);
  });

  it('de-duplicates case-insensitively and bounds the word count', () => {
    expect(productSearchTerms('Gato gato GATOS')).toEqual(['Gato']);
    const many = Array.from({ length: 20 }, (_, i) => `w${i}x`).join(' ');
    expect(productSearchTerms(many)).toHaveLength(MAX_SEARCH_WORDS);
  });

  it('returns no term for an empty or blank search', () => {
    expect(productSearchTerms('')).toEqual([]);
    expect(productSearchTerms('   ')).toEqual([]);
    expect(productSearchTerms(undefined)).toEqual([]);
  });
});
