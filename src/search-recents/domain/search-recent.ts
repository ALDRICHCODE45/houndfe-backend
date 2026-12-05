/**
 * global-search T3 (S9) — Ctrl K recents, pure rules.
 *
 * - `query`: a typed search. `label` = the text; `refId` is not allowed.
 * - `page`: a screen. `label` = its title; `refId` = optional route path
 *   (free string, at most 200 characters).
 * - `product` | `customer` | `sale` | `quotation`: a record. `refId` = its
 *   uuid (required; a `product` refId may be a product or a variant id, the
 *   `id` of a `products` search item).
 *
 * Dedupe key = refId ?? lower(label): posting the same recent again moves it
 * to the top instead of duplicating it.
 */
import { isUUID } from 'class-validator';
import type { AppSubjects } from '../../auth/authorization/domain/permission';

export const SEARCH_RECENT_KINDS = [
  'query',
  'product',
  'customer',
  'sale',
  'quotation',
  'page',
] as const;
export type SearchRecentKind = (typeof SEARCH_RECENT_KINDS)[number];

/** Kinds that point at a tenant record (refId uuid required). */
export const SEARCH_RECENT_REF_KINDS = [
  'product',
  'customer',
  'sale',
  'quotation',
] as const;
export type SearchRecentRefKind = (typeof SEARCH_RECENT_REF_KINDS)[number];

/** CASL subject the caller must `read` to get a recent of that kind back. */
export const SEARCH_RECENT_SUBJECT: Record<SearchRecentRefKind, AppSubjects> = {
  product: 'Product',
  customer: 'Customer',
  sale: 'Sale',
  quotation: 'Quotation',
};

export const SEARCH_RECENTS_MAX = 20;
export const SEARCH_RECENT_LABEL_MAX = 120;
export const SEARCH_RECENT_PAGE_REF_MAX = 200;

export function isRefKind(kind: SearchRecentKind): kind is SearchRecentRefKind {
  return (SEARCH_RECENT_REF_KINDS as readonly string[]).includes(kind);
}

export interface SearchRecentInput {
  kind: SearchRecentKind;
  refId?: string | null;
  label: string;
}

export interface NormalizedSearchRecent {
  kind: SearchRecentKind;
  refId: string | null;
  label: string;
  dedupeKey: string;
}

/** A body that passes the DTO but breaks a per-kind rule (→ 400). */
export class InvalidSearchRecentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidSearchRecentError';
  }
}

/** Trims, collapses spaces, checks the per-kind refId rule, builds the key. */
export function normalizeSearchRecent(
  input: SearchRecentInput,
): NormalizedSearchRecent {
  const label = input.label.trim().replace(/\s+/g, ' ');
  if (label.length === 0) {
    throw new InvalidSearchRecentError('label is required');
  }
  if (label.length > SEARCH_RECENT_LABEL_MAX) {
    throw new InvalidSearchRecentError(
      `label must be at most ${SEARCH_RECENT_LABEL_MAX} characters`,
    );
  }
  const rawRef = input.refId == null ? null : input.refId.trim();
  let refId: string | null;
  if (isRefKind(input.kind)) {
    if (!rawRef || !isUUID(rawRef)) {
      throw new InvalidSearchRecentError(
        `refId must be a UUID for kind ${input.kind}`,
      );
    }
    refId = rawRef.toLowerCase();
  } else if (input.kind === 'query') {
    if (rawRef) {
      throw new InvalidSearchRecentError('refId is not allowed for kind query');
    }
    refId = null;
  } else {
    if (rawRef && rawRef.length > SEARCH_RECENT_PAGE_REF_MAX) {
      throw new InvalidSearchRecentError(
        `refId must be at most ${SEARCH_RECENT_PAGE_REF_MAX} characters`,
      );
    }
    refId = rawRef || null;
  }
  return {
    kind: input.kind,
    refId,
    label,
    dedupeKey: refId ?? label.toLowerCase(),
  };
}

/** Wire shape of one recent (S9). `refId` is absent when null. */
export interface SearchRecentView {
  kind: SearchRecentKind;
  refId?: string;
  label: string;
  at: string;
}

export interface SearchRecentRow {
  kind: SearchRecentKind;
  refId: string | null;
  label: string;
  at: Date;
}

export function toSearchRecentView(row: SearchRecentRow): SearchRecentView {
  return {
    kind: row.kind,
    ...(row.refId === null ? {} : { refId: row.refId }),
    label: row.label,
    at: row.at.toISOString(),
  };
}
