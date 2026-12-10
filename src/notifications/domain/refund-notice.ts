/**
 * bot-sale-cancel / T1 (S6; doc 74 §9) — the staff notice
 * `refund.bot_cancel_pending`: the customer cancelled a paid sale through the
 * bot (at once, or — T2 — when staff approve the request) and the sucursal
 * still owes them money. One per refund.
 *
 * It rides the request-notice pipeline like the other sale notices: the
 * producer writes one `chatbot_request.notify` outbox row on the cancel's
 * transaction and the consumer delivers in-app rows to every active member
 * holding `read:SaleRefund` (resolved when it runs). In-app only (no email),
 * no request (`requestId` null). The payload names the sale, the customer
 * (the recipients may read refunds anyway) and the amount.
 */
export const REFUND_BOT_CANCEL_PENDING_NOTICE = 'refund.bot_cancel_pending';

/** Grants of the recipients (all of them). */
export const REFUND_NOTICE_GRANTS: ReadonlyArray<readonly [string, string]> = [
  ['read', 'SaleRefund'],
];

/** `payload` of the in-app notification. */
export interface RefundBotCancelPendingPayload {
  refundId: string;
  saleId: string;
  saleFolio: string | null;
  /** What staff must return (`refundPendingCents`). */
  amountCents: number;
  canceledVia: 'BOT';
  customerId: string | null;
  customerName: string | null;
}

/** What the producer writes (outbox payload). */
export type RefundNotice = {
  type: typeof REFUND_BOT_CANCEL_PENDING_NOTICE;
  dedupKey: string;
} & RefundBotCancelPendingPayload;

/** One notice per refund, per recipient. */
export const refundBotCancelPendingDedupKey = (refundId: string) =>
  `refund-bot-cancel:${refundId}`;

export const isRefundNoticeType = (value: unknown): boolean =>
  value === REFUND_BOT_CANCEL_PENDING_NOTICE;

const isInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value);
const isNullableString = (value: unknown): boolean =>
  value === null || typeof value === 'string';

/** The outbox payload when it is a refund notice, else `null`. */
export function asRefundNotice(payload: unknown): RefundNotice | null {
  const notice = payload as Record<string, unknown> | null;
  if (!notice || !isRefundNoticeType(notice.type)) return null;
  const valid =
    typeof notice.refundId === 'string' &&
    typeof notice.saleId === 'string' &&
    isNullableString(notice.saleFolio) &&
    isInt(notice.amountCents) &&
    notice.canceledVia === 'BOT' &&
    isNullableString(notice.customerId) &&
    isNullableString(notice.customerName) &&
    typeof notice.dedupKey === 'string';
  if (!valid) throw new Error('malformed refund notice payload');
  return notice as unknown as RefundNotice;
}

/** The in-app payload of a notice (the outbox payload minus type / key). */
export function refundNoticePayload(
  notice: RefundNotice,
): RefundBotCancelPendingPayload {
  return {
    refundId: notice.refundId,
    saleId: notice.saleId,
    saleFolio: notice.saleFolio,
    amountCents: notice.amountCents,
    canceledVia: notice.canceledVia,
    customerId: notice.customerId,
    customerName: notice.customerName,
  };
}

/** es-MX amount: `$1,250.00`. */
function money(cents: number): string {
  const pesos = Math.trunc(cents / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `$${pesos}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;
}

/** `title` / `body` (doc 74 §9); an odd payload reads as empty parts. */
export function refundNoticeText(
  payload: Partial<RefundBotCancelPendingPayload>,
): { title: string; body: string } {
  return {
    title: 'Cliente canceló por WhatsApp',
    body: [
      typeof payload.saleFolio === 'string' ? payload.saleFolio : null,
      typeof payload.customerName === 'string' && payload.customerName
        ? payload.customerName
        : null,
      isInt(payload.amountCents)
        ? `reembolso pendiente ${money(payload.amountCents)}`
        : null,
    ]
      .filter((part): part is string => part !== null)
      .join(' · '),
  };
}
