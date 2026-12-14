/**
 * DOMAIN TYPES: cash-register — closed vocabulary shared by T3/T4 (T1).
 *
 * Pure data contracts only: no Prisma, no NestJS and no repository import.
 * Uppercase method values mirror the DB-oriented `SalePaymentMethod` subset
 * (CASH | CARD_CREDIT | CARD_DEBIT | TRANSFER | VOUCHER | OTHER). Only CASH
 * is physical drawer money (audit-fixes D31). The transaction-bound
 * `ICashLedger` port uses lower-case values; its adapter maps them here.
 */

/** Lifecycle of one cash session. Physical drawer release is NOT a status. */
export type CashSessionStatus = 'OPEN' | 'COUNTING' | 'SUBMITTED' | 'CLOSED';

export const CASH_SESSION_STATUSES: readonly CashSessionStatus[] = [
  'OPEN',
  'COUNTING',
  'SUBMITTED',
  'CLOSED',
];

/** Every ledger event kind that can move session money. */
export type CashMovementKind =
  | 'SALE_PAYMENT'
  | 'SALE_CHANGE'
  | 'REFUND_SETTLEMENT'
  | 'CASH_IN'
  | 'CASH_OUT'
  // audit-decisions-r2 / T7 (S9) — driver cash received into the session.
  | 'DRIVER_HANDOVER'
  // move-sale / T1 (doc 79 §6) — a moved sale's money leaving the origin
  // session (negative) / entering the chosen target session (positive), per
  // non-CREDIT method. A record correction: no physical cash moves.
  | 'SALE_MOVED_OUT'
  | 'SALE_MOVED_IN';

/** Base tender method. Catalog branding is a channel concern, not a method. */
export type CashMethod =
  | 'CASH'
  | 'CARD_CREDIT'
  | 'CARD_DEBIT'
  | 'TRANSFER'
  | 'VOUCHER'
  | 'OTHER';

/** Closed runtime list of {@link CashMethod} (decoders / parsers). */
export const CASH_METHODS: readonly CashMethod[] = [
  'CASH',
  'CARD_CREDIT',
  'CARD_DEBIT',
  'TRANSFER',
  'VOUCHER',
  'OTHER',
];

export function isCashMethodValue(value: unknown): value is CashMethod {
  return (
    typeof value === 'string' &&
    (CASH_METHODS as readonly string[]).includes(value)
  );
}

/** Declaration vs independent verification (S2). */
export type CashCountKind = 'DECLARATION' | 'VERIFICATION';

/** FLOAT is retained as next opening funds; WITHDRAWAL leaves the drawer. */
export type CashHandoverKind = 'WITHDRAWAL' | 'FLOAT';

/**
 * Origin of a movement. `sourceType` + `sourceId` is the uniqueness key that
 * makes replay/duplicates fail closed (S8):
 *   - PAYMENT  -> the underlying payment id (one movement per payment)
 *   - SALE     -> the sale id for change (exactly one change per sale)
 *   - REFUND   -> the actual refund settlement id
 *   - MANUAL   -> a caller-generated movement id (requires a reason)
 *   - DRIVER_HANDOVER -> the received driver cash handover id (S9)
 *   - SALE_MOVE_OUT / SALE_MOVE_IN -> the sale payment id the moved money
 *                  belongs to (doc 79 §6; the payment of the sale that left
 *                  for OUT, the new sale's payment for IN). One type per
 *                  direction (verify H2): a re-moved sale's payment arrived
 *                  by one move (IN) and leaves by the next (OUT).
 */
export type CashSourceType =
  | 'PAYMENT'
  | 'SALE'
  | 'REFUND'
  | 'MANUAL'
  | 'DRIVER_HANDOVER'
  | 'SALE_MOVE_OUT'
  | 'SALE_MOVE_IN';

/** Physical cash is pooled under one channel; non-cash keeps catalog detail. */
export interface CashChannel {
  readonly channelKey: string;
  readonly channelLabel: string;
  readonly method: CashMethod;
}

export interface CashSession {
  readonly id: string;
  readonly tenantId: string;
  readonly registerId: string;
  readonly cashierUserId: string;
  readonly status: CashSessionStatus;
  readonly openingCents: number;
  readonly frozenAt: Date | null;
  readonly drawerReleasedAt: Date | null;
}

export interface CashMovement {
  readonly sessionId: string;
  readonly deltaCents: number;
  readonly method: CashMethod;
  readonly channelKey: string;
  readonly channelLabel: string;
  readonly kind: CashMovementKind;
  readonly sourceType: CashSourceType;
  readonly sourceId: string;
  /** Required for MANUAL movements; ignored otherwise. */
  readonly reason?: string | null;
  /**
   * move-sale (doc 79 §6) — a correction booked after the session closed
   * (SALE_MOVED_OUT only). Never part of the expected cash of that cut.
   * Absent = false.
   */
  readonly afterClose?: boolean;
}

export interface CashCountLine {
  readonly channelKey: string;
  readonly amountCents: number;
}

export interface CashDenominationLine {
  readonly denominationCents: number;
  readonly quantity: number;
}

export interface CashCount {
  readonly sessionId: string;
  readonly kind: CashCountKind;
  readonly revision: number;
  readonly lines: readonly CashCountLine[];
  readonly denominations?: readonly CashDenominationLine[] | null;
  readonly notes?: string | null;
}

export interface CashHandover {
  readonly id: string;
  readonly sessionId: string;
  readonly kind: CashHandoverKind;
  readonly declaredCents: number;
  readonly receivedCents: number | null;
  readonly senderUserId: string;
  readonly receiverUserId: string | null;
  /** Authenticated actor who confirmed receipt; must match the receiver. */
  readonly receiptActorUserId: string | null;
  readonly declaredAt: Date;
  readonly receivedAt: Date | null;
}
