/**
 * move-sale / T1 (doc 79 §2; S7) — why a sale cannot be moved, in words.
 * Pure rules over facts read from real data (sale-move.reader.ts):
 *
 * Sale-level blockers (do not depend on the target), in the doc order:
 *   NOT_CONFIRMED / CANCELED / ALREADY_MOVED — the status (or an existing
 *     SaleMove row). They short-circuit the money / stock checks: a draft
 *     has no payment, a cancelled or moved sale is closed. NO_PERMISSION is
 *     still reported with them.
 *   INVOICED — no invoicing exists yet (doc 77): the fact is always false.
 *   HAS_REFUNDS — any SaleRefund row of the sale.
 *   NOT_FULLY_PAID — debtCents > 0 or paymentStatus ≠ PAID.
 *   HAS_LATER_PAYMENTS — abonos (`sale_payment` idempotency rows) or
 *     «Cobrar todo» payments (collectionId) after the charge.
 *   STORE_CREDIT_PAID — a STORE_CREDIT payment part.
 *   IN_FULFILLMENT — an order (fulfillment mode / delivery method /
 *     delivery PENDING or SHIPPED / AT_DELIVERY stock / pay-in-store hold /
 *     approved shipping or a shipping charge / shipments / route stops /
 *     driver cash custody).
 *   HAS_LOTS / HAS_BULK — a line product with lots (or a lot movement of the
 *     sale) / a bulk line (scale 1000, presentation, soldInBulk product).
 *   HAS_BACKORDERS — a backorder tied to the sale.
 *   PENDING_REQUESTS — a PENDING receipt or an unresolved bot cancellation
 *     request.
 *   CLOSED_TILL_TOO_OLD (T4, L23) — a closed / frozen till holding the money
 *     cut longer ago than the origin branch allows (setting
 *     `saleMove.closedTillCorrectionMaxDays`, default 30, null = no limit).
 *   NO_PERMISSION — no `move:Sale` in the session (origin) branch.
 *
 * Target blockers: SAME_BRANCH, NOT_A_MEMBER and TARGET_INACTIVE
 * short-circuit (nothing more is evaluated or revealed); then NO_PERMISSION
 * (`move:Sale` there) and NO_OPEN_TILL_AT_TARGET (no till of the target the
 * person could register into — see `isWritableTillFor`).
 */
import type {
  SaleDeliveryMethod,
  SaleDeliveryStatus,
  SaleFulfillmentMode,
  SalePaymentIntent,
  SalePaymentStatus,
  SaleStatus,
  StockDeductionMode,
} from '@prisma/client';

export type SaleMoveBlockerCode =
  | 'NOT_CONFIRMED'
  | 'CANCELED'
  | 'ALREADY_MOVED'
  | 'INVOICED'
  | 'HAS_REFUNDS'
  | 'NOT_FULLY_PAID'
  | 'HAS_LATER_PAYMENTS'
  | 'STORE_CREDIT_PAID'
  | 'IN_FULFILLMENT'
  | 'HAS_LOTS'
  | 'HAS_BULK'
  | 'HAS_BACKORDERS'
  | 'PENDING_REQUESTS'
  | 'CLOSED_TILL_TOO_OLD'
  | 'NO_PERMISSION';

export type TargetMoveBlockerCode =
  | 'SAME_BRANCH'
  | 'NOT_A_MEMBER'
  | 'TARGET_INACTIVE'
  | 'NO_PERMISSION'
  | 'NO_OPEN_TILL_AT_TARGET';

export interface MoveBlocker<C extends string = string> {
  code: C;
  message: string;
}

const SALE_MESSAGES: Record<SaleMoveBlockerCode, string> = {
  NOT_CONFIRMED: 'La venta todavía es un borrador.',
  CANCELED: 'La venta está cancelada.',
  ALREADY_MOVED: 'La venta ya se movió a otra sucursal.',
  INVOICED: 'La venta tiene factura.',
  HAS_REFUNDS: 'La venta tiene un reembolso registrado.',
  NOT_FULLY_PAID: 'La venta tiene saldo pendiente (crédito o pago parcial).',
  HAS_LATER_PAYMENTS:
    'La venta tiene abonos o «Cobrar todo» posteriores al cobro.',
  STORE_CREDIT_PAID: 'La venta se pagó (en parte) con saldo a favor.',
  IN_FULFILLMENT:
    'La venta es un pedido con envío, entrega a domicilio, ruta, «recoger en tienda» o apartado.',
  HAS_LOTS: 'La venta lleva productos con lotes.',
  HAS_BULK: 'La venta lleva productos a granel.',
  HAS_BACKORDERS: 'La venta usó pedidos por reposición.',
  PENDING_REQUESTS:
    'La venta tiene comprobantes o solicitudes del bot sin resolver.',
  CLOSED_TILL_TOO_OLD:
    'La caja donde está el dinero de la venta cerró su corte hace demasiado tiempo para corregirla.',
  NO_PERMISSION: 'No tienes el permiso para mover ventas en esta sucursal.',
};

const TARGET_MESSAGES: Record<TargetMoveBlockerCode, string> = {
  SAME_BRANCH: 'La venta ya está en esa sucursal.',
  NOT_A_MEMBER: 'No eres miembro de esa sucursal.',
  TARGET_INACTIVE: 'Esa sucursal está inactiva.',
  NO_PERMISSION: 'No tienes el permiso para mover ventas en esa sucursal.',
  NO_OPEN_TILL_AT_TARGET:
    'No tienes una caja abierta en esa sucursal: abre una para poder mover la venta ahí.',
};

export interface SaleFulfillmentFacts {
  fulfillmentMode: SaleFulfillmentMode | null;
  deliveryMethod: SaleDeliveryMethod | null;
  deliveryStatus: SaleDeliveryStatus;
  stockMode: StockDeductionMode;
  paymentIntent: SalePaymentIntent | null;
  shippingApprovalId: string | null;
  shippingChargeCents: number;
  shipmentCount: number;
  routeStopCount: number;
  driverCustodyCount: number;
}

/** Everything the sale-level rules need, read from real data. */
export interface SaleMoveFacts {
  status: SaleStatus;
  /** A SaleMove row already names this sale as origin. */
  alreadyMoved: boolean;
  /** No invoicing yet (doc 77): always false today. */
  invoiced: boolean;
  refundCount: number;
  debtCents: number;
  paymentStatus: SalePaymentStatus | null;
  laterPaymentCount: number;
  storeCreditPaymentCount: number;
  fulfillment: SaleFulfillmentFacts;
  hasLots: boolean;
  hasBulk: boolean;
  backorderCount: number;
  pendingReceiptCount: number;
  pendingCancellationRequestCount: number;
  /** `move:Sale` in the session (origin) branch. */
  canMoveInOrigin: boolean;
  /**
   * move-sale / T4 (L23) — the origin branch's limit in days when a closed /
   * frozen till holding the sale's money is older than it (CLOSED_TILL_TOO_OLD);
   * absent / null otherwise.
   */
  closedTillTooOldMaxDays?: number | null;
}

const DAY_MS = 86_400_000;

/**
 * move-sale / T4 (L23, owner 2026-12-14) — a closed or frozen origin till is
 * corrected by a move only within `maxDays` after its cut (`closedAt`, or
 * `frozenAt` while still counting). `null` limit = no limit; no closed till →
 * never too old. Exactly `maxDays` is still allowed.
 */
export function closedTillTooOld(
  oldestClosedAt: Date | null,
  maxDays: number | null,
  now: Date,
): boolean {
  if (oldestClosedAt === null || maxDays === null) return false;
  return now.getTime() - oldestClosedAt.getTime() > maxDays * DAY_MS;
}

const saleBlocker = (
  code: SaleMoveBlockerCode,
): MoveBlocker<SaleMoveBlockerCode> => ({ code, message: SALE_MESSAGES[code] });

const targetBlocker = (
  code: TargetMoveBlockerCode,
): MoveBlocker<TargetMoveBlockerCode> => ({
  code,
  message: TARGET_MESSAGES[code],
});

export function isInFulfillment(f: SaleFulfillmentFacts): boolean {
  return (
    f.fulfillmentMode !== null ||
    f.deliveryMethod !== null ||
    f.deliveryStatus === 'PENDING' ||
    f.deliveryStatus === 'SHIPPED' ||
    f.stockMode === 'AT_DELIVERY' ||
    f.paymentIntent !== null ||
    f.shippingApprovalId !== null ||
    f.shippingChargeCents > 0 ||
    f.shipmentCount > 0 ||
    f.routeStopCount > 0 ||
    f.driverCustodyCount > 0
  );
}

export function computeSaleBlockers(
  facts: SaleMoveFacts,
): MoveBlocker<SaleMoveBlockerCode>[] {
  const codes: SaleMoveBlockerCode[] = [];
  const statusCode: SaleMoveBlockerCode | null =
    facts.status === 'DRAFT'
      ? 'NOT_CONFIRMED'
      : facts.status === 'CANCELED'
        ? 'CANCELED'
        : facts.status === 'MOVED' || facts.alreadyMoved
          ? 'ALREADY_MOVED'
          : null;
  if (statusCode) {
    codes.push(statusCode);
  } else {
    if (facts.invoiced) codes.push('INVOICED');
    if (facts.refundCount > 0) codes.push('HAS_REFUNDS');
    if (facts.debtCents > 0 || facts.paymentStatus !== 'PAID')
      codes.push('NOT_FULLY_PAID');
    if (facts.laterPaymentCount > 0) codes.push('HAS_LATER_PAYMENTS');
    if (facts.storeCreditPaymentCount > 0) codes.push('STORE_CREDIT_PAID');
    if (isInFulfillment(facts.fulfillment)) codes.push('IN_FULFILLMENT');
    if (facts.hasLots) codes.push('HAS_LOTS');
    if (facts.hasBulk) codes.push('HAS_BULK');
    if (facts.backorderCount > 0) codes.push('HAS_BACKORDERS');
    if (
      facts.pendingReceiptCount > 0 ||
      facts.pendingCancellationRequestCount > 0
    )
      codes.push('PENDING_REQUESTS');
    if (
      facts.closedTillTooOldMaxDays !== undefined &&
      facts.closedTillTooOldMaxDays !== null
    )
      codes.push('CLOSED_TILL_TOO_OLD');
  }
  if (!facts.canMoveInOrigin) codes.push('NO_PERMISSION');
  return codes.map((code) =>
    code === 'CLOSED_TILL_TOO_OLD'
      ? {
          code,
          message: `La caja donde está el dinero de la venta cerró su corte hace más de ${facts.closedTillTooOldMaxDays} días (límite de la sucursal): ya no se puede corregir moviendo la venta.`,
        }
      : saleBlocker(code),
  );
}

export interface TargetMoveFacts {
  originTenantId: string;
  targetTenantId: string;
  /** BranchAuthority.accessIn outcome. */
  access: 'OK' | 'NOT_A_MEMBER' | 'TARGET_INACTIVE';
  /** `move:Sale` there (only meaningful when access is OK). */
  canMoveInTarget: boolean;
  /** OPEN, non-frozen sessions there the person may register into. */
  writableTillCount: number;
}

export function computeTargetBlockers(
  facts: TargetMoveFacts,
): MoveBlocker<TargetMoveBlockerCode>[] {
  if (facts.targetTenantId === facts.originTenantId)
    return [targetBlocker('SAME_BRANCH')];
  if (facts.access === 'NOT_A_MEMBER') return [targetBlocker('NOT_A_MEMBER')];
  if (facts.access === 'TARGET_INACTIVE')
    return [targetBlocker('TARGET_INACTIVE')];
  const codes: TargetMoveBlockerCode[] = [];
  if (!facts.canMoveInTarget) codes.push('NO_PERMISSION');
  if (facts.writableTillCount === 0) codes.push('NO_OPEN_TILL_AT_TARGET');
  return codes.map(targetBlocker);
}

/**
 * The cash ledger's rule for who may bind POS money to a session (mirrored
 * from src/cash-register/infrastructure/cash-adapter-ledger.ts
 * `assertOpenSession` + cash-session.policy.ts
 * `assertOperationalWriteAllowed`): the session is OPEN and not frozen
 * (no count started), and its owner (`cashierUserId`) is the actor. The
 * actor's active membership is checked by the caller (BranchAuthority).
 */
export function isWritableTillFor(
  session: {
    status: string;
    frozenAt: Date | null;
    cashierUserId: string;
  },
  actorId: string,
): boolean {
  return (
    session.status === 'OPEN' &&
    session.frozenAt === null &&
    session.cashierUserId === actorId
  );
}
