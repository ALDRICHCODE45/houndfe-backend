/**
 * cash-register-closing / T5 — receipt wire contract (S7).
 *
 * The `CASH_APPLICATION` port answers a `{ kind: 'CLOSING'; id }` query with
 * an envelope whose `snapshot` value is the frozen domain
 * `CashClosingSnapshot` JSON plus a few optional presentation extras. This
 * file declares that envelope as PARSED (post-validation) types — a
 * `CashClosingReceipt` only ever exists after
 * `parseCashClosingReceipt()` has proven every field.
 *
 * The snapshot type `extends` the domain `CashClosingSnapshot` so the
 * receipt cannot drift from the frozen cut keys: the parser is forced to
 * produce exactly `sessionId`, `tenantId`, `registerId`, `folio`,
 * `cashierUserId`, `openingCents`, `expectedCents`, `declaredCents`,
 * `verifiedCents`, `verifierUserId`, `channels`, `handovers`, `countedAt`,
 * `verifiedAt`, `closedAt`, `closedByUserId`.
 *
 * Optional extras (`registerName`, actor names, notes, `openedAt`) are
 * normalized to `string | null` — never guessed — and are used ONLY for
 * display. No live lookup or catalog read ever touches this receipt.
 */
import type { CashMethod } from '../../cash-register/domain/cash-register.types';
import type {
  CashClosingSnapshot,
  CashSnapshotHandover,
} from '../../cash-register/domain/cash-snapshot';

/**
 * Handover as PARSED for the PDF: the optional frozen display names
 * (pdf-a4-redesign T2) are normalized to `string | null`. `null` means the
 * snapshot has no name for that actor — the template prints «Usuario sin
 * nombre», never the user id.
 */
export interface CashClosingReceiptHandover extends CashSnapshotHandover {
  readonly senderName: string | null;
  readonly receiverName: string | null;
  readonly receiptActorName: string | null;
}

/** audit-fixes CAJA-08 — one noted declaration revision, oldest first. */
export interface CashClosingReceiptDeclarationNote {
  readonly revision: number;
  readonly notes: string;
  readonly actorUserId: string;
  readonly actorName: string | null;
  readonly createdAt: string;
}

/** audit-fixes CAJA-11 — one sale with movements in the closed session. */
export interface CashClosingReceiptSale {
  readonly saleId: string;
  readonly saleFolio: string | null;
  readonly paymentsCents: number;
  readonly changeCents: number;
  readonly refundsCents: number;
  readonly cashNetCents: number;
  readonly firstOccurredAt: string;
  /**
   * smoke SMOKE-03 — sale status frozen with the cut; `null` on lines frozen
   * before it (printed without marks, as before).
   */
  readonly saleStatus: CashClosingReceiptSaleStatus | null;
  /** smoke SMOKE-03 — refund still owed when frozen; `null` on older lines. */
  readonly pendingRefundCents: number | null;
  /**
   * move-sale / T2 — money of the sale moved OUT of this session (origin
   * of a move) / INTO it (target), non-negative; present only when non-zero.
   */
  readonly movedOutCents?: number;
  readonly movedInCents?: number;
}

/** move-sale / T2 (H2) — + MOVED (the origin sale of a move). */
export type CashClosingReceiptSaleStatus =
  | 'DRAFT'
  | 'CONFIRMED'
  | 'CANCELED'
  | 'MOVED';

/** audit-fixes CAJA-11 — one manual cash entry (CASH_IN) or exit (CASH_OUT). */
export interface CashClosingReceiptManualMovement {
  readonly movementId: string;
  readonly kind: 'CASH_IN' | 'CASH_OUT';
  readonly deltaCents: number;
  readonly reason: string | null;
  readonly actorUserId: string;
  readonly actorName: string | null;
  readonly occurredAt: string;
}

/**
 * audit-decisions-r2 / T7 (S9) — driver cash received into the session
 * (CashMovement DRIVER_HANDOVER). `expectedCents`/`declaredCents` are what
 * the custody ledger said and what the driver declared.
 */
export interface CashClosingReceiptDriverHandover {
  readonly movementId: string;
  readonly handoverId: string;
  readonly driverUserId: string | null;
  readonly driverName: string | null;
  readonly receivedByUserId: string;
  readonly receivedByName: string | null;
  readonly expectedCents: number | null;
  readonly declaredCents: number | null;
  readonly receivedCents: number;
  readonly occurredAt: string;
}

/**
 * Frozen snapshot plus the agreed optional presentation extras.
 *
 * Every extra is `string | null` after parsing; `null` means "the snapshot
 * did not offer it", never "look it up live".
 */
export interface CashClosingReceiptSnapshot extends CashClosingSnapshot {
  /** Handovers with their optional frozen actor names (old snapshots: null). */
  readonly handovers: readonly CashClosingReceiptHandover[];
  /** Human label for the register captured at closing time, if offered. */
  readonly registerName: string | null;
  /** Cashier display name captured at closing time, if offered. */
  readonly cashierName: string | null;
  /** Verifier display name captured at closing time, if offered. */
  readonly verifierName: string | null;
  /** Closer display name captured at closing time, if offered. */
  readonly closedByName: string | null;
  /** Declarant's own explanation for any difference. */
  readonly declarationNotes: string | null;
  /**
   * audit-fixes CAJA-08 — every noted declaration revision (original and
   * later annotations). `[]` for snapshots frozen before it; the template
   * then falls back to `declarationNotes`.
   */
  readonly declarationNoteHistory: readonly CashClosingReceiptDeclarationNote[];
  /**
   * audit-fixes CAJA-11 — session sales. `null` = the snapshot was frozen
   * before sales were captured (the section is not printed: «no sales» would
   * be false); `[]` = frozen with no sales.
   */
  readonly sales: readonly CashClosingReceiptSale[] | null;
  /** audit-fixes CAJA-11 — manual cash in/out; `null` on older snapshots. */
  readonly manualMovements: readonly CashClosingReceiptManualMovement[] | null;
  /** audit-decisions-r2 S9 — driver cash received; `null` on older snapshots. */
  readonly driverHandovers:
    | readonly CashClosingReceiptDriverHandover[]
    | null;
  /** Verifier's independent explanation for any difference. */
  readonly verificationNotes: string | null;
  /** Closer's closing notes. */
  readonly closingNotes: string | null;
  /**
   * Session opening time (ISO, verbatim), frozen by CLOSE since
   * cash-redesign-reads T2. `null` for snapshots frozen before it — never
   * looked up live.
   */
  readonly openedAt: string | null;
}

/**
 * move-sale / T3 (doc 79 §6, §7) — a correction booked after the cut (a sale
 * moved to another branch after its till closed). Read BESIDE the frozen
 * snapshot: never part of it.
 */
export interface CashClosingReceiptCorrection {
  readonly movementId: string;
  readonly kind: 'SALE_MOVED_OUT';
  readonly saleId: string | null;
  readonly saleFolio: string | null;
  readonly target: {
    readonly tenantId: string;
    readonly branchName: string | null;
    readonly saleFolio: string | null;
  } | null;
  readonly method: CashMethod;
  readonly channelKey: string;
  readonly channelLabel: string;
  readonly amountCents: number;
  readonly deltaCents: number;
  readonly by: { readonly userId: string; readonly name: string | null };
  readonly at: string;
  readonly reason: string | null;
}

/** move-sale / T3 — one channel of the informative difference. */
export interface CashClosingReceiptCorrectedChannel {
  readonly channelKey: string;
  readonly channelLabel: string;
  readonly method: CashMethod;
  readonly differenceCents: number;
  readonly correctionsCents: number;
  readonly differenceWithCorrectionsCents: number;
}

/** move-sale / T3 — «diferencia con correcciones» (informative). */
export interface CashClosingReceiptDifferenceWithCorrections {
  readonly informative: true;
  readonly expectedCashCents: number;
  readonly correctionsCashCents: number;
  readonly expectedCashWithCorrectionsCents: number;
  readonly differenceCents: number;
  readonly differenceWithCorrectionsCents: number;
  readonly channels: readonly CashClosingReceiptCorrectedChannel[];
}

/** Validated closing envelope handed to the A4 template. */
export interface CashClosingReceipt {
  /** Closing id (`CashClosing` row id). */
  readonly id: string;
  /** Session id echoed by the envelope; must equal the snapshot session id. */
  readonly sessionId: string;
  /** Folio echoed by the envelope; must equal the snapshot folio. */
  readonly folio: string;
  /** Envelope creation instant (ISO string, kept verbatim). */
  readonly createdAt: string;
  /** The frozen cut snapshot plus optional display extras. */
  readonly snapshot: CashClosingReceiptSnapshot;
  /**
   * move-sale / T3 — corrections booked after the cut (`[]` when none or
   * when the envelope predates them). Live, by design: the cut stays frozen.
   */
  readonly postCloseCorrections: readonly CashClosingReceiptCorrection[];
  /** move-sale / T3 — informative difference; `null` without corrections. */
  readonly differenceWithCorrections: CashClosingReceiptDifferenceWithCorrections | null;
}

/** Props for `CashClosingA4Document`. */
export interface CashClosingPdfDocumentProps {
  readonly receipt: CashClosingReceipt;
}

/** Custody totals split by `FLOAT` (retained) vs `WITHDRAWAL` (leaves). */
export interface CashHandoverTotals {
  readonly floatDeclaredCents: number;
  readonly floatReceivedCents: number;
  readonly floatPendingCount: number;
  readonly withdrawalDeclaredCents: number;
  readonly withdrawalReceivedCents: number;
  readonly withdrawalPendingCount: number;
}
