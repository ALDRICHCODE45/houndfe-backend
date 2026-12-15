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
 */
import { ConflictException } from '@nestjs/common';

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
