/**
 * audit-decisions-r2 / T7 (S9) — driver cash wire shapes (cents, ISO dates).
 */
import type { SaleStatus } from '@prisma/client';

export interface DriverCashPersonDto {
  id: string;
  name: string | null;
}

export interface DriverCashEntryDto {
  id: string;
  /** COLLECTION = a CASH stop payment; SHORTFALL = what a cashier did not
   *  receive from an earlier handover (owner L21), still owed. */
  kind: 'COLLECTION' | 'SHORTFALL';
  routeId: string;
  stopId: string;
  saleId: string;
  saleFolio: string | null;
  /** The CASH payment (COLLECTION); null for a SHORTFALL. */
  salePaymentId: string | null;
  /** SHORTFALL: the received handover that left it; null otherwise. */
  originHandoverId: string | null;
  amountCents: number;
  collectedAt: string;
  /** Set once the driver included it in a (still PENDING) handover. */
  handoverId: string | null;
  /** Refund rule: the sale status at read time. */
  saleStatus: SaleStatus;
  /** Refund obligations registered on the sale (Σ SaleRefund.amountCents). */
  refundedCents: number;
  /** True when the sale was cancelled or has refunds: custody is NOT reduced
   *  (the driver still holds the bills); the manager must review it. */
  flagged: boolean;
}

export interface DriverCashHandoverDto {
  id: string;
  status: 'PENDING' | 'RECEIVED';
  driver: DriverCashPersonDto;
  /** Σ of the custody entries the handover took. */
  expectedCents: number;
  /** What the driver counted. */
  declaredCents: number;
  /** What the cashier counted (null while PENDING). */
  receivedCents: number | null;
  /** received − declared (null while PENDING). */
  differenceCents: number | null;
  /** received − expected (null while PENDING). */
  expectedDifferenceCents: number | null;
  /** max(expected − received, 0): what stayed in the driver's hands as
   *  SHORTFALL entries (owner L21); null while PENDING. */
  shortfallCents: number | null;
  entryCount: number;
  cashSessionId: string | null;
  receivedBy: DriverCashPersonDto | null;
  notes: string | null;
  receiptNotes: string | null;
  createdAt: string;
  receivedAt: string | null;
}

export interface DriverCashBalanceDto {
  driverUserId: string;
  /** Everything still IN_HANDS (available + in a pending handover). */
  pendingCents: number;
  /** IN_HANDS and not yet in any handover: what a new handover would take. */
  availableCents: number;
  /** IN_HANDS inside a PENDING handover (waiting for a cashier). */
  inPendingHandoverCents: number;
  /** Oldest IN_HANDS collection; null when nothing is pending. */
  since: string | null;
  entries: DriverCashEntryDto[];
  pendingHandovers: DriverCashHandoverDto[];
}

export interface DriverCashRouteCustodyDto {
  routeId: string;
  pendingCents: number;
  entryCount: number;
  since: string;
}

export interface DriverCashCustodyItemDto {
  driver: DriverCashPersonDto;
  pendingCents: number;
  inPendingHandoverCents: number;
  entryCount: number;
  since: string;
  flaggedEntries: number;
  routes: DriverCashRouteCustodyDto[];
}

export interface DriverCashCustodyListDto {
  totalPendingCents: number;
  items: DriverCashCustodyItemDto[];
}

export interface DriverCashHandoverListDto {
  items: DriverCashHandoverDto[];
}

export interface RecordStopCollectionInput {
  routeId: string;
  stopId: string;
  saleId: string;
  /** The logged-in user who collected (SalePayment.userId). */
  collectorUserId: string;
  /** The SalePayment ids the collection created (fresh or replayed). */
  paymentIds: readonly string[];
}

export interface CreateDriverCashHandoverInput {
  declaredCents: number;
  notes?: string;
}

export interface ReceiveDriverCashHandoverInput {
  cashSessionId: string;
  receivedCents: number;
  notes?: string;
}
