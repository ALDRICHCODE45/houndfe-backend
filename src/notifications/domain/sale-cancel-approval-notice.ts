/**
 * bot-sale-cancel / T2 (S9, L5, L6; doc 74 §9) — the staff notices of a bot
 * CANCELLATION request:
 *
 *   sale.cancel_approval_pending   the request was created (it REPLACES the
 *                                  generic REQUEST_CREATED for this subtype);
 *   sale.cancel_approval_reminder  every `botCancelApprovalReminderHours`
 *                                  while it stays open (repeats, L6).
 *
 * They ride the request-notice pipeline like the refund notice: the producer
 * writes one `chatbot_request.notify` outbox row on the caller's transaction
 * and the consumer delivers in-app rows to every active member holding
 * `approve:SaleCancellation` (resolved when it runs). In-app only (no email).
 * The payload names the request, the sale, the customer and what was paid;
 * `folio` in the view is the SALE folio (doc 74 §9).
 */
export const SALE_CANCEL_APPROVAL_PENDING_NOTICE =
  'sale.cancel_approval_pending';
export const SALE_CANCEL_APPROVAL_REMINDER_NOTICE =
  'sale.cancel_approval_reminder';

export type SaleCancelApprovalNoticeType =
  | typeof SALE_CANCEL_APPROVAL_PENDING_NOTICE
  | typeof SALE_CANCEL_APPROVAL_REMINDER_NOTICE;

/** Grants of the recipients (all of them). */
export const SALE_CANCEL_APPROVAL_GRANTS: ReadonlyArray<
  readonly [string, string]
> = [['approve', 'SaleCancellation']];

/** `payload` of the in-app notification. */
export interface SaleCancelApprovalPayload {
  requestId: string;
  saleId: string;
  saleFolio: string | null;
  /** What the customer paid (`paidCents` when the notice was written). */
  amountCents: number;
  customerId: string | null;
  customerName: string | null;
  /** When the request was created (the reminder says how long it waits). */
  requestedAt: string;
  /** Reminder only: 1, 2, … */
  reminderNumber?: number;
}

/** What the producer writes (outbox payload). */
export type SaleCancelApprovalNotice = {
  type: SaleCancelApprovalNoticeType;
  dedupKey: string;
} & SaleCancelApprovalPayload;

export const saleCancelApprovalPendingDedupKey = (requestId: string) =>
  `sale-cancel-approval:${requestId}`;
export const saleCancelApprovalReminderDedupKey = (
  requestId: string,
  reminderNumber: number,
) => `sale-cancel-approval-reminder:${requestId}:${reminderNumber}`;

export const isSaleCancelApprovalNoticeType = (value: unknown): boolean =>
  value === SALE_CANCEL_APPROVAL_PENDING_NOTICE ||
  value === SALE_CANCEL_APPROVAL_REMINDER_NOTICE;

const isInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value);
const isNullableString = (value: unknown): boolean =>
  value === null || typeof value === 'string';

/** The outbox payload when it is one of these notices, else `null`. */
export function asSaleCancelApprovalNotice(
  payload: unknown,
): SaleCancelApprovalNotice | null {
  const notice = payload as Record<string, unknown> | null;
  if (!notice || !isSaleCancelApprovalNoticeType(notice.type)) return null;
  const valid =
    typeof notice.requestId === 'string' &&
    typeof notice.saleId === 'string' &&
    isNullableString(notice.saleFolio) &&
    isInt(notice.amountCents) &&
    isNullableString(notice.customerId) &&
    isNullableString(notice.customerName) &&
    typeof notice.requestedAt === 'string' &&
    (notice.reminderNumber === undefined || isInt(notice.reminderNumber)) &&
    typeof notice.dedupKey === 'string';
  if (!valid) throw new Error('malformed sale cancel approval notice payload');
  return notice as unknown as SaleCancelApprovalNotice;
}

/** The in-app payload of a notice (the outbox payload minus type / key). */
export function saleCancelApprovalPayload(
  notice: SaleCancelApprovalNotice,
): SaleCancelApprovalPayload {
  return {
    requestId: notice.requestId,
    saleId: notice.saleId,
    saleFolio: notice.saleFolio,
    amountCents: notice.amountCents,
    customerId: notice.customerId,
    customerName: notice.customerName,
    requestedAt: notice.requestedAt,
    ...(notice.reminderNumber !== undefined
      ? { reminderNumber: notice.reminderNumber }
      : {}),
  };
}

/** es-MX amount: `$1,250.00`. */
function money(cents: number): string {
  const pesos = Math.trunc(cents / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `$${pesos}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;
}

/** «esperando desde hace 24 h» (whole hours, at least 1). */
function waitingText(requestedAt: unknown, now: Date): string | null {
  if (typeof requestedAt !== 'string') return null;
  const since = Date.parse(requestedAt);
  if (Number.isNaN(since)) return null;
  const hours = Math.max(1, Math.floor((now.getTime() - since) / 3_600_000));
  return `esperando desde hace ${hours} h`;
}

/** `title` / `body` (doc 74 §9); an odd payload reads as empty parts. */
export function saleCancelApprovalText(
  type: string,
  payload: Partial<SaleCancelApprovalPayload>,
  createdAt: Date,
): { title: string; body: string } {
  const reminder = type === SALE_CANCEL_APPROVAL_REMINDER_NOTICE;
  return {
    title: reminder
      ? 'Cancelación sin decidir'
      : 'Aprobación de cancelación pendiente',
    body: [
      typeof payload.saleFolio === 'string' ? payload.saleFolio : null,
      typeof payload.customerName === 'string' && payload.customerName
        ? payload.customerName
        : null,
      reminder
        ? waitingText(payload.requestedAt, createdAt)
        : isInt(payload.amountCents)
          ? `pagado ${money(payload.amountCents)}`
          : null,
    ]
      .filter((part): part is string => part !== null)
      .join(' · '),
  };
}
