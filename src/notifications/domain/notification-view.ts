/**
 * The in-app notification as the API and the realtime stream show it (contract
 * §5.2; S10). ONE mapping serves `GET /notifications`, `eventView` and the
 * realtime reader, so the list item and the `notification.created` payload
 * cannot drift. Pure: the row comes from `notification-rows.ts`.
 *
 * Everything the S10 fields need is already in the stored payload
 * (`{folio, subtype, cause?, reason?}`), so older rows read with nulls instead
 * of failing.
 */
import {
  NOTICE_REASONS,
  carriesReason,
  closedCauseOf,
  formatFolio,
  noticeText,
  type ClosedCause,
  type NoticePayload,
  type NoticeReason,
  UNANSWERED_LEVELS,
  type UnansweredLevel,
} from './chatbot-request-notice';
import {
  backorderNoticeText,
  isBackorderNoticeType,
  type BackorderNoticePayload,
} from './backorder-notice';
import {
  isTransferNoticeType,
  transferNoticeText,
  type TransferNoticePayload,
} from './transfer-notice';
import {
  creditNoticeText,
  isCreditNoticeType,
  type CreditBotOverLimitPayload,
  type CreditOverduePayload,
} from './credit-notice';
import {
  SALE_HOLD_REVIEW_NOTICE,
  saleHoldReviewText,
  type SaleHoldReviewPayload,
} from './sale-hold-notice';
import {
  isSaleCancelApprovalNoticeType,
  saleCancelApprovalText,
  type SaleCancelApprovalPayload,
} from './sale-cancel-approval-notice';
import {
  SALE_MOVED_NOTICE,
  saleMovedNoticeText,
  type SaleMovedPayload,
} from './sale-moved-notice';
import {
  STAFF_MOVED_NOTICE,
  staffMovedNoticeText,
  type StaffMovedPayload,
} from './staff-moved-notice';
import {
  CUSTOMER_MOVED_NOTICE,
  customerMovedNoticeText,
  type CustomerMovedPayload,
} from './customer-moved-notice';
import {
  isRefundNoticeType,
  refundNoticeText,
  type RefundBotCancelPendingPayload,
} from './refund-notice';

export interface NotificationView {
  id: string;
  type: string;
  title: string;
  body: string;
  requestId: string | null;
  /**
   * pay-in-store-pickup / T2: the sale a sale notice (`SALE_HOLD_REVIEW`)
   * points at; `null` for every request notice.
   */
  saleId: string | null;
  /**
   * restock-backorder / T2b: the backorder a backorder notice
   * (`BACKORDER_RESERVED`, `BACKORDER_EXPIRED`, `BACKORDER_NOTICE_UNDELIVERED`)
   * points at; `null` for every request and sale notice.
   */
  backorderId: string | null;
  /**
   * branch-transfers / T2: the transfer a transfer notice (`TRANSFER_SENT`,
   * `TRANSFER_RECEIVED_WITH_DIFFERENCES`) points at; `null` otherwise.
   */
  transferId: string | null;
  /**
   * customer-credit / T2: the customer a credit notice (`credit.overdue`,
   * `credit.bot_over_limit`) points at; `null` otherwise.
   */
  customerId: string | null;
  /**
   * bot-sale-cancel / T1 (doc 74 §9): the refund, the amount and the
   * cancellation channel of `refund.bot_cancel_pending`; `null` on every
   * other notice.
   */
  refundId: string | null;
  amountCents: number | null;
  canceledVia: 'BOT' | 'POS' | 'SYSTEM' | null;
  createdAt: string;
  readAt: string | null;
  /**
   * `S-000123`, as the inbox shows it; the sale folio as stored for a sale
   * notice and the `BO-000012` folio of a backorder notice; `null` on a row
   * without one.
   */
  folio: string | null;
  /** The request subtype (`UNKNOWN_QUESTION`, `RESTOCK`, …), not its label. */
  subtype: string | null;
  /** Why a `REQUEST_CANCELLED` closed; `null` for older rows and other types. */
  cause: ClosedCause | null;
  /** `REQUEST_ESCALATION` / `REQUEST_OVERDUE` only; `null` otherwise. */
  reason: NoticeReason | null;
  /** The linked request is `NEW` or `IN_PROGRESS` now; `null` if none/gone. */
  requestOpen: boolean | null;
  /** `CONVERSATION_UNANSWERED` only: minutes waited (5 or 15); `null` otherwise. */
  level: UnansweredLevel | null;
}

/** A notification joined with the status of its request (if any). */
export interface NotificationViewRow {
  id: string;
  type: string;
  payload: unknown;
  requestId: string | null;
  createdAt: Date;
  readAt: Date | null;
  /** `chatbot_requests.status`; `null` when there is no request or it is gone. */
  requestStatus: string | null;
}

const OPEN_STATUSES: ReadonlySet<string> = new Set(['NEW', 'IN_PROGRESS']);

/** The payload as an object, whatever an older or odd row holds. */
function payloadOf(value: unknown): Partial<NoticePayload> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Partial<NoticePayload>)
    : null;
}

export function toNotificationView(row: NotificationViewRow): NotificationView {
  if (row.type === SALE_HOLD_REVIEW_NOTICE) return toSaleNoticeView(row);
  if (isBackorderNoticeType(row.type))
    return toBackorderNoticeView(row, row.type);
  if (isTransferNoticeType(row.type))
    return toTransferNoticeView(row, row.type);
  if (isCreditNoticeType(row.type)) return toCreditNoticeView(row, row.type);
  if (isRefundNoticeType(row.type)) return toRefundNoticeView(row);
  if (isSaleCancelApprovalNoticeType(row.type))
    return toSaleCancelApprovalView(row);
  if (row.type === SALE_MOVED_NOTICE) return toSaleMovedView(row);
  if (row.type === STAFF_MOVED_NOTICE) return toStaffMovedView(row);
  if (row.type === CUSTOMER_MOVED_NOTICE) return toCustomerMovedView(row);
  const payload = payloadOf(row.payload);
  const reason = (NOTICE_REASONS as readonly unknown[]).includes(
    payload?.reason,
  )
    ? (payload?.reason as NoticeReason)
    : null;
  return {
    id: row.id,
    type: row.type,
    ...noticeText(row.type, payload),
    requestId: row.requestId,
    saleId: null,
    backorderId: null,
    transferId: null,
    customerId: null,
    refundId: null,
    amountCents: null,
    canceledVia: null,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    folio:
      typeof payload?.folio === 'number' ? formatFolio(payload.folio) : null,
    subtype: typeof payload?.subtype === 'string' ? payload.subtype : null,
    cause: closedCauseOf(payload?.cause),
    reason: carriesReason(row.type) ? reason : null,
    requestOpen:
      row.requestId === null || row.requestStatus === null
        ? null
        : OPEN_STATUSES.has(row.requestStatus),
    level:
      row.type === 'CONVERSATION_UNANSWERED' &&
      (UNANSWERED_LEVELS as readonly unknown[]).includes(payload?.level)
        ? (payload?.level as UnansweredLevel)
        : null,
  };
}

/**
 * move-sale / T4: `SALE_MOVED`. The sale of this branch and its folio from
 * the payload (the origin sale, or the new sale of the target).
 */
function toSaleMovedView(row: NotificationViewRow): NotificationView {
  const payload = (payloadOf(row.payload) ??
    {}) as unknown as Partial<SaleMovedPayload>;
  return {
    id: row.id,
    type: row.type,
    ...saleMovedNoticeText(payload),
    requestId: null,
    saleId: typeof payload.saleId === 'string' ? payload.saleId : null,
    backorderId: null,
    transferId: null,
    customerId: null,
    refundId: null,
    amountCents: null,
    canceledVia: null,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    folio: typeof payload.saleFolio === 'string' ? payload.saleFolio : null,
    subtype: null,
    cause: null,
    reason: null,
    requestOpen: null,
    level: null,
  };
}

/**
 * move-user-customer / T8: `STAFF_MOVED`. Text only (the moved person's id
 * stays in the stored payload); no request / sale / customer fields.
 */
function toStaffMovedView(row: NotificationViewRow): NotificationView {
  const payload = (payloadOf(row.payload) ??
    {}) as unknown as Partial<StaffMovedPayload>;
  return {
    id: row.id,
    type: row.type,
    ...staffMovedNoticeText(payload),
    requestId: null,
    saleId: null,
    backorderId: null,
    transferId: null,
    customerId: null,
    refundId: null,
    amountCents: null,
    canceledVia: null,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    folio: null,
    subtype: null,
    cause: null,
    reason: null,
    requestOpen: null,
    level: null,
  };
}

/**
 * move-user-customer / T8: `CUSTOMER_MOVED`. `customerId` is this branch's
 * customer (the archived origin one, or the one of the target).
 */
function toCustomerMovedView(row: NotificationViewRow): NotificationView {
  const payload = (payloadOf(row.payload) ??
    {}) as unknown as Partial<CustomerMovedPayload>;
  return {
    id: row.id,
    type: row.type,
    ...customerMovedNoticeText(payload),
    requestId: null,
    saleId: null,
    backorderId: null,
    transferId: null,
    customerId:
      typeof payload.customerId === 'string' ? payload.customerId : null,
    refundId: null,
    amountCents: null,
    canceledVia: null,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    folio: null,
    subtype: null,
    cause: null,
    reason: null,
    requestOpen: null,
    level: null,
  };
}

/** A sale notice: no request fields, the sale and its folio from the payload. */
function toSaleNoticeView(row: NotificationViewRow): NotificationView {
  const payload = (payloadOf(row.payload) ??
    {}) as unknown as Partial<SaleHoldReviewPayload>;
  return {
    id: row.id,
    type: row.type,
    ...saleHoldReviewText(payload),
    requestId: null,
    saleId: typeof payload.saleId === 'string' ? payload.saleId : null,
    backorderId: null,
    transferId: null,
    customerId: null,
    refundId: null,
    amountCents: null,
    canceledVia: null,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    folio: typeof payload.saleFolio === 'string' ? payload.saleFolio : null,
    subtype: null,
    cause: null,
    reason: null,
    requestOpen: null,
    level: null,
  };
}

/** A backorder notice: no request or sale fields, the backorder and its folio from the payload. */
function toBackorderNoticeView(
  row: NotificationViewRow,
  type: Parameters<typeof backorderNoticeText>[0],
): NotificationView {
  const payload = (payloadOf(row.payload) ??
    {}) as unknown as Partial<BackorderNoticePayload>;
  return {
    id: row.id,
    type: row.type,
    ...backorderNoticeText(type, payload),
    requestId: null,
    saleId: null,
    backorderId:
      typeof payload.backorderId === 'string' ? payload.backorderId : null,
    transferId: null,
    customerId: null,
    refundId: null,
    amountCents: null,
    canceledVia: null,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    folio: typeof payload.folio === 'string' ? payload.folio : null,
    subtype: null,
    cause: null,
    reason: null,
    requestOpen: null,
    level: null,
  };
}

/** A transfer notice: the transfer and its folio (`T12`) from the payload. */
function toTransferNoticeView(
  row: NotificationViewRow,
  type: Parameters<typeof transferNoticeText>[0],
): NotificationView {
  const payload = (payloadOf(row.payload) ??
    {}) as unknown as Partial<TransferNoticePayload>;
  return {
    id: row.id,
    type: row.type,
    ...transferNoticeText(type, payload),
    requestId: null,
    saleId: null,
    backorderId: null,
    transferId:
      typeof payload.transferId === 'string' ? payload.transferId : null,
    customerId: null,
    refundId: null,
    amountCents: null,
    canceledVia: null,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    folio: typeof payload.folio === 'string' ? payload.folio : null,
    subtype: null,
    cause: null,
    reason: null,
    requestOpen: null,
    level: null,
  };
}

/**
 * customer-credit / T2: a credit notice. The customer from the payload; the
 * bot notice also names its sale and folio.
 */
function toCreditNoticeView(
  row: NotificationViewRow,
  type: Parameters<typeof creditNoticeText>[0],
): NotificationView {
  const payload = (payloadOf(row.payload) ?? {}) as unknown as Partial<
    CreditOverduePayload & CreditBotOverLimitPayload
  >;
  return {
    id: row.id,
    type: row.type,
    ...creditNoticeText(type, payload),
    requestId: null,
    saleId: typeof payload.saleId === 'string' ? payload.saleId : null,
    backorderId: null,
    transferId: null,
    customerId:
      typeof payload.customerId === 'string' ? payload.customerId : null,
    refundId: null,
    amountCents: null,
    canceledVia: null,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    folio: typeof payload.saleFolio === 'string' ? payload.saleFolio : null,
    subtype: null,
    cause: null,
    reason: null,
    requestOpen: null,
    level: null,
  };
}

/**
 * bot-sale-cancel / T1 (S6): `refund.bot_cancel_pending`. The sale, its folio,
 * the customer, the refund and the amount still owed from the payload.
 */
function toRefundNoticeView(row: NotificationViewRow): NotificationView {
  const payload = (payloadOf(row.payload) ??
    {}) as unknown as Partial<RefundBotCancelPendingPayload>;
  return {
    id: row.id,
    type: row.type,
    ...refundNoticeText(payload),
    requestId: null,
    saleId: typeof payload.saleId === 'string' ? payload.saleId : null,
    backorderId: null,
    transferId: null,
    customerId:
      typeof payload.customerId === 'string' ? payload.customerId : null,
    refundId: typeof payload.refundId === 'string' ? payload.refundId : null,
    amountCents:
      typeof payload.amountCents === 'number' ? payload.amountCents : null,
    canceledVia: payload.canceledVia === 'BOT' ? 'BOT' : null,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    folio: typeof payload.saleFolio === 'string' ? payload.saleFolio : null,
    subtype: null,
    cause: null,
    reason: null,
    requestOpen: null,
    level: null,
  };
}

/**
 * bot-sale-cancel / T2 (S9, doc 74 §9): `sale.cancel_approval_pending` /
 * `_reminder`. `requestId` is the CANCELLATION request (from the payload),
 * `folio` the SALE folio, `amountCents` what was paid.
 */
function toSaleCancelApprovalView(row: NotificationViewRow): NotificationView {
  const payload = (payloadOf(row.payload) ??
    {}) as unknown as Partial<SaleCancelApprovalPayload>;
  return {
    id: row.id,
    type: row.type,
    ...saleCancelApprovalText(row.type, payload, row.createdAt),
    requestId: typeof payload.requestId === 'string' ? payload.requestId : null,
    saleId: typeof payload.saleId === 'string' ? payload.saleId : null,
    backorderId: null,
    transferId: null,
    customerId:
      typeof payload.customerId === 'string' ? payload.customerId : null,
    refundId: null,
    amountCents:
      typeof payload.amountCents === 'number' ? payload.amountCents : null,
    canceledVia: null,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    folio: typeof payload.saleFolio === 'string' ? payload.saleFolio : null,
    subtype: 'CANCELLATION',
    cause: null,
    reason: null,
    requestOpen: null,
    level: null,
  };
}
