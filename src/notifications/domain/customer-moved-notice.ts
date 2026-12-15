/**
 * move-user-customer / T8 (doc 80 §4.3 step 6) — the `CUSTOMER_MOVED` staff
 * notice. Mirrors `SALE_MOVED` (doc 79 §7).
 *
 * The move writes, in ITS transaction (so a rollback or an idempotent replay
 * leaves none), one `chatbot_request.notify` outbox row per branch: the
 * origin (`side: ORIGIN`, `customerId` = the archived origin customer) and
 * the target (`side: TARGET`, `customerId` = the customer there), with the
 * same facts. Recipients are resolved at delivery: every active member
 * holding `move:Customer` in that branch (by default the managers).
 *
 * In-app only (no email); `requestId` null; one notice per move and branch
 * (`dedupKey` = the move id), so a replayed row never notifies twice. Branch
 * names are resolved at delivery. Not to be confused with the 409
 * `CUSTOMER_MOVED` error of `customers/domain/customer-moved.error.ts`: same
 * word, a notification type here.
 */
export const CUSTOMER_MOVED_NOTICE = 'CUSTOMER_MOVED';

/** The grant of the audience, in the row's branch. */
export const CUSTOMER_MOVED_GRANTS: ReadonlyArray<readonly [string, string]> = [
  ['move', 'Customer'],
];

export type CustomerMovedSide = 'ORIGIN' | 'TARGET';

/** What the producer writes (outbox payload). */
export interface CustomerMovedNotice {
  type: typeof CUSTOMER_MOVED_NOTICE;
  side: CustomerMovedSide;
  moveId: string;
  /** The customer of THIS row's branch (origin or target). */
  customerId: string;
  customerName: string;
  fromTenantId: string;
  fromCustomerId: string;
  toTenantId: string;
  toCustomerId: string;
  /** Quotations that went to the target with a new folio. */
  quotationsMoved: number;
  movedByUserId: string;
  movedByName: string | null;
  reason: string;
  dedupKey: string;
}

/** `payload` of the in-app notification. */
export interface CustomerMovedPayload {
  side: CustomerMovedSide;
  moveId: string;
  customerId: string;
  customerName: string;
  fromBranchName: string | null;
  toBranchName: string | null;
  quotationsMoved: number;
  movedByName: string | null;
  reason: string;
}

export const customerMovedDedupKey = (moveId: string) =>
  `customer-moved:${moveId}`;

const isText = (value: unknown): value is string => typeof value === 'string';
const isTextOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

/** The outbox payload when it is a CUSTOMER_MOVED notice, else `null`. */
export function asCustomerMovedNotice(
  payload: unknown,
): CustomerMovedNotice | null {
  const notice = payload as Partial<CustomerMovedNotice> | null | undefined;
  if (!notice || notice.type !== CUSTOMER_MOVED_NOTICE) return null;
  if (
    (notice.side !== 'ORIGIN' && notice.side !== 'TARGET') ||
    !isText(notice.moveId) ||
    !isText(notice.customerId) ||
    !isText(notice.customerName) ||
    !isText(notice.fromTenantId) ||
    !isText(notice.fromCustomerId) ||
    !isText(notice.toTenantId) ||
    !isText(notice.toCustomerId) ||
    !Number.isInteger(notice.quotationsMoved) ||
    !isText(notice.movedByUserId) ||
    !isTextOrNull(notice.movedByName) ||
    !isText(notice.reason) ||
    !isText(notice.dedupKey)
  ) {
    throw new Error('malformed customer moved notice payload');
  }
  return notice as CustomerMovedNotice;
}

const part = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value : '—';

/** `title` / `body` of the in-app notice (neutral «tú»); never throws. */
export function customerMovedNoticeText(
  payload: Partial<CustomerMovedPayload>,
): { title: string; body: string } {
  const parts = [
    `${part(payload.customerName)}: de ${part(payload.fromBranchName)} a ${part(payload.toBranchName)}, por ${part(payload.movedByName)}`,
  ];
  const moved = payload.quotationsMoved;
  if (typeof moved === 'number' && moved > 0)
    parts.push(
      moved === 1
        ? '1 cotización pasó con folio nuevo'
        : `${moved} cotizaciones pasaron con folio nuevo`,
    );
  if (typeof payload.reason === 'string' && payload.reason)
    parts.push(`Motivo: ${payload.reason}`);
  return {
    title:
      payload.side === 'TARGET'
        ? 'Cliente movido desde otra sucursal'
        : 'Cliente movido a otra sucursal',
    body: parts.join(' · '),
  };
}
