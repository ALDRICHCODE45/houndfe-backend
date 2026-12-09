/**
 * customer-credit / T2 (S6, S7) — the staff notices of customer credit:
 *
 * - `credit.overdue`: once per customer with overdue debt and LOCAL business
 *   day (the daily sweep, `CustomerCreditSweepStore`);
 * - `credit.bot_over_limit`: a bot sale (never refused) left the customer
 *   over the effective limit, with overdue debt, or the customer has no
 *   credit; once per sale.
 *
 * Both go to every active member of the sucursal holding
 * `read:CustomerCredit`, through the request-notice pipeline (one
 * `chatbot_request.notify` outbox row on the producer's transaction; the
 * consumer resolves the recipients when it runs). In-app only (no email), no
 * request (`requestId` null). The payload names the customer (the recipients
 * may read customer credit anyway) and the amounts; nothing else.
 */
/** Why a bot sale was reported (same values as the sales-side reasons). */
export type BotSaleCreditReason = 'OVER_LIMIT' | 'OVERDUE' | 'CREDIT_DISABLED';

export const CREDIT_OVERDUE_NOTICE = 'credit.overdue';
export const CREDIT_BOT_OVER_LIMIT_NOTICE = 'credit.bot_over_limit';

export const CREDIT_NOTICE_TYPES = [
  CREDIT_OVERDUE_NOTICE,
  CREDIT_BOT_OVER_LIMIT_NOTICE,
] as const;
export type CreditNoticeType = (typeof CREDIT_NOTICE_TYPES)[number];

const REASONS: readonly BotSaleCreditReason[] = [
  'OVER_LIMIT',
  'OVERDUE',
  'CREDIT_DISABLED',
];

/** Grants of the recipients (all of them), for both types. */
export const CREDIT_NOTICE_GRANTS: ReadonlyArray<readonly [string, string]> = [
  ['read', 'CustomerCredit'],
];

/** `payload` of the in-app `credit.overdue` notification. */
export interface CreditOverduePayload {
  customerId: string;
  customerName: string;
  /** The local business day (YYYY-MM-DD) the notice belongs to. */
  day: string;
  openDebtCents: number;
  overdueDebtCents: number;
  overdueCount: number;
}

/** `payload` of the in-app `credit.bot_over_limit` notification. */
export interface CreditBotOverLimitPayload {
  customerId: string;
  customerName: string;
  saleId: string;
  saleFolio: string | null;
  reasons: BotSaleCreditReason[];
  /** The effective limit (null = no limit). */
  limitCents: number | null;
  /** Open debt AFTER this sale. */
  openDebtCents: number;
  /** The debt this sale left. */
  requestedCents: number;
  overdueDebtCents: number;
}

/** What the producer writes (outbox payload). */
export type CreditNotice =
  | ({
      type: typeof CREDIT_OVERDUE_NOTICE;
      dedupKey: string;
    } & CreditOverduePayload)
  | ({
      type: typeof CREDIT_BOT_OVER_LIMIT_NOTICE;
      dedupKey: string;
    } & CreditBotOverLimitPayload);

/** One overdue notice per customer and local day. */
export const creditOverdueDedupKey = (customerId: string, day: string) =>
  `credit-overdue:${customerId}:${day}`;

/** One bot notice per sale. */
export const creditBotOverLimitDedupKey = (saleId: string) =>
  `credit-bot-over-limit:${saleId}`;

export const isCreditNoticeType = (value: unknown): value is CreditNoticeType =>
  (CREDIT_NOTICE_TYPES as readonly unknown[]).includes(value);

const isInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value);

/** The outbox payload when it is a credit notice, else `null`. */
export function asCreditNotice(payload: unknown): CreditNotice | null {
  const notice = payload as Record<string, unknown> | null;
  if (!notice || !isCreditNoticeType(notice.type)) return null;
  const common =
    typeof notice.customerId === 'string' &&
    typeof notice.customerName === 'string' &&
    typeof notice.dedupKey === 'string' &&
    isInt(notice.openDebtCents) &&
    isInt(notice.overdueDebtCents);
  const valid =
    notice.type === CREDIT_OVERDUE_NOTICE
      ? common && typeof notice.day === 'string' && isInt(notice.overdueCount)
      : common &&
        typeof notice.saleId === 'string' &&
        (notice.saleFolio === null || typeof notice.saleFolio === 'string') &&
        Array.isArray(notice.reasons) &&
        notice.reasons.every((r) =>
          (REASONS as readonly unknown[]).includes(r),
        ) &&
        (notice.limitCents === null || isInt(notice.limitCents)) &&
        isInt(notice.requestedCents);
  if (!valid) throw new Error('malformed credit notice payload');
  return notice as unknown as CreditNotice;
}

/** The in-app payload of a notice (the outbox payload minus type / key). */
export function creditNoticePayload(
  notice: CreditNotice,
): CreditOverduePayload | CreditBotOverLimitPayload {
  const payload: Record<string, unknown> = { ...notice };
  delete payload.type;
  delete payload.dedupKey;
  return payload as unknown as CreditOverduePayload | CreditBotOverLimitPayload;
}

/** es-MX amount: `$1,250.00`. */
function money(cents: number): string {
  const pesos = Math.trunc(cents / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `$${pesos}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;
}

type AnyPayload = Partial<CreditOverduePayload & CreditBotOverLimitPayload>;

/** `title` / `body` of the in-app notice; an odd payload reads as empty parts. */
export function creditNoticeText(
  type: CreditNoticeType,
  payload: AnyPayload,
): { title: string; body: string } {
  const name =
    typeof payload.customerName === 'string' && payload.customerName
      ? payload.customerName
      : null;
  if (type === CREDIT_OVERDUE_NOTICE) {
    return {
      title: 'Cliente con deuda vencida',
      body: [
        name,
        isInt(payload.overdueDebtCents)
          ? `Vencido ${money(payload.overdueDebtCents)}`
          : null,
        isInt(payload.openDebtCents)
          ? `Debe ${money(payload.openDebtCents)}`
          : null,
      ]
        .filter((part): part is string => part !== null)
        .join(' · '),
    };
  }
  const reasons = Array.isArray(payload.reasons) ? payload.reasons : [];
  const reasonText = reasons
    .map((reason) =>
      reason === 'OVER_LIMIT'
        ? isInt(payload.limitCents)
          ? `sobre el límite (${money(payload.limitCents)})`
          : 'sobre el límite'
        : reason === 'OVERDUE'
          ? 'deuda vencida'
          : reason === 'CREDIT_DISABLED'
            ? 'cliente sin crédito'
            : null,
    )
    .filter((part): part is string => part !== null)
    .join(', ');
  return {
    title: 'Venta del bot fuera del crédito del cliente',
    body: [
      name,
      typeof payload.saleFolio === 'string'
        ? `Venta ${payload.saleFolio}`
        : null,
      reasonText
        ? reasonText.charAt(0).toUpperCase() + reasonText.slice(1)
        : null,
    ]
      .filter((part): part is string => part !== null)
      .join(' · '),
  };
}
