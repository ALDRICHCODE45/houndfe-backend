/**
 * linked-customers / T13a (S6, doc 76 §9.7, §9.8) — the writes of a
 * cross-branch store credit part, on the caller's transaction, after its
 * locks (`SharedStoreCredit.lockSources` / `lockForRestore`):
 *
 *   USE       — SALE_DEBIT in the SOURCE sucursal's ledger (its customer,
 *               `saleId` = the selling sucursal's sale), the sale's
 *               STORE_CREDIT payment row marked with its source, and one
 *               `inter_branch_store_credit_movements` USE row;
 *   REVERSAL  — SALE_CANCEL_RESTORE in the source ledger and one REVERSAL
 *               row (cancellation gives the part back where it came from).
 *
 * Direction (T14): a sucursal's store credit balance is ITS debt to the
 * customer. When Norte's sale spends the customer's Centro balance, Centro's
 * liability drops and Norte delivered the goods unpaid → CENTRO OWES NORTE.
 * So USE / REVERSAL rows carry debtor = the SOURCE sucursal, creditor = the
 * sucursal of the sale, and the source's customer / ledger movement in
 * `sourceCustomerId` / `sourceMovementId`.
 *
 * Every statement is raw SQL with explicit tenants (the movement table and
 * the inter-branch table are written for ANOTHER sucursal / no sucursal).
 * The partial unique indexes allow one USE and one REVERSAL per payment row.
 */
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import {
  applyStoreCreditMovementIn,
  storeCreditInsufficientIn,
  type RawTxClient,
} from '../../customers/store-credit/store-credit-cross-tenant';
import type { StoreCreditMovementRow } from '../../customers/store-credit/store-credit-ledger';
import type { LockedStoreCreditSource } from '../../customer-links/shared-money/shared-store-credit';
import type { StoreCreditSourceRef } from './store-credit-sources';

export type InterBranchKind = 'USE' | 'REVERSAL';

/**
 * Under the source row locks: every part must fit its source balance (one
 * part per source, see `normalizeStoreCreditSources`) → else 422
 * STORE_CREDIT_INSUFFICIENT {tenantId, availableCents}. Lets the callers
 * refuse BEFORE their own writes (stock, folio, payment rows).
 */
export function assertSourcesCover(
  parts: ReadonlyArray<{ sourceTenantId: string; amountCents: number }>,
  sources: readonly LockedStoreCreditSource[],
): void {
  const wanted = new Map<string, number>();
  for (const part of parts) {
    wanted.set(
      part.sourceTenantId,
      (wanted.get(part.sourceTenantId) ?? 0) + part.amountCents,
    );
  }
  for (const [tenantId, cents] of [...wanted.entries()].sort()) {
    const source = sources.find((s) => s.tenantId === tenantId);
    const available = source?.balanceCents ?? 0;
    if (cents > available) throw storeCreditInsufficientIn(tenantId, available);
  }
}

/** The source customer of a sucursal (from the locked sources). */
export function sourceOf(
  sources: readonly LockedStoreCreditSource[],
  tenantId: string,
): LockedStoreCreditSource {
  const source = sources.find((s) => s.tenantId === tenantId);
  if (!source) {
    throw new Error(`store credit source ${tenantId} was not locked`);
  }
  return source;
}

async function insertInterBranchRow(
  tx: RawTxClient,
  row: {
    kind: InterBranchKind;
    /** The SOURCE sucursal (its balance was used: it owes). */
    debtorTenantId: string;
    /** The sucursal of the sale (it delivered the goods: it is owed). */
    creditorTenantId: string;
    amountCents: number;
    saleId: string;
    salePaymentId: string;
    sourceCustomerId: string;
    sourceMovementId: string;
    createdById: string | null;
  },
): Promise<string> {
  const id = randomUUID();
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "inter_branch_store_credit_movements"
      ("id", "kind", "debtorTenantId", "creditorTenantId", "amountCents",
       "saleId", "salePaymentId", "sourceCustomerId", "sourceMovementId",
       "createdById")
    VALUES (${id}, ${row.kind}::"InterBranchStoreCreditMovementKind",
      ${row.debtorTenantId}, ${row.creditorTenantId}, ${row.amountCents},
      ${row.saleId}, ${row.salePaymentId}, ${row.sourceCustomerId},
      ${row.sourceMovementId}, ${row.createdById})`);
  return id;
}

/**
 * One cross-branch use: SALE_DEBIT in the source ledger, the payment row's
 * source columns, the USE row (source owes the sale's sucursal).
 * `salePaymentId` is the sale's STORE_CREDIT row of `amountCents` (already
 * written by the caller).
 */
export async function useCrossStoreCredit(
  tx: RawTxClient,
  input: {
    /** The session sucursal, owner of the sale. */
    saleTenantId: string;
    source: StoreCreditSourceRef;
    amountCents: number;
    saleId: string;
    salePaymentId: string;
    byUserId: string | null;
  },
): Promise<StoreCreditMovementRow> {
  const movement = await applyStoreCreditMovementIn(tx, input.source.tenantId, {
    customerId: input.source.customerId,
    type: 'SALE_DEBIT',
    amountCents: -input.amountCents,
    saleId: input.saleId,
    byUserId: input.byUserId,
  });
  const marked = await tx.$executeRaw(Prisma.sql`
    UPDATE "sale_payments"
    SET "storeCreditSourceTenantId" = ${input.source.tenantId},
        "storeCreditSourceCustomerId" = ${input.source.customerId}
    WHERE "id" = ${input.salePaymentId}
      AND "tenantId" = ${input.saleTenantId}
      AND "saleId" = ${input.saleId}
      AND "method" = 'STORE_CREDIT'
      AND "amountCents" = ${input.amountCents}`);
  if (marked !== 1) {
    throw new Error(
      `cross-branch store credit: payment ${input.salePaymentId} not found`,
    );
  }
  await insertInterBranchRow(tx, {
    kind: 'USE',
    debtorTenantId: input.source.tenantId,
    creditorTenantId: input.saleTenantId,
    amountCents: input.amountCents,
    saleId: input.saleId,
    salePaymentId: input.salePaymentId,
    sourceCustomerId: input.source.customerId,
    sourceMovementId: movement.id,
    createdById: input.byUserId,
  });
  return movement;
}

/**
 * The sucursal of the sale of a reversal. `debtorTenantId` is the name the
 * refund writer (`restoreRefundToSourceStoreCredit`) still passes: it has
 * ALWAYS meant the sale's sucursal, which is the CREDITOR since the T14
 * direction fix — prefer `saleTenantId`.
 */
type ReversalSaleTenant =
  | { saleTenantId: string; debtorTenantId?: never }
  | {
      /** @deprecated the SALE's sucursal (creditor since T14); use saleTenantId. */
      debtorTenantId: string;
      saleTenantId?: never;
    };

function saleTenantOf(input: ReversalSaleTenant): string {
  if (input.saleTenantId !== undefined) return input.saleTenantId;
  if (input.debtorTenantId !== undefined) return input.debtorTenantId;
  throw new Error('reverseCrossStoreCredit: the sale sucursal is required');
}

/**
 * Cancellation of a cross-branch part: SALE_CANCEL_RESTORE of `amountCents`
 * (≤ the part) in the source ledger and the REVERSAL row (same orientation as
 * its USE). Returns the movement (the refund's STORE_CREDITED history
 * references it).
 */
export async function reverseCrossStoreCredit(
  tx: RawTxClient,
  input: ReversalSaleTenant & {
    source: StoreCreditSourceRef;
    amountCents: number;
    saleId: string;
    salePaymentId: string;
    refundId: string;
    byUserId: string | null;
  },
): Promise<StoreCreditMovementRow> {
  const movement = await applyStoreCreditMovementIn(tx, input.source.tenantId, {
    customerId: input.source.customerId,
    type: 'SALE_CANCEL_RESTORE',
    amountCents: input.amountCents,
    saleId: input.saleId,
    refundId: input.refundId,
    byUserId: input.byUserId,
  });
  const saleTenantId = saleTenantOf(input);
  await insertInterBranchRow(tx, {
    kind: 'REVERSAL',
    debtorTenantId: input.source.tenantId,
    creditorTenantId: saleTenantId,
    amountCents: input.amountCents,
    saleId: input.saleId,
    salePaymentId: input.salePaymentId,
    sourceCustomerId: input.source.customerId,
    sourceMovementId: movement.id,
    createdById: input.byUserId,
  });
  return movement;
}

/** The STORE_CREDIT payment rows of a sale with their source (own = null). */
export async function readStoreCreditParts(
  tx: Pick<RawTxClient, '$queryRaw'>,
  tenantId: string,
  saleId: string,
): Promise<
  Array<{
    paymentId: string;
    amountCents: number;
    source: StoreCreditSourceRef | null;
  }>
> {
  const rows = await tx.$queryRaw<
    Array<{
      id: string;
      amountCents: number;
      sourceTenantId: string | null;
      sourceCustomerId: string | null;
    }>
  >(Prisma.sql`
    SELECT "id", "amountCents",
           "storeCreditSourceTenantId" AS "sourceTenantId",
           "storeCreditSourceCustomerId" AS "sourceCustomerId"
    FROM "sale_payments"
    WHERE "tenantId" = ${tenantId} AND "saleId" = ${saleId}
      AND "method" = 'STORE_CREDIT'
    ORDER BY "createdAt", "id"`);
  return rows.map((row) => ({
    paymentId: row.id,
    amountCents: Number(row.amountCents),
    source:
      row.sourceTenantId && row.sourceCustomerId
        ? { tenantId: row.sourceTenantId, customerId: row.sourceCustomerId }
        : null,
  }));
}

/** The cross-branch sources of a sale's STORE_CREDIT rows (unlocked read). */
export async function readCrossSources(
  tx: Pick<RawTxClient, '$queryRaw'>,
  tenantId: string,
  saleId: string,
): Promise<{ customerId: string | null; sources: StoreCreditSourceRef[] }> {
  const rows = await tx.$queryRaw<
    Array<{
      customerId: string | null;
      sourceTenantId: string | null;
      sourceCustomerId: string | null;
    }>
  >(Prisma.sql`
    SELECT s."customerId", p."storeCreditSourceTenantId" AS "sourceTenantId",
           p."storeCreditSourceCustomerId" AS "sourceCustomerId"
    FROM "sales" s
    LEFT JOIN "sale_payments" p
      ON p."saleId" = s."id" AND p."tenantId" = s."tenantId"
     AND p."storeCreditSourceTenantId" IS NOT NULL
    WHERE s."id" = ${saleId} AND s."tenantId" = ${tenantId}`);
  const sources = new Map<string, StoreCreditSourceRef>();
  for (const row of rows) {
    if (row.sourceTenantId && row.sourceCustomerId) {
      sources.set(`${row.sourceTenantId}:${row.sourceCustomerId}`, {
        tenantId: row.sourceTenantId,
        customerId: row.sourceCustomerId,
      });
    }
  }
  return {
    customerId: rows[0]?.customerId ?? null,
    sources: [...sources.values()],
  };
}
