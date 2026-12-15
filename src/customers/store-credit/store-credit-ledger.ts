/**
 * bot-sale-cancel / T4 (S11, owner L5; doc 74 §7–§8, bot contract §8) — the
 * customer store credit ledger («saldo a favor»): a per-customer balance
 * (`customers.storeCreditBalanceCents`, never negative, never expires) and
 * its append-only movements (`customer_store_credit_movements`).
 *
 * Every write goes through `applyStoreCreditMovement` on the caller's
 * transaction:
 *
 *   1. the customer row is locked `FOR NO KEY UPDATE` (the lock of the credit
 *      charge: same-customer writers serialize, the FK key-share of unrelated
 *      sale writes is not blocked). Callers that also lock sales take the
 *      customer FIRST (order customer → sale, like the POS charge and the bot
 *      checkout); re-locking in the same transaction is a no-op;
 *   2. the balance is read under that lock; a debit above it is refused with
 *      422 STORE_CREDIT_INSUFFICIENT {availableCents} (also under `details`)
 *      and nothing is written;
 *   3. the balance and the movement row are written (CHECKs: balance ≥ 0,
 *      amount ≠ 0, balanceAfter ≥ 0 — the database backstop).
 *
 * Plain functions over a tenant client (no module dependency), so the sales
 * flows (charge, cancellation, refunds) and the customers routes share them.
 */
import { Prisma, type StoreCreditMovementType } from '@prisma/client';
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { customerMovedError } from '../domain/customer-moved.error';

type TenantClient = ReturnType<TenantPrismaService['getClient']>;

export type { StoreCreditMovementType };

export interface StoreCreditMovementInput {
  customerId: string;
  type: StoreCreditMovementType;
  /** Signed: credit > 0, debit < 0 (never 0). */
  amountCents: number;
  saleId?: string | null;
  refundId?: string | null;
  reason?: string | null;
  /** Staff actor; null / omitted = automatic (cancellation, bot checkout). */
  byUserId?: string | null;
}

export interface StoreCreditMovementRow {
  id: string;
  seq: number;
  customerId: string;
  type: StoreCreditMovementType;
  amountCents: number;
  balanceAfterCents: number;
  saleId: string | null;
  refundId: string | null;
  reason: string | null;
  byUserId: string | null;
  createdAt: Date;
}

/** 422 STORE_CREDIT_INSUFFICIENT {availableCents} (root + `details`). */
export function storeCreditInsufficient(
  availableCents: number,
): BusinessRuleViolationError {
  return new BusinessRuleViolationError(
    'STORE_CREDIT_INSUFFICIENT',
    'STORE_CREDIT_INSUFFICIENT',
    { availableCents, details: { availableCents } },
  );
}

/** 422 STORE_CREDIT_CUSTOMER_REQUIRED — store credit needs a customer. */
export function storeCreditCustomerRequired(): BusinessRuleViolationError {
  return new BusinessRuleViolationError(
    'STORE_CREDIT_CUSTOMER_REQUIRED',
    'STORE_CREDIT_CUSTOMER_REQUIRED',
  );
}

/**
 * Locks the customer row (`FOR NO KEY UPDATE`) and returns its balance, or
 * null when the customer does not exist in this tenant.
 */
export async function lockStoreCreditBalance(
  tx: TenantClient,
  tenantId: string,
  customerId: string,
): Promise<number | null> {
  const rows = await tx.$queryRaw<Array<{ balance: number }>>(Prisma.sql`
    SELECT "storeCreditBalanceCents" AS "balance"
    FROM "customers"
    WHERE "id" = ${customerId} AND "tenantId" = ${tenantId}
    FOR NO KEY UPDATE`);
  return rows.length === 0 ? null : Number(rows[0].balance);
}

/**
 * move-user-customer / T10 (doc 80 §4.4) — the staff store-credit routes
 * (adjustment, payout) refuse a customer archived by a move with 409
 * CUSTOMER_MOVED. Takes the ledger's own lock (`FOR NO KEY UPDATE`, which
 * waits for a move holding the row `FOR UPDATE`) and reads `movedTo` on the
 * locked row, so a move can neither slip in after the check nor be missed.
 * Returns the balance like `lockStoreCreditBalance` (null = no row); the
 * ledger write that follows re-locks in the same transaction (a no-op).
 */
export async function lockStoreCreditBalanceNotMoved(
  tx: TenantClient,
  tenantId: string,
  customerId: string,
): Promise<number | null> {
  const rows = await tx.$queryRaw<
    Array<{
      balance: number;
      movedToTenantId: string | null;
      movedToCustomerId: string | null;
    }>
  >(Prisma.sql`
    SELECT "storeCreditBalanceCents" AS "balance", "movedToTenantId", "movedToCustomerId"
    FROM "customers"
    WHERE "id" = ${customerId} AND "tenantId" = ${tenantId}
    FOR NO KEY UPDATE`);
  const row = rows[0];
  if (!row) return null;
  if (row.movedToTenantId && row.movedToCustomerId) {
    const target = await tx.tenant.findUnique({
      where: { id: row.movedToTenantId },
      select: { name: true },
    });
    throw customerMovedError({
      tenantId: row.movedToTenantId,
      name: target?.name ?? '',
      customerId: row.movedToCustomerId,
    });
  }
  return Number(row.balance);
}

/**
 * Appends one movement and moves the balance, under the customer row lock.
 * A debit above the balance → 422 STORE_CREDIT_INSUFFICIENT; an unknown
 * customer → 404-style CUSTOMER_NOT_FOUND (callers check existence first
 * when they need another answer).
 */
export async function applyStoreCreditMovement(
  tx: TenantClient,
  tenantId: string,
  input: StoreCreditMovementInput,
): Promise<StoreCreditMovementRow> {
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents === 0) {
    throw new Error('store credit movement amount must be a non-zero integer');
  }
  const balance = await lockStoreCreditBalance(tx, tenantId, input.customerId);
  if (balance === null) {
    throw new BusinessRuleViolationError(
      'CUSTOMER_NOT_FOUND',
      'CUSTOMER_NOT_FOUND',
    );
  }
  const next = balance + input.amountCents;
  if (next < 0) throw storeCreditInsufficient(balance);
  if (next > 2_147_483_647) {
    throw new BusinessRuleViolationError(
      'STORE_CREDIT_OUT_OF_RANGE',
      'STORE_CREDIT_OUT_OF_RANGE',
    );
  }
  await tx.$executeRaw(Prisma.sql`
    UPDATE "customers" SET "storeCreditBalanceCents" = ${next}
    WHERE "id" = ${input.customerId} AND "tenantId" = ${tenantId}`);
  return tx.customerStoreCreditMovement.create({
    data: {
      tenantId,
      customerId: input.customerId,
      type: input.type,
      amountCents: input.amountCents,
      balanceAfterCents: next,
      saleId: input.saleId ?? null,
      refundId: input.refundId ?? null,
      reason: input.reason ?? null,
      byUserId: input.byUserId ?? null,
    },
  });
}

/** The public movement `kind` of doc 74 §8.1 (the DB type, refined). */
export type StoreCreditMovementKind =
  | 'REFUND_CREDIT'
  | 'SALE_PAYMENT_RETURN'
  | 'SALE_PAYMENT'
  | 'MANUAL_ADD'
  | 'MANUAL_SUBTRACT'
  | 'PAYOUT';

export function movementKind(
  type: StoreCreditMovementType,
  amountCents: number,
): StoreCreditMovementKind {
  switch (type) {
    case 'REFUND_CREDIT':
      return 'REFUND_CREDIT';
    case 'SALE_CANCEL_RESTORE':
      return 'SALE_PAYMENT_RETURN';
    case 'SALE_DEBIT':
      return 'SALE_PAYMENT';
    case 'MANUAL_ADJUST':
      return amountCents > 0 ? 'MANUAL_ADD' : 'MANUAL_SUBTRACT';
    case 'PAYOUT_TO_TRANSFER':
      return 'PAYOUT';
  }
}

export interface StoreCreditMovementView {
  id: string;
  kind: StoreCreditMovementKind;
  amountCents: number;
  balanceAfterCents: number;
  reason: string | null;
  /**
   * linked-customers / T13b (doc 76 §9.7) — `branch` only on a movement of
   * this ledger written by ANOTHER sucursal's sale (cross-branch use or its
   * cancellation): that sucursal; `folio` is then that sale's folio.
   */
  sale: {
    id: string;
    folio: string | null;
    branch?: { tenantId: string; name: string };
  } | null;
  refundId: string | null;
  byUser: { id: string; name: string } | null;
  at: string;
}

interface CrossSaleRow {
  movementId: string;
  tenantId: string;
  name: string;
  folio: string | null;
}

/**
 * linked-customers / T13b — the other sucursal's sale (folio + sucursal
 * name) of movements of THIS ledger written by a cross-branch use / its
 * cancellation, joined through the inter-branch row that names this
 * sucursal as the source — the DEBTOR since the T14 direction fix (its
 * balance was used, it owes the selling sucursal, the creditor) — and the
 * movement as `sourceMovementId`. Raw SQL with explicit tenants (the sale is
 * in another sucursal); `saleId` narrows it through its index.
 */
async function readCrossSales(
  tx: TenantClient,
  tenantId: string,
  rows: readonly StoreCreditMovementRow[],
): Promise<Map<string, CrossSaleRow>> {
  if (rows.length === 0) return new Map();
  const saleIds = [...new Set(rows.map((row) => row.saleId!))];
  const movementIds = rows.map((row) => row.id);
  const found = await tx.$queryRaw<CrossSaleRow[]>(Prisma.sql`
    SELECT ib."sourceMovementId" AS "movementId",
           ib."creditorTenantId" AS "tenantId", t."name", s."folio"
    FROM "inter_branch_store_credit_movements" ib
    JOIN "tenants" t ON t."id" = ib."creditorTenantId"
    LEFT JOIN "sales" s
      ON s."id" = ib."saleId" AND s."tenantId" = ib."creditorTenantId"
    WHERE ib."debtorTenantId" = ${tenantId}
      AND ib."saleId" = ANY(${saleIds})
      AND ib."sourceMovementId" = ANY(${movementIds})
      AND ib."kind" IN ('USE', 'REVERSAL')`);
  return new Map(found.map((row) => [row.movementId, row]));
}

/** Movement rows → the doc 74 §8.1 view (sale folio and actor name joined). */
export async function toMovementViews(
  tx: TenantClient,
  tenantId: string,
  rows: readonly StoreCreditMovementRow[],
): Promise<StoreCreditMovementView[]> {
  const saleIds = [
    ...new Set(rows.flatMap((row) => (row.saleId ? [row.saleId] : []))),
  ];
  const userIds = [
    ...new Set(rows.flatMap((row) => (row.byUserId ? [row.byUserId] : []))),
  ];
  const sales: Array<{ id: string; folio: string | null }> =
    saleIds.length === 0
      ? []
      : await tx.sale.findMany({
          where: { tenantId, id: { in: saleIds } },
          select: { id: true, folio: true },
        });
  const users: Array<{ id: string; name: string }> =
    userIds.length === 0
      ? []
      : await tx.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true },
        });
  const folioOf = new Map<string, string | null>(
    sales.map((sale) => [sale.id, sale.folio]),
  );
  const nameOf = new Map<string, string>(users.map((u) => [u.id, u.name]));
  // T13b — sales not of this sucursal on sale movements: maybe cross-branch.
  const cross = await readCrossSales(
    tx,
    tenantId,
    rows.filter(
      (row) =>
        row.saleId !== null &&
        !folioOf.has(row.saleId) &&
        (row.type === 'SALE_DEBIT' || row.type === 'SALE_CANCEL_RESTORE'),
    ),
  );
  const saleView = (
    row: StoreCreditMovementRow,
  ): StoreCreditMovementView['sale'] => {
    if (!row.saleId) return null;
    const other = cross.get(row.id);
    if (other) {
      return {
        id: row.saleId,
        folio: other.folio ?? null,
        branch: { tenantId: other.tenantId, name: other.name },
      };
    }
    return { id: row.saleId, folio: folioOf.get(row.saleId) ?? null };
  };
  return rows.map((row) => ({
    id: row.id,
    kind: movementKind(row.type, row.amountCents),
    amountCents: row.amountCents,
    balanceAfterCents: row.balanceAfterCents,
    reason: row.reason,
    sale: saleView(row),
    refundId: row.refundId,
    byUser: row.byUserId
      ? { id: row.byUserId, name: nameOf.get(row.byUserId) ?? '' }
      : null,
    at: row.createdAt.toISOString(),
  }));
}
