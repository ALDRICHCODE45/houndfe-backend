/**
 * linked-customers / T13a (S6, doc 76 §9.7) — the group side of shared store
 * credit: whether a `store_credit` part may come from another sucursal and
 * the locks every money path takes for it.
 *
 * Use (POS charge, «Registrar pago», «Cobrar todo») — `lockSources`:
 *   1. `sharedStoreCredit` off → 422 SHARED_STORE_CREDIT_DISABLED;
 *   2. the advisory keys of EVERY member of the customer's group, sorted, in
 *      one round (`SharedCredit.lockMembersOf`: the keys linking, unlinking,
 *      copies, linked edits and the 5a credit check take; a member joining
 *      meanwhile → retryable 409). While they are held nobody can join or
 *      leave the group;
 *   3. each source sucursal must have a member → else 422
 *      STORE_CREDIT_SOURCE_NOT_LINKED {tenantId};
 *   4. the customer rows of the session customer and every source,
 *      `FOR NO KEY UPDATE`, ONE at a time in (tenantId, customerId) order.
 *   The caller locks its sale row(s) only after this. A deadlock or a
 *   serialization failure in any step is the retryable 409
 *   CONCURRENT_UPDATE_CONFLICT.
 *
 * Restore (cancellation) — `lockForRestore`: money goes back to where it came
 * from whatever the switch or the group says today (turning the switch off
 * or unlinking never moves money), so it locks exactly the customers it
 * writes: advisory keys of the sale customer and every source (sorted), then
 * their rows (sorted).
 *
 * Raw SQL with explicit tenants only (`customer_link_members` is not
 * tenant-scoped; the rows are in other sucursales).
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  SharedMoneySettings,
  type RawSqlClient,
} from '../../business-settings/shared-money-settings';
import {
  customerRefKey,
  lockStoreCreditRows,
  type CustomerRef,
} from '../../customers/store-credit/store-credit-cross-tenant';
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';
import { customerLockKey } from '../link/customer-link.store';
import {
  mapLockRaceToConflict,
  readMembers,
  SharedCredit,
} from './shared-credit';

export interface LockedStoreCreditSource extends CustomerRef {
  /** Balance read under the row lock. */
  balanceCents: number;
}

/** 422 SHARED_STORE_CREDIT_DISABLED — the business switch is off. */
export function sharedStoreCreditDisabled(): BusinessRuleViolationError {
  return new BusinessRuleViolationError(
    'SHARED_STORE_CREDIT_DISABLED',
    'SHARED_STORE_CREDIT_DISABLED',
  );
}

/** 422 STORE_CREDIT_SOURCE_NOT_LINKED {tenantId} (root + `details`). */
export function storeCreditSourceNotLinked(
  tenantId: string,
): BusinessRuleViolationError {
  return new BusinessRuleViolationError(
    'STORE_CREDIT_SOURCE_NOT_LINKED',
    'STORE_CREDIT_SOURCE_NOT_LINKED',
    { tenantId, details: { tenantId } },
  );
}

@Injectable()
export class SharedStoreCredit {
  constructor(
    private readonly settings: SharedMoneySettings,
    private readonly sharedCredit: SharedCredit,
  ) {}

  /** Whether `sharedStoreCredit` is on (request-cached setting). */
  async enabled(client?: RawSqlClient): Promise<boolean> {
    return (await this.settings.read(client)).sharedStoreCredit;
  }

  /**
   * The locks of a cross-branch use (see the header), inside the caller's
   * transaction and BEFORE any customer or sale row lock of its own. Returns
   * the source customers (sorted by tenant) with their locked balances.
   */
  async lockSources(
    client: RawSqlClient,
    customer: CustomerRef,
    sourceTenantIds: readonly string[],
  ): Promise<LockedStoreCreditSource[]> {
    const wanted = [...new Set(sourceTenantIds)].sort();
    if (wanted.length === 0) return [];
    if (!(await this.enabled(client))) throw sharedStoreCreditDisabled();
    return mapLockRaceToConflict(async () => {
      const members = await this.sharedCredit.lockMembersOf(
        client,
        customer.tenantId,
        customer.customerId,
      );
      const sources = wanted.map((tenantId) => {
        const member = members?.find(
          (m) =>
            m.tenantId === tenantId &&
            !(
              m.tenantId === customer.tenantId &&
              m.customerId === customer.customerId
            ),
        );
        if (!member) throw storeCreditSourceNotLinked(tenantId);
        return member;
      });
      const balances = await lockStoreCreditRows(client, [
        customer,
        ...sources,
      ]);
      return sources.map((source) => {
        const balance = balances.get(customerRefKey(source));
        if (balance === null || balance === undefined) {
          throw storeCreditSourceNotLinked(source.tenantId);
        }
        return {
          tenantId: source.tenantId,
          customerId: source.customerId,
          balanceCents: balance,
        };
      });
    });
  }

  /**
   * `lockSources` without any lock (previews): the same refusals and the
   * balances as read now.
   */
  async readSources(
    client: RawSqlClient,
    customer: CustomerRef,
    sourceTenantIds: readonly string[],
  ): Promise<LockedStoreCreditSource[]> {
    const wanted = [...new Set(sourceTenantIds)].sort();
    if (wanted.length === 0) return [];
    if (!(await this.enabled(client))) throw sharedStoreCreditDisabled();
    const members = await readMembers(
      client,
      customer.tenantId,
      customer.customerId,
    );
    const real = members.length >= 2 ? members : [];
    const out: LockedStoreCreditSource[] = [];
    for (const tenantId of wanted) {
      const member = real.find(
        (m) => m.tenantId === tenantId && tenantId !== customer.tenantId,
      );
      if (!member) throw storeCreditSourceNotLinked(tenantId);
      const [row] = await client.$queryRaw<Array<{ balance: number }>>(
        Prisma.sql`
          SELECT "storeCreditBalanceCents" AS "balance" FROM "customers"
          WHERE "id" = ${member.customerId} AND "tenantId" = ${member.tenantId}`,
      );
      if (!row) throw storeCreditSourceNotLinked(tenantId);
      out.push({
        tenantId,
        customerId: member.customerId,
        balanceCents: Number(row.balance),
      });
    }
    return out;
  }

  /**
   * The locks of a cancellation that gives store credit back to other
   * sucursales: advisory keys of the sale customer (when any) and every
   * source, sorted, then their rows, sorted. No-op without sources.
   */
  async lockForRestore(
    client: RawSqlClient,
    customer: CustomerRef | null,
    sources: readonly CustomerRef[],
  ): Promise<void> {
    if (sources.length === 0) return;
    const refs = customer ? [customer, ...sources] : [...sources];
    await mapLockRaceToConflict(async () => {
      const keys = [
        ...new Set(refs.map((r) => customerLockKey(r.tenantId, r.customerId))),
      ].sort();
      for (const key of keys) {
        await client.$queryRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
        );
      }
      await lockStoreCreditRows(client, refs);
    });
  }
}
