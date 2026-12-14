/**
 * linked-products / T9 (S13, doc 75 §6.1) — why a candidate of another
 * branch looks like the same product, and the grouped suggestion row.
 *
 * The SQL (suggestions.sql.ts) pre-filters candidates with index-friendly
 * equalities; these pure rules decide the `reasons` the row reports:
 *   - BARCODE: the same trimmed code;
 *   - BARCODE_TWIN: UPC-A ↔ EAN-13 with one leading zero — the same twin
 *     helper transfers matching uses (`barcodeTwins`,
 *     src/transfers/transfer-matching.ts), never arbitrary zero stripping;
 *   - SKU: trimmed, case-insensitive;
 *   - NAME (only with includePossible): the same folded name (lowercase, no
 *     accents — the `GET /search` fold — and collapsed spaces).
 * `confidence` is EXACT with any code reason, POSSIBLE with NAME alone.
 */
import { barcodeTwins } from '../../products/barcode/barcode-format';
import { foldSearchText } from '../../search/domain/search-text';

export type SuggestionReason = 'SKU' | 'BARCODE' | 'BARCODE_TWIN' | 'NAME';
export type SuggestionConfidence = 'EXACT' | 'POSSIBLE';

export interface ProductCodes {
  name: string;
  sku: string | null;
  barcode: string | null;
}

/** The product of the session branch (one suggestion row). */
export interface AnchorRow {
  productId: string;
  productName: string;
  sku: string | null;
  barcode: string | null;
  /** Its real group (≥ 2 branches), else null. */
  groupId: string | null;
  linkedBranchCount: number;
}

export interface CandidateDismissal {
  id: string;
  at: Date;
  userId: string | null;
  userName: string | null;
}

/** A pre-filtered candidate of another branch for `anchorId`. */
export interface CandidateRow {
  anchorId: string;
  tenantId: string;
  productId: string;
  productName: string;
  sku: string | null;
  barcode: string | null;
  groupId: string | null;
  dismissal: CandidateDismissal | null;
}

export interface SuggestionCandidate {
  tenantId: string;
  name: string;
  productId: string;
  productName: string;
  sku: string | null;
  barcode: string | null;
  groupId: string | null;
  reasons: SuggestionReason[];
  confidence: SuggestionConfidence;
  dismissed: {
    id: string;
    by: { userId: string; name: string } | null;
    at: Date;
  } | null;
}

export interface SuggestionItem {
  product: AnchorRow;
  candidates: SuggestionCandidate[];
  /** Branches (tenant ids) with more than one candidate: a person picks. */
  ambiguousBranches: string[];
}

const CODE_REASONS: ReadonlySet<SuggestionReason> = new Set([
  'SKU',
  'BARCODE',
  'BARCODE_TWIN',
]);

/** Trimmed, lowercase SKU; null when empty. SQL: lower(btrim(sku)). */
export function skuKey(sku: string | null | undefined): string | null {
  const key = sku?.trim().toLowerCase();
  return key ? key : null;
}

/** Folded name with collapsed spaces; null when empty. */
export function nameKey(name: string | null | undefined): string | null {
  const key = foldSearchText(name ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return key ? key : null;
}

export function matchReasons(
  anchor: ProductCodes,
  candidate: ProductCodes,
  includePossible: boolean,
): SuggestionReason[] {
  const reasons: SuggestionReason[] = [];
  const a = anchor.barcode?.trim();
  const c = candidate.barcode?.trim();
  if (a && c) {
    if (a === c) reasons.push('BARCODE');
    else if (barcodeTwins(a).includes(c)) reasons.push('BARCODE_TWIN');
  }
  const sku = skuKey(anchor.sku);
  if (sku && sku === skuKey(candidate.sku)) reasons.push('SKU');
  if (includePossible) {
    const name = nameKey(anchor.name);
    if (name && name === nameKey(candidate.name)) reasons.push('NAME');
  }
  return reasons;
}

export function confidenceOf(
  reasons: SuggestionReason[],
): SuggestionConfidence | null {
  if (reasons.length === 0) return null;
  return reasons.some((r) => CODE_REASONS.has(r)) ? 'EXACT' : 'POSSIBLE';
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The row of one product of the session branch, or null when no candidate
 * matches (rows without candidates are omitted). Candidates are ordered by
 * branch name, EXACT before POSSIBLE, then product name and id.
 */
export function buildSuggestion(
  anchor: AnchorRow,
  rows: CandidateRow[],
  branchNames: ReadonlyMap<string, string>,
  includePossible: boolean,
): SuggestionItem | null {
  const anchorCodes = {
    name: anchor.productName,
    sku: anchor.sku,
    barcode: anchor.barcode,
  };
  const candidates: SuggestionCandidate[] = [];
  for (const row of rows) {
    const reasons = matchReasons(
      anchorCodes,
      { name: row.productName, sku: row.sku, barcode: row.barcode },
      includePossible,
    );
    const confidence = confidenceOf(reasons);
    if (!confidence) continue;
    candidates.push({
      tenantId: row.tenantId,
      name: branchNames.get(row.tenantId) ?? '',
      productId: row.productId,
      productName: row.productName,
      sku: row.sku,
      barcode: row.barcode,
      groupId: row.groupId,
      reasons,
      confidence,
      dismissed: row.dismissal
        ? {
            id: row.dismissal.id,
            by:
              row.dismissal.userId !== null
                ? {
                    userId: row.dismissal.userId,
                    name: row.dismissal.userName ?? '',
                  }
                : null,
            at: row.dismissal.at,
          }
        : null,
    });
  }
  if (candidates.length === 0) return null;
  candidates.sort(
    (x, y) =>
      x.name.localeCompare(y.name) ||
      byText(x.tenantId, y.tenantId) ||
      (x.confidence === y.confidence ? 0 : x.confidence === 'EXACT' ? -1 : 1) ||
      x.productName.localeCompare(y.productName) ||
      byText(x.productId, y.productId),
  );
  const perBranch = new Map<string, number>();
  for (const c of candidates)
    perBranch.set(c.tenantId, (perBranch.get(c.tenantId) ?? 0) + 1);
  const ambiguousBranches = [...perBranch]
    .filter(([, count]) => count > 1)
    .map(([tenantId]) => tenantId);
  return { product: anchor, candidates, ambiguousBranches };
}
