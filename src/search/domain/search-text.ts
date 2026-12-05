/**
 * global-search T2 (S3/S4) — query normalization and the accent/case fold.
 *
 * Folding reuses the chatbot catalog precedent (no `unaccent` extension, no
 * migration): the SQL side is `lower(translate(col, FROM, TO))` with the SAME
 * character table as `foldSearchText`, so the query and the columns fold
 * identically by construction. The table is a code constant (raw SQL
 * literal); user input only ever reaches SQL as a bound parameter.
 */
import { Prisma } from '@prisma/client';
import {
  ACCENT_FROM,
  ACCENT_TO,
  foldSearchText,
} from '../../public-catalog/infrastructure/chatbot-token-search';

export { foldSearchText };

/** Longest query considered (longer input is cut, like `GET /customers`). */
export const SEARCH_QUERY_MAX = 100;
/** `total` counts at most this many hits; more → `totalCapped: true`. */
export const SEARCH_TOTAL_CAP = 100;
/** Words of a multi-word name query (each must appear). */
const MAX_WORDS = 6;

// Constant, quote-free tables: safe as SQL literals.
const FROM_LITERAL = Prisma.raw(`'${ACCENT_FROM}'`);
const TO_LITERAL = Prisma.raw(`'${ACCENT_TO}'`);

/** `lower(translate(coalesce(expr, ''), FROM, TO))` — the SQL fold. */
export function foldSql(expr: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`lower(translate(coalesce(${expr}, ''), ${FROM_LITERAL}, ${TO_LITERAL}))`;
}

/** Fold of a trusted column reference such as `p."name"`. */
export function foldCol(column: string): Prisma.Sql {
  return foldSql(Prisma.raw(column));
}

/** `%`, `_` and `\` literal inside a LIKE pattern (default escape `\`). */
export const escapeLike = (term: string) => term.replace(/[\\%_]/g, '\\$&');

/** Trimmed, whitespace-collapsed, cut to `SEARCH_QUERY_MAX`. */
export function normalizeQuery(q: unknown): string {
  if (typeof q !== 'string') return '';
  return q.replace(/\s+/g, ' ').trim().slice(0, SEARCH_QUERY_MAX).trim();
}

/** Folded query plus the LIKE patterns every scope ranks with. */
export interface SearchTerm {
  /** Normalized raw query (trimmed, collapsed). */
  raw: string;
  /** Folded query (accent + case). */
  folded: string;
  /** `folded%` (escaped). */
  prefix: string;
  /** `%folded%` (escaped). */
  contains: string;
  /** Folded words (deduplicated, max 6). */
  wordList: string[];
  /** One `%word%` pattern per folded word. */
  words: string[];
  /** Digits-only query (separators allowed) → its digits, else null. */
  digits: string | null;
}

export function buildSearchTerm(raw: string): SearchTerm {
  const folded = foldSearchText(raw);
  const escaped = escapeLike(folded);
  const wordList = [...new Set(folded.split(' ').filter(Boolean))].slice(
    0,
    MAX_WORDS,
  );
  const words = wordList.map((word) => `%${escapeLike(word)}%`);
  const digits = /^[\d\s+().-]+$/.test(raw) ? raw.replace(/\D/g, '') : '';
  return {
    raw,
    folded,
    prefix: `${escaped}%`,
    contains: `%${escaped}%`,
    wordList,
    words,
    digits: digits.length > 0 ? digits : null,
  };
}

/** Every word pattern appears in the folded `haystack` expression. */
export function allWordsSql(
  haystack: Prisma.Sql,
  term: SearchTerm,
): Prisma.Sql {
  return Prisma.join(
    term.words.map((word) => Prisma.sql`${haystack} LIKE ${word}`),
    ' AND ',
  );
}

/**
 * Rank of one folded field: 0 exact, 1 prefix, 2 contains, 3 every word
 * somewhere (name fields only), 9 no hit. `LEAST` over several fields gives
 * the best one.
 */
export function rankSql(
  field: Prisma.Sql,
  term: SearchTerm,
  opts: { words?: boolean } = {},
): Prisma.Sql {
  const words = opts.words
    ? Prisma.sql` WHEN ${allWordsSql(field, term)} THEN 3`
    : Prisma.empty;
  return Prisma.sql`(CASE WHEN ${field} = ${term.folded} THEN 0 WHEN ${field} LIKE ${term.prefix} THEN 1 WHEN ${field} LIKE ${term.contains} THEN 2${words} ELSE 9 END)`;
}

/** Same check in TypeScript (used to decide `match`). */
export function foldedHit(value: string | null | undefined, term: SearchTerm) {
  if (!value) return false;
  const folded = foldSearchText(value);
  return (
    folded.includes(term.folded) ||
    term.wordList.every((word) => folded.includes(word))
  );
}

/**
 * Sale / quotation folio search (mirrors `listSales` and
 * `quotationFolioSearchSuffix`): a digits-only query targets the running
 * number (`45` → `000045`, extra leading zeros dropped) so it never hits the
 * year/month digits; null for any other query.
 */
export function folioDigitsSuffix(raw: string): string | null {
  if (!/^\d+$/.test(raw)) return null;
  return raw.replace(/^0+(?=\d)/, '').padStart(6, '0');
}

/** A full folio such as `A-202612-000045` / `c-202612-45` → canonical. */
export function fullFolio(
  raw: string,
): { prefix: 'A' | 'C'; folio: string } | null {
  const m = /^([ac])-(\d{6})-(\d+)$/i.exec(raw);
  if (!m) return null;
  const prefix = m[1].toUpperCase() as 'A' | 'C';
  const number = m[3].replace(/^0+(?=\d)/, '').padStart(6, '0');
  return { prefix, folio: `${prefix}-${m[2]}-${number}` };
}

/**
 * Barcode candidates of an exact lookup (S4): the trimmed code, plus the
 * UPC-A ↔ EAN-13 twin (12 digits ↔ 13 digits with ONE leading zero). Never
 * arbitrary zero stripping.
 */
export function barcodeCandidates(raw: string): string[] {
  const code = raw.trim();
  if (code.length === 0) return [];
  if (/^\d{12}$/.test(code)) return [code, `0${code}`];
  if (/^0\d{12}$/.test(code)) return [code, code.slice(1)];
  return [code];
}
