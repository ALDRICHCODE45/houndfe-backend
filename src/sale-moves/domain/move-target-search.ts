/**
 * move-sale / L14 (doc 79 §3.1) — pure rules of
 * GET /sales/:id/move/target-products («Vincular con uno existente»):
 *
 *   q       trimmed, 1–100 characters (else 400 INVALID_ARGUMENT); matched
 *           as a substring, case- and accent-insensitively (the global
 *           search fold, `foldSearchText` ↔ `foldCol`), against the product
 *           name, the variant name, the SKU and the barcode.
 *   limit   an integer 1–50 (default 20), else 400 INVALID_ARGUMENT.
 *   cursor  opaque (base64url JSON) position after the last row of the
 *           previous page in the stable order (name, variantName, row id;
 *           row id = variantId ?? productId); a malformed one → 400.
 *
 * The reader fetches `limit + 1` rows after the cursor; `pageOfTargetProducts`
 * keeps `limit` and derives `nextCursor` (null on the last page).
 */
import { foldSearchText } from '../../search/domain/search-text';
import { MoveRuleError } from './move-command';

export const TARGET_SEARCH_DEFAULT_LIMIT = 20;
export const TARGET_SEARCH_MAX_LIMIT = 50;
export const TARGET_SEARCH_MAX_Q = 100;

/** Position in the (name, variantName, rowId) order. */
export interface TargetSearchCursor {
  name: string;
  /** '' for a plain product row (sorts first among same-name rows). */
  variantName: string;
  /** variantId for a variant row, productId for a plain product row. */
  rowId: string;
}

export interface TargetSearchQuery {
  /** Trimmed query as received. */
  q: string;
  /** Lower-cased, accent-folded query (the SQL side folds the columns). */
  folded: string;
  limit: number;
  after: TargetSearchCursor | null;
}

export interface TargetProductItem {
  productId: string;
  /** The product name. */
  name: string;
  /** Set on a variant row (a product with variants lists its variants). */
  variantId: string | null;
  variantName: string | null;
  /** The variant's own SKU / barcode on a variant row. */
  sku: string | null;
  barcode: string | null;
  /**
   * Already in a link group (doc 75): the product (plain row) has a
   * product-link membership / the variant (variant row) has a variant link.
   * Same meaning as the preview `candidates[].linked`.
   */
  linked: boolean;
  /** On hand in the target (may be negative); null = no stock tracked. */
  stock: number | null;
}

export interface TargetProductsPage {
  items: TargetProductItem[];
  nextCursor: string | null;
}

const invalidArgument = (message: string) =>
  new MoveRuleError(400, 'INVALID_ARGUMENT', message);

export function parseTargetSearch(raw: {
  q?: unknown;
  limit?: unknown;
  cursor?: unknown;
}): TargetSearchQuery {
  const q = typeof raw.q === 'string' ? raw.q.trim() : '';
  if (q.length < 1 || q.length > TARGET_SEARCH_MAX_Q)
    throw invalidArgument(
      `q must have 1 to ${TARGET_SEARCH_MAX_Q} characters (trimmed)`,
    );
  let limit = TARGET_SEARCH_DEFAULT_LIMIT;
  if (raw.limit !== undefined) {
    const text = typeof raw.limit === 'string' ? raw.limit.trim() : '';
    const value = /^\d+$/.test(text) ? Number(text) : NaN;
    if (!(value >= 1 && value <= TARGET_SEARCH_MAX_LIMIT))
      throw invalidArgument(
        `limit must be an integer from 1 to ${TARGET_SEARCH_MAX_LIMIT}`,
      );
    limit = value;
  }
  const after =
    raw.cursor === undefined || raw.cursor === ''
      ? null
      : decodeTargetCursor(raw.cursor);
  return { q, folded: foldSearchText(q), limit, after };
}

export function encodeTargetCursor(row: TargetProductItem): string {
  return Buffer.from(
    JSON.stringify([
      row.name,
      row.variantId ? (row.variantName ?? '') : '',
      row.variantId ?? row.productId,
    ]),
  ).toString('base64url');
}

export function decodeTargetCursor(raw: unknown): TargetSearchCursor {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{1,2048}$/.test(raw))
    throw invalidArgument('cursor is not valid');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalidArgument('cursor is not valid');
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 3 ||
    !parsed.every((part) => typeof part === 'string') ||
    parsed[2].length === 0
  )
    throw invalidArgument('cursor is not valid');
  const [name, variantName, rowId] = parsed as [string, string, string];
  return { name, variantName, rowId };
}

/** `rows` = up to `limit + 1` rows in order after the cursor. */
export function pageOfTargetProducts(
  rows: TargetProductItem[],
  limit: number,
): TargetProductsPage {
  const items = rows.slice(0, limit);
  const nextCursor =
    rows.length > limit ? encodeTargetCursor(items[items.length - 1]) : null;
  return { items, nextCursor };
}
