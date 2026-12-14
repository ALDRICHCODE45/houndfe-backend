/**
 * linked-products / T5 (doc 75 §5.2, §5.3) — response shapes of preview and
 * apply.
 */
import type { LinkedNoneReason } from '../linked-read/linked-products.reader';
import type { FieldView, LinkedApplyWarning } from './linked-change.types';

/** A key in a branch: its value + sameAsSource, missing or redacted. */
export type PreviewField =
  | { value: unknown; sameAsSource: boolean | null }
  | { missing: true }
  | { redacted: true };

export type PreviewBranch =
  | {
      tenantId: string;
      name: string;
      access: 'NONE';
      /**
       * Why apply would skip it. T7 — absent when apply would still write
       * there (a member with the keys' permissions but no `read:Product`):
       * nothing is read or shown.
       */
      skipReason?: LinkedNoneReason;
    }
  | {
      tenantId: string;
      name: string;
      productId: string;
      access: 'READ';
      /**
       * T7 — the same per-key check as apply (permittedIn): absent when the
       * keys need nothing it lacks there (e.g. removeVariant only, with
       * `delete:Product`).
       */
      skipReason?: 'NO_PERMISSION';
      token: string;
      fields: Record<string, PreviewField>;
    }
  | {
      tenantId: string;
      name: string;
      productId: string;
      access: 'EDIT';
      /**
       * T6 — a key needs more than `update:Product` there (e.g.
       * `removeVariant` needs `delete:Product`): apply would skip it.
       */
      skipReason?: 'NO_PERMISSION';
      token: string;
      fields: Record<string, PreviewField>;
    };

export interface LinkedPreview {
  /** The real group (2+ members), else null with no branches. */
  groupId: string | null;
  source: {
    /** Current SAVED values of the keys the person may read. */
    values: Record<string, unknown>;
    /** Cost keys hidden without `read:ProductCost` in the session branch. */
    redacted: string[];
  };
  branches: PreviewBranch[];
}

export interface ApplyTargetInput {
  tenantId: string;
  token?: string;
  excludeChanges?: string[];
}

export interface ApplyInput {
  changes: string[];
  targets: ApplyTargetInput[];
}

export type ApplySkipReason =
  | 'NOT_A_MEMBER'
  | 'TENANT_INACTIVE'
  | 'NOT_LINKED'
  | 'NO_PERMISSION'
  | 'CONFLICT'
  | 'VARIANT_NOT_LINKED'
  | 'SKU_TAKEN'
  | 'BARCODE_TAKEN'
  | 'VALIDATION';

export type ApplyResult =
  | {
      tenantId: string;
      status: 'APPLIED';
      applied: string[];
      excluded: string[];
      /** T7 — e.g. COST_NOT_COPIED (addVariant); only when there is one. */
      warnings?: LinkedApplyWarning[];
    }
  | { tenantId: string; status: 'UNCHANGED'; excluded: string[] }
  | {
      tenantId: string;
      status: 'SKIPPED';
      reason: ApplySkipReason;
      /**
       * CONFLICT: the target's current values of the keys — only with
       * `read:Product` there (T7); cost redacted without `read:ProductCost`.
       */
      fields?: Record<string, FieldView>;
      /** VALIDATION: the error of the edit route there. */
      code?: string;
      message?: string;
    }
  | { tenantId: string; status: 'FAILED'; reason: 'UNEXPECTED' };

export interface ApplyOutcome {
  results: ApplyResult[];
}
