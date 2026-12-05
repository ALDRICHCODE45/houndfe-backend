/**
 * audit-fixes-backend / PRODUCTOS-11, CHATBOT-CATALOGO-01 (report §3.14) —
 * product searches match by WORDS: every word must be found (in any order,
 * in any searchable field) instead of the whole text as one exact phrase.
 *
 * Each returned term is meant for a case-insensitive `contains`:
 * - split on whitespace, de-duplicated case-insensitively, at most
 *   `MAX_SEARCH_WORDS` words (bounded query size);
 * - common Spanish connectors (`de`, `para`, `con`, …) are dropped unless the
 *   search has nothing else, so «alimento para gato» also finds
 *   «Alimento Gato Senior»;
 * - a plural word is reduced to its singular stem («croquetas» → «croqueta»,
 *   «collares» → «collar»). `contains(stem)` is a superset of
 *   `contains(word)`, so the stem never loses a match the word had.
 *
 * Accents are NOT folded here (`contains` keeps them); the chatbot token
 * search folds accents in its own raw SQL.
 */
export const MAX_SEARCH_WORDS = 8;

const CONNECTORS = new Set([
  'a',
  'al',
  'con',
  'de',
  'del',
  'el',
  'en',
  'la',
  'las',
  'los',
  'para',
  'por',
  'un',
  'una',
  'y',
]);

function singularStem(word: string): string {
  if (/\d/.test(word)) return word; // SKUs, barcodes and sizes stay intact
  const lower = word.toLowerCase();
  if (lower.length > 4 && lower.endsWith('es')) return word.slice(0, -2);
  if (lower.length > 3 && lower.endsWith('s')) return word.slice(0, -1);
  return word;
}

export function productSearchTerms(raw: string | null | undefined): string[] {
  const words = (raw ?? '').trim().split(/\s+/).filter(Boolean);
  const meaningful = words.filter((w) => !CONNECTORS.has(w.toLowerCase()));
  const chosen = meaningful.length > 0 ? meaningful : words;
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const word of chosen) {
    const term = singularStem(word);
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length === MAX_SEARCH_WORDS) break;
  }
  return terms;
}
