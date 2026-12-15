/**
 * move-user-customer / T7 (doc 80 §4.4) — «No se le puede vender»: a
 * customer moved to another sucursal (archived with `movedTo`) cannot be put
 * on a sale, a POS draft or a quotation, and a draft that already had it
 * cannot be charged. 409 with the domain-error body plus `movedTo`:
 *
 *   { statusCode: 409, error: "CUSTOMER_MOVED",
 *     message: "Este cliente se movió a Norte.",
 *     movedTo: { tenantId, name, customerId }, timestamp }
 *
 * An HttpException (not a DomainError): the domain filter maps only
 * BusinessRuleViolationError details into the body, and those answer 422.
 * The chatbot paths are out of scope (doc 80 §7.4) and never call this.
 *
 * Concurrency (T7 follow-up): the move takes the customer row FOR UPDATE
 * and archives it with `movedTo` in its transaction. A write that puts the
 * customer on a quotation / draft / sale re-checks with
 * `lockCustomerNotMoved` inside ITS transaction, BEFORE the write: `FOR KEY
 * SHARE` (what the FK insert takes anyway; it conflicts only with FOR
 * UPDATE, so charges, ledgers and edits that take FOR NO KEY UPDATE are not
 * blocked) waits for an in-flight move and then reads the committed row.
 */
import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export const CUSTOMER_MOVED = 'CUSTOMER_MOVED';

export interface CustomerMovedTo {
  tenantId: string;
  name: string;
  customerId: string;
}

export function customerMovedError(movedTo: CustomerMovedTo) {
  return new ConflictException({
    statusCode: 409,
    error: CUSTOMER_MOVED,
    message: `Este cliente se movió a ${movedTo.name}.`,
    movedTo,
    timestamp: new Date().toISOString(),
  });
}

/** The minimal client surface the check needs (root, tenant or tx). */
export interface CustomerMovedClient {
  customer: {
    findFirst(args: {
      where: { id: string; tenantId?: string };
      select: { movedToTenantId: true; movedToCustomerId: true };
    }): PromiseLike<{
      movedToTenantId: string | null;
      movedToCustomerId: string | null;
    } | null>;
  };
  tenant: {
    findUnique(args: {
      where: { id: string };
      select: { name: true };
    }): PromiseLike<{ name: string } | null>;
  };
}

/** `movedTo` of a moved customer, null when it was not moved (or absent). */
export async function readCustomerMovedTo(
  db: CustomerMovedClient,
  customerId: string,
  tenantId?: string,
): Promise<CustomerMovedTo | null> {
  const row = await db.customer.findFirst({
    where: { id: customerId, ...(tenantId ? { tenantId } : {}) },
    select: { movedToTenantId: true, movedToCustomerId: true },
  });
  if (!row?.movedToTenantId || !row.movedToCustomerId) return null;
  const tenant = await db.tenant.findUnique({
    where: { id: row.movedToTenantId },
    select: { name: true },
  });
  return {
    tenantId: row.movedToTenantId,
    name: tenant?.name ?? '',
    customerId: row.movedToCustomerId,
  };
}

/** 409 CUSTOMER_MOVED when the customer was moved; a no-op otherwise. */
export async function assertCustomerNotMoved(
  db: CustomerMovedClient,
  customerId: string,
  tenantId?: string,
): Promise<void> {
  const movedTo = await readCustomerMovedTo(db, customerId, tenantId);
  if (movedTo) throw customerMovedError(movedTo);
}

/** The raw-SQL surface of `lockCustomerNotMoved` (tenant client or tx). */
export interface CustomerMovedLockClient extends CustomerMovedClient {
  $queryRaw<T = unknown>(query: Prisma.Sql): PromiseLike<T>;
}

/**
 * 409 CUSTOMER_MOVED under `FOR KEY SHARE` on the customer row (see the
 * header). Must run in the caller's transaction, before its write; the lock
 * lives until that transaction ends. A missing row is a no-op (the caller's
 * own read already answered 404).
 */
export async function lockCustomerNotMoved(
  db: CustomerMovedLockClient,
  customerId: string,
  tenantId: string,
): Promise<void> {
  const rows = await db.$queryRaw<
    Array<{ movedToTenantId: string | null; movedToCustomerId: string | null }>
  >(
    Prisma.sql`SELECT "movedToTenantId", "movedToCustomerId" FROM "customers" WHERE "id" = ${customerId} AND "tenantId" = ${tenantId} FOR KEY SHARE`,
  );
  const row = rows[0];
  if (!row?.movedToTenantId || !row.movedToCustomerId) return;
  const tenant = await db.tenant.findUnique({
    where: { id: row.movedToTenantId },
    select: { name: true },
  });
  throw customerMovedError({
    tenantId: row.movedToTenantId,
    name: tenant?.name ?? '',
    customerId: row.movedToCustomerId,
  });
}
