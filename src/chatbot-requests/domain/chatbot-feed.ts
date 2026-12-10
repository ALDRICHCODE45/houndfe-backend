/**
 * DOMAIN: the bot feed (human-intervention unit 5, slice 5b; contract §3.3,
 * §6.4, §12.14). Pure: cursor and query parsing, the delivery outcome body and
 * its evidence hash, the one-terminal-ACK rule and the payload of each feed
 * item type. No database, no HTTP.
 */
import { createHash } from 'node:crypto';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { formatFolio } from '../../notifications/domain/chatbot-request-notice';

export const FEED_TYPE = {
  answered: 'request.answered',
  cancelled: 'request.cancelled',
  /** Informational: a staff merge closed this request into another (§3.5). */
  merged: 'request.merged',
  /** Once per request, when the sweep first marks it overdue (§5.4). */
  overdueNotice: 'request.overdue_notice',
  // Live conversation (unit 11, §4.3, §4.4, §4.5, §12.15).
  conversationStarted: 'conversation.started',
  staffMessage: 'conversation.staff_message',
  templateRequested: 'template.requested',
  conversationEnded: 'conversation.ended',
  /** S15 Q2 / S16 10: an ACTIVE session was handed to another attendee. */
  conversationReassigned: 'conversation.reassigned',
  // Scheduled conversations (unit 14, §4.9): a staff-made change of the time.
  conversationRescheduled: 'conversation.rescheduled',
  /** Created by the reminder sweep (a later step of unit 14). */
  scheduledReminder: 'conversation.scheduled_reminder',
  // Pay-in-store hold of a bot PICKUP sale (pay-in-store-pickup / T3): the
  // only SALE-level items (`requestId` NULL, `saleId` set).
  pickupReminder: 'sale.pickup_reminder',
  pickupExpired: 'sale.pickup_expired',
  pickupExtended: 'sale.pickup_extended',
  /** T6 / S12: the hold lapsed with a payment or a pending receipt; NOT cancelled. */
  pickupExpiredReview: 'sale.pickup_expired_review',
  /** payment-reminders / T1 (S4): unpaid bot sale, AFTER_ORDER / BEFORE_DUE. */
  paymentReminder: 'sale.payment_reminder',
  /**
   * bot-sale-cancel / T1 (S7): staff cancelled a sale created by the bot
   * (origin POS). Once per sale; a bot cancel never produces it.
   */
  saleCanceledByStaff: 'sale.canceled_by_staff',
  /**
   * bot-sale-cancel / T2 (S9; bot contract §7.1–§7.3): the outcome of a
   * CANCELLATION request (approved → the sale was cancelled; rejected → it
   * stays active) and the first approval reminder. Once per (request, type).
   */
  saleCancelApproved: 'sale.cancel_approved',
  saleCancelRejected: 'sale.cancel_rejected',
  saleCancelStillPending: 'sale.cancel_still_pending',
  /**
   * bot-sale-cancel / T3 (S13; bot contract §7.5): the refund of a bot sale
   * reached zero (staff registered the last settlement). Once per refund.
   */
  refundSettled: 'refund.settled',
  /**
   * customer-credit / T2 (S8): the only CUSTOMER-level item (`customerId`
   * set; no request, sale or backorder): one reminder listing every open
   * debt of the customer.
   */
  creditReminder: 'customer.credit_reminder',
  // Restock backorder (restock-backorder / T2b, contract §10): the only
  // BACKORDER-level items (`requestId` and `saleId` NULL, `backorderId` set).
  backorderReserved: 'backorder.reserved',
  backorderReservationReminder: 'backorder.reservation_reminder',
  backorderReservationExpired: 'backorder.reservation_expired',
  backorderCancelledByStaff: 'backorder.cancelled_by_staff',
  backorderEtaUpdated: 'backorder.eta_updated',
  backorderEtaUnavailable: 'backorder.eta_unavailable',
  backorderReservationLost: 'backorder.reservation_lost',
} as const;
export type FeedType = (typeof FEED_TYPE)[keyof typeof FEED_TYPE];

const SALE_FEED_TYPES: readonly string[] = [
  FEED_TYPE.pickupReminder,
  FEED_TYPE.pickupExpired,
  FEED_TYPE.pickupExtended,
  FEED_TYPE.pickupExpiredReview,
  FEED_TYPE.paymentReminder,
  FEED_TYPE.saleCanceledByStaff,
  FEED_TYPE.saleCancelApproved,
  FEED_TYPE.saleCancelRejected,
  FEED_TYPE.saleCancelStillPending,
  FEED_TYPE.refundSettled,
];

/** A sale-level item: it has a `saleId` and no request (no request audit). */
export const isSaleFeedType = (type: string): boolean =>
  SALE_FEED_TYPES.includes(type);

const BACKORDER_FEED_TYPES: readonly string[] = [
  FEED_TYPE.backorderReserved,
  FEED_TYPE.backorderReservationReminder,
  FEED_TYPE.backorderReservationExpired,
  FEED_TYPE.backorderCancelledByStaff,
  FEED_TYPE.backorderEtaUpdated,
  FEED_TYPE.backorderEtaUnavailable,
  FEED_TYPE.backorderReservationLost,
];

/** A backorder-level item: it has a `backorderId`, no request and no sale. */
export const isBackorderFeedType = (type: string): boolean =>
  BACKORDER_FEED_TYPES.includes(type);

const CUSTOMER_FEED_TYPES: readonly string[] = [FEED_TYPE.creditReminder];

/** A customer-level item: it has a `customerId`, no request, sale or backorder. */
export const isCustomerFeedType = (type: string): boolean =>
  CUSTOMER_FEED_TYPES.includes(type);

/** §3.3 and §6.4: 30 days of retention, a 25 s long-poll, 2 per credential. */
export const FEED_LIMITS = {
  retentionDays: 30,
  defaultLimit: 50,
  maxLimit: 50,
  defaultWaitSeconds: 25,
  maxWaitSeconds: 25,
  maxConcurrentPolls: 2,
} as const;

/** `NOTIFY` channel of the feed (R7); the payload is the tenant id only. */
export const FEED_CHANNEL = 'chatbot_feed';

/** The prefix of replies that staff wrote (§3.3 example, §12.14). */
export const TEAM_REPLY_PREFIX = 'Le comparto la respuesta del equipo:';

const bad = (): never => {
  throw new InvalidArgumentError(
    'Invalid feed request',
    'INVALID_FEED_REQUEST',
  );
};

// -------------------------------------------------------------- cursor, query

export const formatCursor = (cursor: bigint): string =>
  cursor.toString().padStart(12, '0');

/** A missing cursor is the start of the retained feed. */
export function parseCursor(raw: unknown): bigint {
  if (raw === undefined) return 0n;
  if (typeof raw !== 'string' || !/^\d{1,18}$/.test(raw)) return bad();
  return BigInt(raw);
}

function parseBounded(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !/^\d{1,3}$/.test(raw)) return bad();
  const value = Number(raw);
  return value < min || value > max ? bad() : value;
}

/** Out-of-range values are a 400, never clamped. */
export function parseFeedQuery(query: {
  after?: unknown;
  limit?: unknown;
  waitSeconds?: unknown;
}): { after: bigint; limit: number; waitSeconds: number } {
  return {
    after: parseCursor(query.after),
    limit: parseBounded(
      query.limit,
      FEED_LIMITS.defaultLimit,
      1,
      FEED_LIMITS.maxLimit,
    ),
    waitSeconds: parseBounded(
      query.waitSeconds,
      FEED_LIMITS.defaultWaitSeconds,
      0,
      FEED_LIMITS.maxWaitSeconds,
    ),
  };
}

// ------------------------------------------------------------------- outcome

export const FEED_OUTCOMES = [
  'PROVIDER_ACCEPTED',
  'DELIVERY_UNKNOWN',
  'DEFERRED_WINDOW_CLOSED',
  'DEFERRED_HUMAN_SESSION',
  'STALE',
  // Restock backorder (T2b, §10): the provider refused the message. Terminal;
  // accepted only for `backorder.*` items, always with a `reason`.
  'PROVIDER_REJECTED',
] as const;
export type FeedOutcome = (typeof FEED_OUTCOMES)[number];

/**
 * The non-terminal outcomes: the delivery stays pending (`ackedAt` NULL) and
 * `pending-deliveries` serves it. The window deferral waits for the customer's
 * next message; the human-session deferral waits for the session to end
 * (`conversation.ended`) or for the next bot-mode turn.
 */
export const DEFERRED_OUTCOMES = [
  'DEFERRED_WINDOW_CLOSED',
  'DEFERRED_HUMAN_SESSION',
] as const;
export type DeferredOutcome = (typeof DEFERRED_OUTCOMES)[number];
export type DeferredReason = 'WINDOW_CLOSED' | 'HUMAN_SESSION';

export const isDeferredOutcome = (
  outcome: string | null | undefined,
): outcome is DeferredOutcome =>
  DEFERRED_OUTCOMES.some((deferred) => deferred === outcome);

/** Why a pending delivery is waiting; `null` for anything that is not a deferral. */
export function deferredReasonOf(
  outcome: string | null | undefined,
): DeferredReason | null {
  if (outcome === 'DEFERRED_WINDOW_CLOSED') return 'WINDOW_CLOSED';
  if (outcome === 'DEFERRED_HUMAN_SESSION') return 'HUMAN_SESSION';
  return null;
}

export interface FeedOutcomeInput {
  attemptId: string;
  outcome: FeedOutcome;
  attemptedAt?: string;
  providerMessageId?: string;
  /** `PROVIDER_REJECTED` only (1 to 280 characters, trimmed). */
  reason?: string;
}

const REASON_MAX = 280;

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CANONICAL_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MESSAGE_ID_MAX = 512;

function readTimestamp(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !CANONICAL_UTC.test(value) ||
    Number.isNaN(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    return bad();
  }
  return value;
}

function readMessageId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MESSAGE_ID_MAX ||
    value.trim() !== value ||
    value.normalize('NFC') !== value ||
    // eslint-disable-next-line no-control-regex -- rejecting C0/DEL/C1 is the point
    /[\u0000-\u001f\u007f-\u009f]/.test(value)
  ) {
    return bad();
  }
  return value;
}

/**
 * Body of `POST /chatbot-api/deliveries/:deliveryId/outcome` (§3.3): exactly
 * `{attemptId, outcome, attemptedAt, providerMessageId?}`. `STALE` is a
 * no-send, so `attemptedAt` is optional there; `providerMessageId` is required
 * for `PROVIDER_ACCEPTED`, optional for `DELIVERY_UNKNOWN`, forbidden otherwise.
 * An unknown key is rejected, never stripped.
 */
export function parseFeedOutcome(body: unknown): FeedOutcomeInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return bad();
  }
  // JSON cannot carry `undefined`, so an undefined value is an absent key.
  const raw = Object.fromEntries(
    Object.entries(body).filter(([, value]) => value !== undefined),
  );
  const allowed = [
    'attemptId',
    'outcome',
    'attemptedAt',
    'providerMessageId',
    'reason',
  ];
  if (Object.keys(raw).some((key) => !allowed.includes(key))) return bad();
  const outcome = FEED_OUTCOMES.find((value) => value === raw.outcome);
  if (!outcome) return bad();
  if (typeof raw.attemptId !== 'string') return bad();
  const attemptId = raw.attemptId.trim().toLowerCase();
  if (!UUID.test(attemptId)) return bad();

  const result: FeedOutcomeInput = { attemptId, outcome };
  if (outcome !== 'STALE' || 'attemptedAt' in raw) {
    result.attemptedAt = readTimestamp(raw.attemptedAt);
  }
  const hasMessageId = 'providerMessageId' in raw;
  if (outcome === 'PROVIDER_ACCEPTED' && !hasMessageId) return bad();
  if (
    hasMessageId &&
    outcome !== 'PROVIDER_ACCEPTED' &&
    outcome !== 'DELIVERY_UNKNOWN'
  ) {
    return bad();
  }
  if (hasMessageId)
    result.providerMessageId = readMessageId(raw.providerMessageId);
  // The reason is required for PROVIDER_REJECTED and forbidden for any other
  // outcome (a stray member is a 400, like a stray providerMessageId).
  if (outcome === 'PROVIDER_REJECTED') {
    if (typeof raw.reason !== 'string') return bad();
    const reason = raw.reason.trim();
    if (reason.length === 0 || reason.length > REASON_MAX) return bad();
    result.reason = reason;
  } else if ('reason' in raw) {
    return bad();
  }
  return result;
}

/** The server derives the idempotency identity; a client hash is never read. */
export function hashFeedOutcome(input: FeedOutcomeInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        attemptId: input.attemptId,
        attemptedAt: input.attemptedAt ?? null,
        outcome: input.outcome,
        providerMessageId: input.providerMessageId ?? null,
        // Only a PROVIDER_REJECTED carries one: the hash of every other
        // outcome stays byte-identical to what the stored ACKs were hashed with.
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      }),
      'utf8',
    )
    .digest('hex');
}

export type OutcomeDecision =
  | 'APPLY'
  | 'REPLAY'
  | 'IDEMPOTENCY_CONFLICT'
  | 'OUTCOME_ALREADY_RECORDED'
  | 'OUTCOME_NOT_ALLOWED';

/**
 * One terminal ACK per delivery, as `HumanDecisionBotOutcome`: the same
 * attempt with the same evidence replays; the same attempt with other evidence
 * is `IDEMPOTENCY_CONFLICT`; another attempt after a terminal outcome is
 * `OUTCOME_ALREADY_RECORDED`. A deferral (`DEFERRED_WINDOW_CLOSED`,
 * `DEFERRED_HUMAN_SESSION`) is not terminal: a later attempt may defer again,
 * for either reason, or end it. The bot never defers a staff cancellation
 * notice (§12.14: a notice that arrives late only annoys the customer, and that
 * holds whichever the reason), so it cannot be left pending.
 */
export function classifyOutcome(
  current: {
    type: string;
    attemptId: string | null;
    evidenceHash: string | null;
    ackedAt: Date | null;
  },
  input: FeedOutcomeInput,
  hash: string,
): OutcomeDecision {
  if (current.attemptId === input.attemptId) {
    return current.evidenceHash === hash ? 'REPLAY' : 'IDEMPOTENCY_CONFLICT';
  }
  if (current.ackedAt) return 'OUTCOME_ALREADY_RECORDED';
  // Restock backorder (T2b): the provider's refusal is for backorder items
  // only; any other item answers 422 like a refused deferral.
  if (
    input.outcome === 'PROVIDER_REJECTED' &&
    !isBackorderFeedType(current.type)
  ) {
    return 'OUTCOME_NOT_ALLOWED';
  }
  if (
    isDeferredOutcome(input.outcome) &&
    (current.type === FEED_TYPE.cancelled ||
      current.type === FEED_TYPE.overdueNotice ||
      // Unit 11: a greeting, a farewell or a template days later only annoys
      // the customer, and the bot is in a human session by definition.
      current.type === FEED_TYPE.conversationStarted ||
      current.type === FEED_TYPE.conversationEnded ||
      current.type === FEED_TYPE.conversationReassigned ||
      current.type === FEED_TYPE.templateRequested ||
      // Unit 14 (S19 Q9): a time change or a reminder delivered later only
      // confuses; a reminder while a person talks is useless.
      current.type === FEED_TYPE.conversationRescheduled ||
      current.type === FEED_TYPE.scheduledReminder ||
      // Pay-in-store hold (T3): a reminder after the deadline, or an expiry or
      // extension notice days later, is useless; nothing waits for a window.
      // payment-reminders / T1: the same for `sale.payment_reminder` (outside
      // the window AFTER_ORDER is ACKed STALE; BEFORE_DUE uses a template).
      isSaleFeedType(current.type) ||
      // customer-credit / T2 (S8): the credit reminder goes by template; a
      // late one only confuses (the next stage carries fresh figures).
      isCustomerFeedType(current.type) ||
      // Restock backorder (T2b): an arrival or expiry notice that waits for a
      // window or a session is stale by the time it is sent (24 h deadline).
      isBackorderFeedType(current.type))
  ) {
    return 'OUTCOME_NOT_ALLOWED';
  }
  // A staff message may wait for the window, never for a human session.
  if (
    current.type === FEED_TYPE.staffMessage &&
    input.outcome === 'DEFERRED_HUMAN_SESSION'
  ) {
    return 'OUTCOME_NOT_ALLOWED';
  }
  // `request.merged` says something to the bot, never to the customer: there is
  // nothing to send, accept or defer. The only thing the bot may report is
  // that it no longer cares (STALE).
  if (current.type === FEED_TYPE.merged && input.outcome !== 'STALE') {
    return 'OUTCOME_NOT_ALLOWED';
  }
  return 'APPLY';
}

// ------------------------------------------------------------------ payloads

export type AnswerSource =
  | {
      subtype: 'RESTOCK';
      legacyId: string;
      productName: string;
      action:
        | 'PROVIDE_RESTOCK_ESTIMATE'
        | 'REPORT_RESTOCK_ESTIMATE_UNAVAILABLE';
      restockDays: number | null;
    }
  | {
      subtype: 'EXPIRATION';
      legacyId: string;
      productName: string;
      action: 'PROVIDE_EXPIRATION_TEXT' | 'REPORT_EXPIRATION_UNAVAILABLE';
      expirationText: string | null;
    }
  | {
      subtype: 'DELIVERY_ZONE';
      legacyId: string;
      zipCode: string;
      zoneType: 'FREE' | 'SURCHARGE' | 'CARRIER_ONLY' | 'DENIED';
      surchargeCents: number | null;
      etaDays: number | null;
    }
  | {
      subtype: 'TRANSFER_RECEIPT';
      legacyId: string;
      status: 'CONFIRMED' | 'REJECTED';
      customerReason: string | null;
    }
  | {
      // shipping-support-policy / T5b: the bot reads the approved quote from
      // `GET /chatbot-api/human-decisions/:legacyId`; the item only says what
      // staff decided (and the charge, for the fallback text).
      subtype: 'SHIPPING_CHARGE';
      legacyId: string;
      outcome: 'APPROVED' | 'REJECTED';
      customerChargeCents: number | null;
    };

export interface AnswerPayload {
  kind: 'DECISION';
  subtype: AnswerSource['subtype'];
  action: string;
  legacyId: string;
  text: string;
  prefix: string | null;
  [field: string]: unknown;
}

const days = (n: number) => `${n} ${n === 1 ? 'día' : 'días'}`;

/** es-MX amount: `$1,250.00 MXN`. */
function money(cents: number): string {
  const pesos = Math.trunc(cents / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `$${pesos}.${String(cents % 100).padStart(2, '0')} MXN`;
}

/**
 * The text `ReceiptReviewService` stores as `customerReason` when staff reject
 * without one (the v1 body). It is the legacy text, verbatim (tú, as stored):
 * the one default for a rejection, so a legacy rejection and a missing reason
 * read the same. A spec pins this copy to the sales module's constant; it is
 * copied, not imported, to keep the domain free of the sales module.
 */
export const LEGACY_DEFAULT_REJECTION_TEXT =
  'No pudimos validar tu comprobante. Por favor envíanos uno nuevo o contáctanos.';

/**
 * `request.answered` payload of a wrapped decision.
 *
 * The chatbot composes the customer message itself, with each customer's
 * tú/usted register (owner decision), **from the structured fields**:
 * `subtype`, `action`, `legacyId` (the id the bot tracks from the create
 * answer) and, per subtype, `productName`, `restockDays`, `zipCode`,
 * `zoneType`, `surchargeCents`, `etaDays`, `customerChargeCents`
 * (SHIPPING_CHARGE approvals), `customerReason` and `staffText`
 * (text staff wrote for the customer, when there is one). `text` and `prefix`
 * are only a fallback, written in usted: `prefix` is the team prefix when
 * `text` is what staff wrote, else `null`.
 */
export function buildAnswerPayload(source: AnswerSource): AnswerPayload {
  const base = { kind: 'DECISION' as const, legacyId: source.legacyId };
  switch (source.subtype) {
    case 'RESTOCK': {
      const name = source.productName;
      const provided =
        source.action === 'PROVIDE_RESTOCK_ESTIMATE' && source.restockDays;
      return {
        ...base,
        subtype: 'RESTOCK',
        action: source.action,
        text: provided
          ? `El producto «${name}» estará disponible en aproximadamente ${days(provided)}.`
          : `Por ahora no tenemos una fecha estimada de reposición para «${name}».`,
        prefix: null,
        productName: name,
        ...(provided ? { restockDays: provided } : {}),
      };
    }
    case 'EXPIRATION': {
      const name = source.productName;
      const text =
        source.action === 'PROVIDE_EXPIRATION_TEXT' && source.expirationText;
      return {
        ...base,
        subtype: 'EXPIRATION',
        action: source.action,
        text:
          text || `Por ahora no tenemos la fecha de caducidad de «${name}».`,
        prefix: text ? TEAM_REPLY_PREFIX : null,
        productName: name,
        ...(text ? { expirationText: text, staffText: text } : {}),
      };
    }
    case 'DELIVERY_ZONE': {
      const { zipCode: zip, zoneType, surchargeCents, etaDays } = source;
      const eta = etaDays ? ` Tiempo estimado: ${days(etaDays)}.` : '';
      const where = `en su código postal (${zip})`;
      // A surcharge of null or 0 is "no amount": never render $0.00.
      const amount = surchargeCents ? money(surchargeCents) : null;
      const text = {
        FREE: `Sí entregamos ${where}, sin costo de envío.${eta}`,
        SURCHARGE: `Sí entregamos ${where} con un cargo de envío ${amount ? `de ${amount}` : 'adicional'}.${eta}`,
        CARRIER_ONLY: `En su código postal (${zip}) el envío es solo por paquetería.${amount ? ` El cargo de envío es de ${amount}.` : ''}${eta}`,
        DENIED: `Por ahora no entregamos ${where}.`,
      }[zoneType];
      return {
        ...base,
        subtype: 'DELIVERY_ZONE',
        action:
          zoneType === 'DENIED'
            ? 'REJECT_DELIVERY_ZONE'
            : 'APPROVE_DELIVERY_ZONE',
        text,
        prefix: null,
        zipCode: zip,
        zoneType,
        ...(surchargeCents === null ? {} : { surchargeCents }),
        ...(etaDays === null ? {} : { etaDays }),
      };
    }
    case 'SHIPPING_CHARGE': {
      if (source.outcome === 'REJECTED') {
        return {
          ...base,
          subtype: 'SHIPPING_CHARGE',
          action: 'REJECT_SHIPPING_CHARGE',
          text: 'Revisamos el envío de su pedido y por ahora no podemos ajustar el cargo de envío.',
          prefix: null,
        };
      }
      const charge = source.customerChargeCents ?? 0;
      return {
        ...base,
        subtype: 'SHIPPING_CHARGE',
        action: 'APPROVE_SHIPPING_CHARGE',
        text:
          charge > 0
            ? `Revisamos el envío de su pedido: el cargo de envío es de ${money(charge)}.`
            : 'Revisamos el envío de su pedido: el envío no tiene costo.',
        prefix: null,
        customerChargeCents: charge,
      };
    }
    case 'TRANSFER_RECEIPT': {
      if (source.status === 'CONFIRMED') {
        return {
          ...base,
          subtype: 'TRANSFER_RECEIPT',
          action: 'CONFIRM_RECEIPT',
          text: 'Le confirmamos la recepción de su comprobante de pago. ¡Gracias!',
          prefix: null,
        };
      }
      // The legacy route stores its default when staff gave no reason: that is
      // not something staff wrote, so no team prefix and no `staffText`.
      const reason = source.customerReason || LEGACY_DEFAULT_REJECTION_TEXT;
      const fromStaff = reason !== LEGACY_DEFAULT_REJECTION_TEXT;
      return {
        ...base,
        subtype: 'TRANSFER_RECEIPT',
        action: 'REJECT_RECEIPT',
        text: reason,
        prefix: fromStaff ? TEAM_REPLY_PREFIX : null,
        customerReason: reason,
        reasonSource: fromStaff ? 'STAFF' : 'DEFAULT',
        ...(fromStaff ? { staffText: reason } : {}),
      };
    }
  }
}

/**
 * `request.answered` of a staff clarification reply (unit 10; §3.3 example
 * `{kind: "CLARIFICATION", text, prefix}`). Same convention as the decision
 * answers (L38): the bot composes the wording with each customer's tú/usted
 * from the structured fields; `text` and `prefix` are an usted fallback.
 * `staffText` is what staff wrote, to relay as written after the team prefix.
 * `replyId` is the message id of this reply: the bot sends it back as
 * `staffReplyId` when it mirrors the message it sent, which is how the mirror
 * attributes the message to the staff member (author STAFF) and not to the bot.
 * There is no `legacyId`: a clarification has no wrapped row; the item's own
 * `requestId` is the id the bot tracks.
 */
export type ClarificationAnswerPayload = {
  kind: 'CLARIFICATION';
  subtype: 'UNKNOWN_QUESTION';
  action: 'REPLY';
  replyId: string;
  text: string;
  prefix: string;
  staffText: string;
};

export function buildClarificationAnswerPayload(input: {
  replyId: string;
  text: string;
}): ClarificationAnswerPayload {
  return {
    kind: 'CLARIFICATION',
    subtype: 'UNKNOWN_QUESTION',
    action: 'REPLY',
    replyId: input.replyId,
    text: input.text,
    prefix: TEAM_REPLY_PREFIX,
    staffText: input.text,
  };
}

/** `request.cancelled` (§12.14): no message of its own; the bot decides. */
export function buildCancelPayload(input: {
  requestId: string;
  reason: string;
  customerNote?: string;
  /**
   * bot-sale-cancel / T1 (S5): `SYSTEM` when the system closed the request
   * (its sale was cancelled, reason `SALE_CANCELED`); staff otherwise.
   */
  cancelledBy?: 'STAFF' | 'SYSTEM';
}): Record<string, unknown> {
  return {
    requestId: input.requestId,
    reason: input.reason,
    cancelledBy: input.cancelledBy ?? 'STAFF',
    ...(input.customerNote ? { customerNote: input.customerNote } : {}),
  };
}

/**
 * `request.merged` (§3.5, agreed with the chatbot): the source request was
 * closed into the target by staff. Ids and the conversation only, no text.
 */
export function buildMergedPayload(input: {
  requestId: string;
  intoRequestId: string;
  conversationRef: string;
}): Record<string, unknown> {
  return {
    requestId: input.requestId,
    intoRequestId: input.intoRequestId,
    conversationRef: input.conversationRef,
  };
}

/**
 * `request.overdue_notice` (§5.4, unit 7c): the request went past the deadline
 * of its active clock. The bot tells the customer ONCE that the team is taking
 * longer than expected; it composes the text itself (tú/usted) from these
 * fields. No names, no staff text: `assigned` says only whether someone holds
 * it. `overdueAt` is the deadline that expired (not the sweep's instant).
 */
export function buildOverdueNoticePayload(input: {
  requestId: string;
  folio: number;
  kind: string;
  subtype: string;
  clock: 'CLAIM' | 'RESOLVE';
  deadlineAt: Date;
  assigned: boolean;
}): Record<string, unknown> {
  return {
    requestId: input.requestId,
    folio: formatFolio(input.folio),
    kind: input.kind,
    subtype: input.subtype,
    clock: input.clock,
    overdueAt: input.deadlineAt.toISOString(),
    assigned: input.assigned,
  };
}

// ------------------------------------------------------- live conversation

/** `conversation.started` (§4.3): the claim committed, epoch N, session STARTING. */
export function buildConversationStartedPayload(input: {
  requestId: string;
  handoffEpoch: number;
  staffFirstName: string | null;
  whatsappWindowClosesAt: Date | null;
}): Record<string, unknown> {
  return {
    requestId: input.requestId,
    handoffEpoch: input.handoffEpoch,
    staffFirstName: input.staffFirstName,
    whatsappWindowClosesAt: input.whatsappWindowClosesAt?.toISOString() ?? null,
  };
}

/** The media of a staff IMAGE/DOCUMENT message (S15 Q5, S16 9). */
export interface StaffMessageMedia {
  type: 'IMAGE' | 'DOCUMENT';
  mediaId: string;
  mimeType: string;
  filename: string | null;
  caption: string | null;
}

/**
 * `conversation.staff_message` (§4.4): TEXT carries `text`; IMAGE/DOCUMENT
 * carry `mediaId`, `mimeType`, `filename` and `caption` (the bot downloads the
 * file with `GET /chatbot-api/media/:id`, scope `media:read`).
 */
export function buildStaffMessagePayload(
  input: {
    requestId: string;
    handoffEpoch: number;
    seq: number;
    messageId: string;
  } & ({ text: string; media?: undefined } | { media: StaffMessageMedia }),
): Record<string, unknown> {
  const head = {
    requestId: input.requestId,
    handoffEpoch: input.handoffEpoch,
    seq: input.seq,
    messageId: input.messageId,
  };
  if (input.media) {
    return {
      ...head,
      type: input.media.type,
      mediaId: input.media.mediaId,
      mimeType: input.media.mimeType,
      filename: input.media.filename,
      caption: input.media.caption,
    };
  }
  return { ...head, type: 'TEXT', text: input.text };
}

/** `template.requested` (§4.5): only the staff button creates it (S16 8). */
export function buildTemplateRequestedPayload(input: {
  requestId: string;
  handoffEpoch: number;
  seq: number;
  messageId: string;
  templateName: string;
  languageCode: string;
}): Record<string, unknown> {
  return {
    requestId: input.requestId,
    handoffEpoch: input.handoffEpoch,
    seq: input.seq,
    messageId: input.messageId,
    templateName: input.templateName,
    languageCode: input.languageCode,
  };
}

/** `conversation.reassigned` (S15 Q2): the bot says "Ahora te atiende <nombre>". */
export function buildConversationReassignedPayload(input: {
  requestId: string;
  handoffEpoch: number;
  staffFirstName: string | null;
}): Record<string, unknown> {
  return {
    requestId: input.requestId,
    handoffEpoch: input.handoffEpoch,
    staffFirstName: input.staffFirstName,
  };
}

/** `conversation.ended` (§4.8, §12.15): no farewell for the start revert. */
export function buildConversationEndedPayload(input: {
  requestId: string;
  handoffEpoch: number;
  reason: 'FINISHED' | 'FORCED' | 'IDLE_TIMEOUT' | 'START_TIMEOUT';
}): {
  requestId: string;
  handoffEpoch: number;
  reason: string;
  farewell: boolean;
  resumeNotice: boolean;
} {
  return {
    requestId: input.requestId,
    handoffEpoch: input.handoffEpoch,
    reason: input.reason,
    farewell: input.reason !== 'START_TIMEOUT',
    // S15 Q1: after a start revert the bot sends a short "seguimos por aquí"
    // ONLY if it already told the customer it was handing over (it greeted).
    resumeNotice: input.reason === 'START_TIMEOUT',
  };
}

/**
 * `conversation.scheduled_reminder` (unit 14, S20 6, 7): the schedule sweep,
 * `REMINDER_LEAD_MINUTES` before `scheduledFor`. `scheduleVersion` is part of
 * the payload because the unique index of the migration keys on it (one
 * reminder per request and scheduled time).
 */
export function buildScheduledReminderPayload(input: {
  requestId: string;
  scheduledFor: Date;
  scheduleVersion: number;
  minutesBefore: number;
  timeZone: string;
  whatsappWindowClosesAt: Date | null;
  requiresTemplateAtStart: boolean;
}): Record<string, unknown> {
  return {
    requestId: input.requestId,
    scheduledFor: input.scheduledFor.toISOString(),
    scheduleVersion: input.scheduleVersion,
    minutesBefore: input.minutesBefore,
    timeZone: input.timeZone,
    whatsappWindowClosesAt: input.whatsappWindowClosesAt?.toISOString() ?? null,
    requiresTemplateAtStart: input.requiresTemplateAtStart,
  };
}

// ------------------------------------------------- pay-in-store hold (T3)

/**
 * The common fields of a `sale.pickup_*` payload. `holdVersion` is the
 * sale's hold version the item belongs to: the partial unique index of the
 * migration keys on it (one item per sale, type and version), and the bot
 * compares it with the live hold (`GET /chatbot-api/checkouts/status`) to
 * drop an item a later change overtook. `conversationRef` is the one chat of
 * the sale customer's phone key, else `null`. `branchName` (T6 / S12) is the
 * display name of the sale's branch (the tenant), a fallback for the bot's
 * templates; `null` only if the branch row cannot be read.
 */
interface PickupPayloadInput {
  saleId: string;
  folio: string | null;
  holdVersion: number;
  conversationRef: string | null;
  branchName: string | null;
}

const pickupBase = (input: PickupPayloadInput) => ({
  saleId: input.saleId,
  folio: input.folio,
  branchName: input.branchName,
});

/** `sale.pickup_reminder` (S3): the hold expires at `holdUntil` (3 h ahead). */
export function buildPickupReminderPayload(
  input: PickupPayloadInput & { holdUntil: Date },
): Record<string, unknown> {
  return {
    ...pickupBase(input),
    holdUntil: input.holdUntil.toISOString(),
    holdVersion: input.holdVersion,
    conversationRef: input.conversationRef,
  };
}

/**
 * `sale.pickup_expired` (S2): the hold lapsed unpaid; the sale was cancelled
 * (by the sweep at the deadline, or by staff with «Vencer apartado ahora»).
 */
export function buildPickupExpiredPayload(
  input: PickupPayloadInput,
): Record<string, unknown> {
  return {
    ...pickupBase(input),
    holdVersion: input.holdVersion,
    conversationRef: input.conversationRef,
  };
}

/**
 * `sale.pickup_expired_review` (T6 / S12): the hold lapsed with a payment or
 * a pending receipt, so the sale was NOT cancelled and staff decide (S4).
 * Same fields as `sale.pickup_expired`.
 */
export function buildPickupExpiredReviewPayload(
  input: PickupPayloadInput,
): Record<string, unknown> {
  return {
    ...pickupBase(input),
    holdVersion: input.holdVersion,
    conversationRef: input.conversationRef,
  };
}

/** Direction of a staff deadline change; an unchanged deadline is EXTENDED. */
export type PickupHoldDirection = 'EXTENDED' | 'SHORTENED';

export function pickupHoldDirection(
  holdUntil: Date,
  previousHoldUntil: Date | null,
): PickupHoldDirection {
  return previousHoldUntil !== null &&
    holdUntil.getTime() < previousHoldUntil.getTime()
    ? 'SHORTENED'
    : 'EXTENDED';
}

/**
 * `sale.pickup_extended` (S5, informational): staff moved the deadline. T6 /
 * S12: `previousHoldUntil` is the deadline before the edit and `direction`
 * compares both (`EXTENDED` when equal).
 */
export function buildPickupExtendedPayload(
  input: PickupPayloadInput & {
    holdUntil: Date;
    previousHoldUntil: Date | null;
  },
): Record<string, unknown> {
  return {
    ...pickupBase(input),
    holdUntil: input.holdUntil.toISOString(),
    previousHoldUntil: input.previousHoldUntil?.toISOString() ?? null,
    direction: pickupHoldDirection(input.holdUntil, input.previousHoldUntil),
    holdVersion: input.holdVersion,
    conversationRef: input.conversationRef,
  };
}

// ------------------------------------------- payment reminders (S25, T1)

/**
 * `sale.payment_reminder` (payment-reminders / T1, S4; exact v0.3 wire
 * contract): an unpaid bot sale. `dueAt` is `Sale.paymentDueAt` (never null:
 * candidates require it); `kind` is the reminder, and the partial unique
 * index of migration 20261220000000 keys on it (one item per sale and kind).
 * No version and no branch name. `conversationRef` is the one chat of the
 * sale customer's phone key, else `null`.
 */
export function buildPaymentReminderPayload(input: {
  saleId: string;
  folio: string | null;
  totalCents: number;
  dueAt: Date;
  conversationRef: string | null;
  kind: 'AFTER_ORDER' | 'BEFORE_DUE';
}): Record<string, unknown> {
  return {
    saleId: input.saleId,
    folio: input.folio,
    totalCents: input.totalCents,
    dueAt: input.dueAt.toISOString(),
    conversationRef: input.conversationRef,
    kind: input.kind,
  };
}

// ------------------------------------------ customer credit reminder (T2)

/** One open sale of a `customer.credit_reminder`. */
export interface CreditReminderPayloadSale {
  saleId: string;
  folio: string | null;
  openDebtCents: number;
  /** Due day YYYY-MM-DD (UTC calendar date of `dueDate`), or null. */
  dueDate: string | null;
  overdue: boolean;
}

/**
 * `customer.credit_reminder` (customer-credit / T2, S8): one reminder per
 * customer and stage listing EVERY open debt. `stages` are the (due day,
 * offset) pairs that triggered it (offset < 0 before the due day, 0 on it,
 * > 0 after); `reminderKey` names them and the partial unique index of
 * migration 20261226000000 keys on it (one item per customer and key).
 * `asOf` is the local business day of the sweep. The phone is the customer's
 * own (`customers.phoneCountryCode` / `phone`; customers without phone get no
 * item); `conversationRef` is the one chat of that phone key, else `null`.
 */
export function buildCreditReminderPayload(input: {
  customerId: string;
  customerFirstName: string;
  customerName: string;
  phoneCountryCode: string;
  phone: string;
  conversationRef: string | null;
  branchName: string | null;
  reminderKey: string;
  asOf: string;
  stages: ReadonlyArray<{ dueDate: string; offsetDays: number }>;
  sales: readonly CreditReminderPayloadSale[];
  totalOpenDebtCents: number;
  overdueDebtCents: number;
}): Record<string, unknown> {
  return {
    customerId: input.customerId,
    customerFirstName: input.customerFirstName,
    customerName: input.customerName,
    phoneCountryCode: input.phoneCountryCode,
    phone: input.phone,
    conversationRef: input.conversationRef,
    branchName: input.branchName,
    reminderKey: input.reminderKey,
    asOf: input.asOf,
    stages: input.stages.map((stage) => ({
      dueDate: stage.dueDate,
      offsetDays: stage.offsetDays,
    })),
    sales: input.sales.map((sale) => ({
      saleId: sale.saleId,
      folio: sale.folio,
      openDebtCents: sale.openDebtCents,
      dueDate: sale.dueDate,
      overdue: sale.overdue,
    })),
    salesCount: input.sales.length,
    totalOpenDebtCents: input.totalOpenDebtCents,
    overdueDebtCents: input.overdueDebtCents,
  };
}

/**
 * `conversation.rescheduled` (unit 14, S20 6): staff changed the time. The bot
 * tells the customer only when the 24 h window is open, else ACKs `STALE`.
 */
export function buildRescheduledPayload(input: {
  requestId: string;
  scheduledFor: Date;
  previousScheduledFor: Date;
  scheduleVersion: number;
  timeZone: string;
  whatsappWindowClosesAt: Date | null;
  requiresTemplateAtStart: boolean;
}): Record<string, unknown> {
  return {
    requestId: input.requestId,
    scheduledFor: input.scheduledFor.toISOString(),
    previousScheduledFor: input.previousScheduledFor.toISOString(),
    scheduleVersion: input.scheduleVersion,
    timeZone: input.timeZone,
    whatsappWindowClosesAt: input.whatsappWindowClosesAt?.toISOString() ?? null,
    requiresTemplateAtStart: input.requiresTemplateAtStart,
  };
}

// ------------------------------------------------ restock backorder (T2b)

/**
 * The common fields of a `backorder.*` payload (contract §10). `version` is the
 * backorder's own `version` when the item was written: the partial unique
 * index `chatbot_feed_items_backorder_stage_uq` keys on it (one item per
 * backorder, type and version, so a retry, a second sweep replica or a repeated
 * call cannot enqueue it twice, while a later reservation of the same backorder
 * after `backorder.reservation_lost` is a new version and a new item). All
 * timestamps are ISO 8601 UTC with `Z`, like every other bot payload.
 * `variantName` is `null` for a product without variants.
 */
export interface BackorderPayloadBase {
  backorderId: string;
  folio: string;
  productName: string;
  variantName: string | null;
  quantity: number;
  branchName: string;
  customerFirstName: string;
  /**
   * The customer's phone, the key of the bot checkout's phone lock (the
   * canonical `customers.phoneCountryCode` / `phone`); `null` when the customer
   * has none. It lets an item with `conversationRef: null` still reach the
   * customer. Only the customer of this very backorder, never another one.
   */
  phoneCountryCode: string | null;
  phone: string | null;
  version: number;
}

const backorderBase = (input: BackorderPayloadBase) => ({
  backorderId: input.backorderId,
  folio: input.folio,
  productName: input.productName,
  variantName: input.variantName,
  quantity: input.quantity,
  branchName: input.branchName,
  customerFirstName: input.customerFirstName,
  phoneCountryCode: input.phoneCountryCode,
  phone: input.phone,
  version: input.version,
});

/** `backorder.reserved`: stock arrived and the backorder holds it for 24 h. */
export function buildBackorderReservedPayload(
  input: BackorderPayloadBase & {
    referencePriceCents: number;
    currentPriceCents: number;
    finalPriceCents: number;
    reservedUntil: Date;
    reminderAt: Date;
  },
): Record<string, unknown> {
  return {
    ...backorderBase(input),
    referencePriceCents: input.referencePriceCents,
    currentPriceCents: input.currentPriceCents,
    finalPriceCents: input.finalPriceCents,
    reservedUntil: input.reservedUntil.toISOString(),
    reminderAt: input.reminderAt.toISOString(),
  };
}

/** `backorder.reservation_reminder`: 3 h before the reservation lapses. */
export function buildBackorderReservationReminderPayload(
  input: BackorderPayloadBase & { reservedUntil: Date },
): Record<string, unknown> {
  return {
    ...backorderBase(input),
    reservedUntil: input.reservedUntil.toISOString(),
  };
}

/** `backorder.reservation_expired`: 24 h without confirming; terminal. */
export function buildBackorderReservationExpiredPayload(
  input: BackorderPayloadBase & { expiredAt: Date },
): Record<string, unknown> {
  return { ...backorderBase(input), expiredAt: input.expiredAt.toISOString() };
}

/** `backorder.cancelled_by_staff`: `reason` is `null` when staff gave none. */
export function buildBackorderCancelledByStaffPayload(
  input: BackorderPayloadBase & { reason: string | null },
): Record<string, unknown> {
  return { ...backorderBase(input), reason: input.reason };
}

/** `backorder.eta_updated`: the new estimate after the overdue re-estimate (T4). */
export function buildBackorderEtaUpdatedPayload(
  input: BackorderPayloadBase & { estimatedAt: Date; restockDays: number },
): Record<string, unknown> {
  return {
    ...backorderBase(input),
    estimatedAt: input.estimatedAt.toISOString(),
    restockDays: input.restockDays,
  };
}

/** `backorder.eta_unavailable`: staff have no new estimate (T4). */
export function buildBackorderEtaUnavailablePayload(
  input: BackorderPayloadBase,
): Record<string, unknown> {
  return backorderBase(input);
}

/**
 * `backorder.reservation_lost`: the reserved lot expired and no valid lot could
 * replace it (Q6). The backorder is `WAITING` again at its original place.
 */
export function buildBackorderReservationLostPayload(
  input: BackorderPayloadBase & { queuePosition: number; estimatedAt: Date },
): Record<string, unknown> {
  return {
    ...backorderBase(input),
    reason: 'LOT_EXPIRED',
    queuePosition: input.queuePosition,
    estimatedAt: input.estimatedAt.toISOString(),
  };
}

/**
 * bot-sale-cancel / T1 — the `refund` block of the sale cancellation items
 * and of the bot's cancel response (bot contract §4.6): what was paid, the
 * deductions (none before T2), the net, what already went back to store
 * credit (0 before T4) and what staff still owe (`netCents =
 * storeCreditedCents + refundPendingCents`). `destination` is null before T3.
 */
export interface SaleCancelRefundBlock {
  refundId: string;
  paidCents: number;
  deductions: Array<{
    kind: 'SHIPPING' | 'PERCENT' | 'MANUAL';
    amountCents: number;
    percent: number | null;
  }>;
  netCents: number;
  storeCreditedCents: number;
  refundPendingCents: number;
  /** T3 — the masked destination (never the full CLABE), or null. */
  destination: MaskedFeedDestination | null;
}

/**
 * bot-sale-cancel / T3 (bot contract §4.3) — a refund destination as the bot
 * sees it: the CLABE never travels, only its last four digits and the bank
 * derived from its prefix.
 */
export type MaskedFeedDestination =
  | {
      type: 'BANK_TRANSFER';
      holderName: string | null;
      bankName: string | null;
      clabeLast4: string;
    }
  | { type: 'STORE_CREDIT' };

/** Common fields of every sale cancellation item (bot contract §7). */
export interface SaleCancelItemBase {
  saleId: string;
  folio: string | null;
  branchName: string | null;
  customerFirstName: string | null;
  phoneCountryCode: string | null;
  phone: string | null;
  conversationRef: string | null;
}

/**
 * `sale.canceled_by_staff` (bot-sale-cancel / T1, S7; bot contract §7.4):
 * staff cancelled from the POS a sale the bot created. The staff note
 * (`cancelNote`) never travels; the phone is personal data (never logged).
 */
export function buildSaleCanceledByStaffPayload(
  input: SaleCancelItemBase & {
    canceledAt: Date;
    cancelReason: string;
    refund: SaleCancelRefundBlock | null;
  },
): Record<string, unknown> {
  return {
    saleId: input.saleId,
    folio: input.folio,
    branchName: input.branchName,
    customerFirstName: input.customerFirstName,
    phoneCountryCode: input.phoneCountryCode,
    phone: input.phone,
    conversationRef: input.conversationRef,
    canceledAt: input.canceledAt.toISOString(),
    cancelReason: input.cancelReason,
    refund: input.refund,
  };
}

/** bot-sale-cancel / T2 — the CANCELLATION request named by a sale item. */
export interface SaleCancelRequestRef {
  requestId: string;
  requestFolio: string;
}

/** `sale.cancel_approved` (bot contract §7.1): staff approved; the sale is cancelled. */
export function buildSaleCancelApprovedPayload(
  input: SaleCancelItemBase &
    SaleCancelRequestRef & {
      canceledAt: Date;
      cancelReason: string;
      refund: SaleCancelRefundBlock | null;
    },
): Record<string, unknown> {
  return {
    ...saleCancelBase(input),
    requestId: input.requestId,
    requestFolio: input.requestFolio,
    canceledAt: input.canceledAt.toISOString(),
    cancelReason: input.cancelReason,
    refund: input.refund,
  };
}

/** `sale.cancel_rejected` (bot contract §7.2): the order stays active. */
export function buildSaleCancelRejectedPayload(
  input: SaleCancelItemBase &
    SaleCancelRequestRef & { rejectedAt: Date; customerReason: string },
): Record<string, unknown> {
  return {
    ...saleCancelBase(input),
    requestId: input.requestId,
    requestFolio: input.requestFolio,
    rejectedAt: input.rejectedAt.toISOString(),
    customerReason: input.customerReason,
  };
}

/** `sale.cancel_still_pending` (bot contract §7.3): the first reminder only. */
export function buildSaleCancelStillPendingPayload(
  input: SaleCancelItemBase & SaleCancelRequestRef & { requestedAt: Date },
): Record<string, unknown> {
  return {
    ...saleCancelBase(input),
    requestId: input.requestId,
    requestFolio: input.requestFolio,
    requestedAt: input.requestedAt.toISOString(),
  };
}

function saleCancelBase(input: SaleCancelItemBase): Record<string, unknown> {
  return {
    saleId: input.saleId,
    folio: input.folio,
    branchName: input.branchName,
    customerFirstName: input.customerFirstName,
    phoneCountryCode: input.phoneCountryCode,
    phone: input.phone,
    conversationRef: input.conversationRef,
  };
}

/** One settlement of a `refund.settled` item (bot contract §7.5). */
export interface RefundSettledSettlement {
  amountCents: number;
  /** The POS method in upper case (`BANK_TRANSFER`, `CASH`, …). */
  method: string;
  reference: string | null;
  settledAt: Date;
}

/**
 * `refund.settled` (bot-sale-cancel / T3, S13; bot contract §7.5): the refund
 * of a bot sale reached zero. `amountCents` = the final net; `method`,
 * `reference`, `settledAt` = the settlement that completed it; `settlements`
 * = every settlement, in order; `destination` = the final one, masked.
 */
export function buildRefundSettledPayload(
  input: SaleCancelItemBase & {
    refundId: string;
    amountCents: number;
    last: RefundSettledSettlement;
    destination: MaskedFeedDestination | null;
    settlements: RefundSettledSettlement[];
  },
): Record<string, unknown> {
  const settlement = (row: RefundSettledSettlement) => ({
    amountCents: row.amountCents,
    method: row.method,
    reference: row.reference,
    settledAt: row.settledAt.toISOString(),
  });
  return {
    ...saleCancelBase(input),
    refundId: input.refundId,
    amountCents: input.amountCents,
    method: input.last.method,
    reference: input.last.reference,
    settledAt: input.last.settledAt.toISOString(),
    destination: input.destination,
    settlements: input.settlements.map(settlement),
  };
}
