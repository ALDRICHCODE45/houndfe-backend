/**
 * linked-customers / T13a (S6, doc 76 §9.7) — the store credit ledger of a
 * customer of ANOTHER sucursal (shared store credit: a sale of Norte paid
 * with the balance of the same, linked, customer in Centro; cancellation
 * gives it back there).
 *
 * Same rules as `applyStoreCreditMovement` (row lock `FOR NO KEY UPDATE`,
 * balance never negative, append-only movement), but every statement is raw
 * SQL naming the tenant explicitly: the movement model is tenant-scoped and
 * its `create` would be rewritten to the session's sucursal by the tenant
 * extension; raw SQL is never rewritten. Runs on the caller's transaction,
 * so the other sucursal's balance, the sale and the inter-branch account
 * commit together or not at all.
 *
 * The own-sucursal path keeps `applyStoreCreditMovement` unchanged.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';
import {
  lockStoreCreditBalance,
  type StoreCreditMovementInput,
  type StoreCreditMovementRow,
} from './store-credit-ledger';

/** Any client able to run raw SQL in the caller's transaction. */
export type RawTxClient = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

type LockClient = Parameters<typeof lockStoreCreditBalance>[0];

export interface CustomerRef {
  tenantId: string;
  customerId: string;
}

/** `tenantId:customerId` (map key of `lockStoreCreditRows`). */
export const customerRefKey = (ref: CustomerRef): string =>
  `${ref.tenantId}:${ref.customerId}`;

/** (tenantId, customerId) ascending — the ONE row lock order. */
export function compareCustomerRefs(a: CustomerRef, b: CustomerRef): number {
  if (a.tenantId !== b.tenantId) return a.tenantId < b.tenantId ? -1 : 1;
  if (a.customerId !== b.customerId) {
    return a.customerId < b.customerId ? -1 : 1;
  }
  return 0;
}

/**
 * 422 STORE_CREDIT_INSUFFICIENT {tenantId, availableCents} (root +
 * `details`): the balance of THAT sucursal does not cover the part.
 */
export function storeCreditInsufficientIn(
  tenantId: string,
  availableCents: number,
): BusinessRuleViolationError {
  return new BusinessRuleViolationError(
    'STORE_CREDIT_INSUFFICIENT',
    'STORE_CREDIT_INSUFFICIENT',
    { tenantId, availableCents, details: { tenantId, availableCents } },
  );
}

/**
 * Locks the customer rows `FOR NO KEY UPDATE`, ONE statement per row, in
 * (tenantId, customerId) order, each once. Returns each balance (null = the
 * customer does not exist in that tenant).
 */
export async function lockStoreCreditRows(
  tx: Pick<PrismaClient, '$queryRaw'>,
  refs: readonly CustomerRef[],
): Promise<Map<string, number | null>> {
  const unique = new Map<string, CustomerRef>();
  for (const ref of refs) unique.set(customerRefKey(ref), ref);
  const ordered = [...unique.values()].sort(compareCustomerRefs);
  const balances = new Map<string, number | null>();
  for (const ref of ordered) {
    balances.set(
      customerRefKey(ref),
      await lockStoreCreditBalance(
        tx as unknown as LockClient,
        ref.tenantId,
        ref.customerId,
      ),
    );
  }
  return balances;
}

/**
 * Appends one movement to the ledger of `tenantId` and moves that
 * customer's balance, under its row lock (re-locking in the same
 * transaction is a no-op). A debit above the balance → 422
 * STORE_CREDIT_INSUFFICIENT {tenantId, availableCents}; an unknown customer
 * → CUSTOMER_NOT_FOUND; nothing is written in either case.
 */
export async function applyStoreCreditMovementIn(
  tx: RawTxClient,
  tenantId: string,
  input: StoreCreditMovementInput,
): Promise<StoreCreditMovementRow> {
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents === 0) {
    throw new Error('store credit movement amount must be a non-zero integer');
  }
  const balance = await lockStoreCreditBalance(
    tx as unknown as LockClient,
    tenantId,
    input.customerId,
  );
  if (balance === null) {
    throw new BusinessRuleViolationError(
      'CUSTOMER_NOT_FOUND',
      'CUSTOMER_NOT_FOUND',
    );
  }
  const next = balance + input.amountCents;
  if (next < 0) throw storeCreditInsufficientIn(tenantId, balance);
  if (next > 2_147_483_647) {
    throw new BusinessRuleViolationError(
      'STORE_CREDIT_OUT_OF_RANGE',
      'STORE_CREDIT_OUT_OF_RANGE',
    );
  }
  await tx.$executeRaw(Prisma.sql`
    UPDATE "customers" SET "storeCreditBalanceCents" = ${next}
    WHERE "id" = ${input.customerId} AND "tenantId" = ${tenantId}`);
  const rows = await tx.$queryRaw<StoreCreditMovementRow[]>(Prisma.sql`
    INSERT INTO "customer_store_credit_movements"
      ("id", "tenantId", "customerId", "type", "amountCents",
       "balanceAfterCents", "saleId", "refundId", "reason", "byUserId")
    VALUES (${randomUUID()}, ${tenantId}, ${input.customerId},
      ${input.type}::"StoreCreditMovementType", ${input.amountCents}, ${next},
      ${input.saleId ?? null}, ${input.refundId ?? null},
      ${input.reason ?? null}, ${input.byUserId ?? null})
    RETURNING "id", "seq", "customerId", "type", "amountCents",
      "balanceAfterCents", "saleId", "refundId", "reason", "byUserId",
      "createdAt"`);
  return rows[0];
}
