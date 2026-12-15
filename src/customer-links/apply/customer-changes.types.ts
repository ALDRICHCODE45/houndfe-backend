/**
 * linked-customers / T8 (doc 76 §6, doc 75 §5.2, §5.3) — response shapes of
 * POST /customers/:id/linked/preview and /apply.
 */
import type { FieldView } from './customer-change.types';

/** A key in a branch: its value + sameAsSource, or redacted (phone). */
export type PreviewField =
  | { value: unknown; sameAsSource: boolean | null }
  | { redacted: true };

export type PreviewSkipReason =
  | 'NOT_A_MEMBER'
  | 'TENANT_INACTIVE'
  | 'NO_PERMISSION';

export type PreviewBranch =
  | {
      tenantId: string;
      /** The branch name. */
      name: string;
      access: 'NONE';
      customerId: null;
      /** S5 — «Nombre y sucursal, nada más»: shown even with NONE. */
      customerName: string;
      /**
       * Why apply would skip it; absent when apply would still write there
       * (update:Customer without read:Customer): nothing is read or shown.
       */
      skipReason?: PreviewSkipReason;
    }
  | {
      tenantId: string;
      name: string;
      access: 'READ' | 'EDIT';
      customerId: string;
      customerName: string;
      archived: boolean;
      /**
       * Apply would skip it: the keys need a permission it lacks there
       * (NO_PERMISSION), or that customer was archived by a move
       * (CUSTOMER_MOVED, move-user-customer / T8; wins over NO_PERMISSION).
       */
      skipReason?: 'NO_PERMISSION' | 'CUSTOMER_MOVED';
      token: string;
      fields: Record<string, PreviewField>;
    };

export interface LinkedCustomerPreview {
  /** The real group (2+ members), else null with no branches. */
  groupId: string | null;
  source: {
    /** The SAVED values (operations: the wanted state) the person may read. */
    values: Record<string, unknown>;
    /** `phone` without `read:CustomerPhone` in the session branch. */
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
  | 'VALIDATION'
  /** move-user-customer / T8 — that customer was archived by a move. */
  | 'CUSTOMER_MOVED';

export type CustomerApplyWarning = 'POSSIBLE_DUPLICATE_THERE';

export type ApplyResult =
  | {
      tenantId: string;
      status: 'APPLIED';
      applied: string[];
      excluded: string[];
      /** Only when there is one. */
      warnings?: CustomerApplyWarning[];
    }
  | { tenantId: string; status: 'UNCHANGED'; excluded: string[] }
  | {
      tenantId: string;
      status: 'SKIPPED';
      reason: ApplySkipReason;
      /**
       * CONFLICT: the target's current values of the keys — only with
       * `read:Customer` there; phone redacted without `read:CustomerPhone`.
       */
      fields?: Record<string, FieldView>;
      /** VALIDATION: the error of the equivalent route there. */
      code?: string;
      message?: string;
    }
  | { tenantId: string; status: 'FAILED'; reason: 'UNEXPECTED' };

export interface ApplyOutcome {
  results: ApplyResult[];
}
