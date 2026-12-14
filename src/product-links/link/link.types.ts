/**
 * linked-products / T10 (S13, doc 75 §6.2-§6.4) — shapes of «vincular
 * existentes», manual variant pairing and unlink.
 */

/** A product named by its branch (`POST /product-links` member). */
export interface LinkMemberRef {
  tenantId: string;
  productId: string;
}

/** Why a group of `POST /product-links` was not linked (doc 75 §6.2). */
export type LinkSkipReason =
  | 'NOT_A_MEMBER'
  | 'TENANT_INACTIVE'
  | 'NO_PERMISSION'
  | 'NOT_FOUND'
  | 'BRANCH_TWICE'
  | 'TOO_FEW_MEMBERS'
  | 'GROUP_CONFLICT'
  | 'ALREADY_LINKED';

/** Auto variant matching criteria, in the order they are tried. */
export type VariantMatchedBy = 'BARCODE' | 'SKU' | 'COMBINATION';

export interface VariantRef {
  tenantId: string;
  variantId: string;
  name: string;
}

export interface VariantMatch {
  variantLinkKey: string;
  matchedBy: VariantMatchedBy;
  variants: VariantRef[];
}

export interface VariantMatches {
  matched: VariantMatch[];
  unmatched: VariantRef[];
}

export type LinkResult =
  | {
      status: 'LINKED' | 'WOULD_LINK';
      /** WOULD_LINK into a group that does not exist yet: null. */
      groupId: string | null;
      merged: boolean;
      variantMatches: VariantMatches;
    }
  | { status: 'SKIPPED'; reason: 'ALREADY_LINKED'; groupId: string }
  | {
      status: 'SKIPPED';
      reason: Exclude<LinkSkipReason, 'ALREADY_LINKED'>;
    }
  | { status: 'FAILED'; reason: 'UNEXPECTED' };

export interface LinkOutcome {
  results: LinkResult[];
}

/** A variant of a requested product, as the matcher sees it. */
export interface PoolVariant {
  id: string;
  tenantId: string;
  productId: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  combinationKey: string | null;
}

/** One `product_variant_links` row (its tenant comes from its variant). */
export interface VariantLinkRow {
  variantLinkKey: string;
  tenantId: string;
  variantId: string;
}

export interface LinkGroupState {
  id: string;
  createdAt: Date;
  members: LinkMemberRef[];
  links: VariantLinkRow[];
}

/** What a link decision reads, all inside the group's transaction. */
export interface LinkState {
  /** Requested products that exist in their branch. */
  products: Array<{ tenantId: string; id: string; archived: boolean }>;
  /** Membership rows of the requested products. */
  memberships: Array<LinkMemberRef & { groupId: string }>;
  /** Every group a requested product belongs to, with all its rows. */
  groups: LinkGroupState[];
  /** Variants of the requested products, oldest first. */
  variants: PoolVariant[];
}

/** The writes of one linked group (computed without writing). */
export interface LinkPlan {
  /** Existing group that receives everything; null = create one. */
  survivorGroupId: string | null;
  /** Other existing groups folded into the survivor (merge). */
  mergedGroupIds: string[];
  merged: boolean;
  /** Requested products not yet in the survivor nor in a merged group. */
  newMembers: LinkMemberRef[];
  /** Variant keys of merged groups renamed before the move. */
  rekeys: Array<{ groupId: string; from: string; to: string }>;
  /** Variant link rows to insert (auto matching). */
  newLinks: VariantLinkRow[];
  /** Branches whose link rows change: authorized and audited. */
  involvedTenantIds: string[];
  variantMatches: VariantMatches;
}

export type PlanDecision =
  | { kind: 'SKIP'; reason: 'ALREADY_LINKED'; groupId: string }
  | { kind: 'SKIP'; reason: 'NOT_FOUND' | 'GROUP_CONFLICT' }
  | { kind: 'PLAN'; plan: LinkPlan };

/** `PUT /products/:id/linked/variants` entry (doc 75 §6.3). */
export interface VariantPairInput {
  variantId: string;
  tenantId: string;
  targetVariantId: string | null;
}

export interface LinkedVariantView {
  variantId: string;
  name: string;
  variantLinkKey: string | null;
  linkedIn: Array<{ tenantId: string; variantId: string }>;
}
