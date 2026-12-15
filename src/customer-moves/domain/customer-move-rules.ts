/**
 * move-user-customer / T7 (doc 80 §4; S5, S6) — pure rules of the customer
 * move: modes, blocker shapes, the `onDuplicate` choice per mode, the
 * request fingerprint an idempotent replay must match, which quotation line
 * can follow the customer and the cancel note of a moved quotation.
 *
 * Errors reuse the doc 79 `MoveRuleError` (status + code + details), mapped
 * to HTTP by the service (`{ statusCode, error, code, message, ...details }`).
 */
import { createHash } from 'node:crypto';
import {
  MoveRuleError,
  normalizeMoveReason,
} from '../../sale-moves/domain/move-command';
import { canonicalJson } from '../../sale-moves/domain/move-token';

export { MoveRuleError, normalizeMoveReason };

/**
 * MOVE           no debt / store credit, nothing linked there: a linked copy
 *                is created (or an existing duplicate is linked);
 * USE_LINKED     no debt / store credit and already linked to a customer of
 *                the target: nothing is created;
 * COPY_AND_LINK  debt or store credit: not movable; the FE offers «Copiar a
 *                Norte y vincular» (doc 76, POST /customer-links/copies).
 */
export type CustomerMoveMode = 'MOVE' | 'USE_LINKED' | 'COPY_AND_LINK';

export type CustomerBlockerCode =
  | 'NO_PERMISSION'
  | 'ARCHIVED'
  | 'ALREADY_MOVED'
  | 'CUSTOMER_HAS_OPEN_DEBT'
  | 'CUSTOMER_HAS_STORE_CREDIT';

export type TargetBlockerCode =
  | 'SAME_BRANCH'
  | 'NOT_A_MEMBER'
  | 'TARGET_INACTIVE'
  | 'NO_PERMISSION'
  | 'LINKED_CUSTOMER_ARCHIVED';

export const MONEY_BLOCKERS: ReadonlySet<string> = new Set([
  'CUSTOMER_HAS_OPEN_DEBT',
  'CUSTOMER_HAS_STORE_CREDIT',
]);

export interface CustomerMoveBlocker<C extends string = string> {
  code: C;
  message: string;
  ref?: Record<string, unknown>;
}

export interface CustomerMoney {
  openDebtCents: number;
  storeCreditCents: number;
}

/** §4.1 — the mode of one target. */
export function moveModeOf(
  money: CustomerMoney,
  linkedCustomerId: string | null,
): CustomerMoveMode {
  if (money.openDebtCents > 0 || money.storeCreditCents > 0)
    return 'COPY_AND_LINK';
  return linkedCustomerId ? 'USE_LINKED' : 'MOVE';
}

export type OnDuplicateInput =
  | { action: 'CREATE_NEW' }
  | { action: 'LINK_EXISTING'; customerId?: string };

export interface CustomerMoveRequest {
  token: string;
  targetTenantId: string;
  reason: string;
  onDuplicate?: OnDuplicateInput | null;
}

/** What the move does with the target customer. */
export type TargetCustomerPlan =
  | { action: 'USE_LINKED'; customerId: string }
  | { action: 'CREATE_NEW' }
  | { action: 'LINK_EXISTING'; customerId: string };

/**
 * §4.3 — the `onDuplicate` of the request against the CURRENT mode and
 * target matches (the token proved they are the ones the preview showed):
 *   USE_LINKED + onDuplicate                → 400 INVALID_ARGUMENT;
 *   MOVE with matches and no onDuplicate    → 400 INVALID_ARGUMENT (the
 *                                             person has to choose);
 *   LINK_EXISTING of a customer that is not one of the matches (or without
 *   customerId)                             → 400 INVALID_ARGUMENT;
 *   MOVE without matches                    → CREATE_NEW (omitted or sent).
 */
export function planTargetCustomer(
  mode: 'MOVE' | 'USE_LINKED',
  linkedCustomerId: string | null,
  matchIds: readonly string[],
  onDuplicate: OnDuplicateInput | null | undefined,
): TargetCustomerPlan {
  if (mode === 'USE_LINKED') {
    if (onDuplicate !== undefined && onDuplicate !== null)
      throw new MoveRuleError(
        400,
        'INVALID_ARGUMENT',
        'onDuplicate: not allowed when the customer is already linked in the target (USE_LINKED)',
      );
    return { action: 'USE_LINKED', customerId: linkedCustomerId as string };
  }
  if (!onDuplicate) {
    if (matchIds.length)
      throw new MoveRuleError(
        400,
        'INVALID_ARGUMENT',
        'onDuplicate: required when the target has possible duplicates (CREATE_NEW | LINK_EXISTING)',
      );
    return { action: 'CREATE_NEW' };
  }
  if (onDuplicate.action === 'CREATE_NEW') return { action: 'CREATE_NEW' };
  if (onDuplicate.action === 'LINK_EXISTING') {
    const id = onDuplicate.customerId;
    if (typeof id !== 'string' || !matchIds.includes(id))
      throw new MoveRuleError(
        400,
        'INVALID_ARGUMENT',
        'onDuplicate.customerId: must be one of the target matches of the preview',
      );
    return { action: 'LINK_EXISTING', customerId: id };
  }
  throw new MoveRuleError(
    400,
    'INVALID_ARGUMENT',
    'onDuplicate.action: CREATE_NEW | LINK_EXISTING',
  );
}

/**
 * The request fingerprint an Idempotency-Key replay must match: the
 * customer, the target, the normalized reason and the duplicate choice. The
 * token is left out: a retry after a new preview is the same move.
 */
export function customerMoveRequestHash(
  customerId: string,
  body: CustomerMoveRequest,
  reason: string,
): string {
  const d = body.onDuplicate ?? null;
  return createHash('sha256')
    .update(
      `customer-move-request-v1\0${canonicalJson({
        customerId,
        targetTenantId: body.targetTenantId,
        reason,
        onDuplicate: d
          ? {
              action: d.action,
              customerId:
                d.action === 'LINK_EXISTING' ? (d.customerId ?? null) : null,
            }
          : null,
      })}`,
    )
    .digest('base64url');
}

/** «Movida a Norte — C-202612-000003» (§4.2). */
export function movedQuotationNote(targetName: string, folio: string): string {
  return `Movida a ${targetName} — ${folio}`;
}

/** One quotation line and its product in the target (doc 75 link group). */
export interface QuotationLineTarget {
  productName: string;
  /** The line is a pack / bulk presentation (per-product ids: not mapped). */
  presentationId: string | null;
  quantityScale: number;
  target: {
    productId: string;
    variantId: string | null;
    archived: boolean;
    soldInBulk: boolean;
  } | null;
}

export interface QuotationMovability {
  movable: boolean;
  reason?: { code: 'PRODUCT_NOT_IN_TARGET'; message: string };
}

/**
 * §4.2 — a quotation moves only when EVERY line has its product (and
 * variant) linked in the target and that product is active; a by-weight
 * line (quantityScale ≠ 1) needs a bulk product there and a pack line
 * (presentation) never moves (pack ids are per product). The first line
 * that fails names the reason.
 */
export function quotationMovability(
  lines: readonly QuotationLineTarget[],
  targetName: string,
): QuotationMovability {
  for (const line of lines) {
    const t = line.target;
    const bulkLine = line.quantityScale !== 1;
    if (
      !t ||
      t.archived ||
      line.presentationId !== null ||
      (bulkLine && !t.soldInBulk)
    )
      return {
        movable: false,
        reason: {
          code: 'PRODUCT_NOT_IN_TARGET',
          message: `«${line.productName}» no está vinculada en ${targetName}.`,
        },
      };
  }
  return { movable: true };
}
