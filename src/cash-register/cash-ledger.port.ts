/** Transaction-bound bridge: sales owns payment writes; cash owns custody. */
export const CASH_LEDGER = Symbol('CASH_LEDGER');

export type CashPaymentMethod =
  | 'cash'
  | 'card_credit'
  | 'card_debit'
  | 'transfer'
  // audit-fixes D31 — non-cash tenders (never physical drawer cash).
  | 'voucher'
  | 'other';

export interface CashLedgerPayment {
  paymentId: string;
  method: CashPaymentMethod;
  amountCents: number;
  metadataJson?: unknown;
}

/** Every method requires the caller's existing TenantPrismaService transaction. */
export interface ICashLedger {
  /** Locks the session before sales/refund locks and checks tenant, owner and OPEN. */
  assertOpenSession(sessionId: string, actorId: string): Promise<void>;

  recordPayments(input: {
    sessionId: string;
    actorId: string;
    saleId: string;
    payments: readonly CashLedgerPayment[];
    changeDueCents: number;
    occurredAt: Date;
  }): Promise<void>;

  recordRefund(input: {
    sessionId: string;
    actorId: string;
    settlementId: string;
    amountCents: number;
    method: CashPaymentMethod;
    occurredAt: Date;
  }): Promise<void>;

  /**
   * audit-decisions-r2 / T7 (S9) — a received driver cash handover enters
   * the actor's OWN OPEN session as one positive CASH `DRIVER_HANDOVER`
   * movement (source = the handover id; a zero receipt writes nothing).
   * Same session lock, owner and OPEN checks as the POS paths.
   */
  recordDriverHandover(input: {
    sessionId: string;
    actorId: string;
    handoverId: string;
    receivedCents: number;
    occurredAt: Date;
  }): Promise<void>;

  /**
   * move-sale / T2 (doc 79 §6) — a moved sale's money: OUT of the origin
   * session (any owner) as SALE_MOVED_OUT — T3: of an OPEN session a normal
   * row; of a frozen (counting / submitted) or CLOSED one a post-close
   * correction (`afterClose`, never part of its expected cash or its cut;
   * decided under the session lock) — or IN to the
   * actor's own OPEN target session as SALE_MOVED_IN; one row per payment
   * (`amountCents` = what it left in the till, cash net of change; zero
   * skipped), source SALE_MOVE_OUT / SALE_MOVE_IN + the payment id (one
   * type per direction: a re-moved sale's payment has both), `reason` the
   * move reason.
   * Requires the caller's transaction bound to that session's tenant.
   */
  recordSaleMove(input: {
    direction: 'OUT' | 'IN';
    sessionId: string;
    actorId: string;
    reason: string;
    payments: readonly CashLedgerPayment[];
    occurredAt: Date;
  }): Promise<void>;
}
