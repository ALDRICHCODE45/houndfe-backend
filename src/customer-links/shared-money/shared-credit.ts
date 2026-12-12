/**
 * linked-customers / T12 (S6, doc 76 §9.6) — the group side of shared
 * credit. When `sharedCredit` is on and the customer is in a REAL group
 * (≥ 2 members), the debt that counts is the debt of every member in its own
 * sucursal; otherwise every caller keeps its per-branch path (null).
 *
 * `customer_link_members` is not tenant-scoped and raw SQL is never scoped
 * by the Prisma extension: every statement names its tenant / customer
 * pairs explicitly. The debt uses `customerSalesMetricsSql` (the ONE
 * definition of the customer reads and the per-branch credit check), once
 * per explicit (tenant, customer) pair, in one statement.
 *
 * Locks (charge): transaction advisory locks of EVERY member, keys
 * `customer-link-source:<tenant>:<customer>` (customerLockKey: the key
 * linking, unlinking, copies and linked edits take), sorted — the same order
 * CustomerLinkStore.lockCustomers uses, so charges of different sucursales
 * and link changes of the group serialize without deadlocks. While they are
 * held no member can join or leave the group (every link / unlink names and
 * locks a current member first). A member that joined between the read and
 * the locks is locked in the next round and the group re-read until stable.
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  SharedMoneySettings,
  type RawSqlClient,
} from '../../business-settings/shared-money-settings';
import { ConcurrentLockConflictError } from '../../customers/domain/concurrent-lock-conflict.error';
import { customerSalesMetricsSql } from '../../customers/listing/customer-sales-metrics.sql';
import { customerLockKey } from '../link/customer-link.store';

export interface MemberRef {
  tenantId: string;
  customerId: string;
}

export interface MemberDebt extends MemberRef {
  openDebtCents: number;
  overdueDebtCents: number;
}

/** Debt of a whole group: totals plus each member (input order). */
export interface GroupDebt {
  openDebtCents: number;
  overdueDebtCents: number;
  members: MemberDebt[];
}

const MAX_LOCK_ROUNDS = 5;
const refKey = (r: MemberRef) => customerLockKey(r.tenantId, r.customerId);

@Injectable()
export class SharedCredit {
  constructor(private readonly settings: SharedMoneySettings) {}

  /** Whether `sharedCredit` is on (request-cached setting). */
  async enabled(client?: RawSqlClient): Promise<boolean> {
    return (await this.settings.read(client)).sharedCredit;
  }

  /**
   * The members (sorted by tenant, customer) when shared credit applies to
   * the customer; null = per-branch path. Reads only (no lock).
   */
  async groupFor(
    client: RawSqlClient,
    tenantId: string,
    customerId: string,
  ): Promise<MemberRef[] | null> {
    if (!(await this.enabled(client))) return null;
    const members = await readMembers(client, tenantId, customerId);
    return members.length >= 2 ? members : null;
  }

  /**
   * Like `groupFor`, but takes the advisory locks of every member (sorted)
   * and returns the group as re-read under them. Must run inside the
   * caller's transaction (xact locks, released at commit / rollback) and
   * BEFORE any customer row lock of the charge.
   */
  async lockGroupFor(
    client: RawSqlClient,
    tenantId: string,
    customerId: string,
  ): Promise<MemberRef[] | null> {
    if (!(await this.enabled(client))) return null;
    return this.lockMembersOf(client, tenantId, customerId);
  }

  /**
   * `lockGroupFor` without the switch check (the caller already read it):
   * the advisory locks of every member, sorted, re-read until stable; null
   * when the customer is in no real group.
   */
  async lockMembersOf(
    client: RawSqlClient,
    tenantId: string,
    customerId: string,
  ): Promise<MemberRef[] | null> {
    const locked = new Set<string>();
    let members = await readMembers(client, tenantId, customerId);
    for (let round = 0; round < MAX_LOCK_ROUNDS; round += 1) {
      if (members.length < 2) return null;
      const fresh = members.filter((m) => !locked.has(refKey(m)));
      if (fresh.length === 0) return members;
      await lockKeys(client, fresh.map(refKey));
      for (const m of fresh) locked.add(refKey(m));
      members = await readMembers(client, tenantId, customerId);
    }
    throw new ConcurrentLockConflictError();
  }

  /** Open / overdue debt of each member and the totals, one statement. */
  async debtOf(
    client: RawSqlClient,
    members: readonly MemberRef[],
    overdueBefore: Date,
  ): Promise<GroupDebt> {
    if (members.length === 0) {
      return { openDebtCents: 0, overdueDebtCents: 0, members: [] };
    }
    const rows = await client.$queryRaw<
      Array<
        MemberRef & {
          openDebtCents: bigint | number | null;
          overdueDebtCents: bigint | number | null;
        }
      >
    >(groupDebtSql(members, overdueBefore));
    const byKey = new Map(rows.map((r) => [refKey(r), r]));
    const out = members.map((m) => {
      const row = byKey.get(refKey(m));
      return {
        tenantId: m.tenantId,
        customerId: m.customerId,
        openDebtCents: Number(row?.openDebtCents ?? 0),
        overdueDebtCents: Number(row?.overdueDebtCents ?? 0),
      };
    });
    return {
      openDebtCents: out.reduce((sum, m) => sum + m.openDebtCents, 0),
      overdueDebtCents: out.reduce((sum, m) => sum + m.overdueDebtCents, 0),
      members: out,
    };
  }
}

/** Every member of the customer's group (itself included), sorted. */
async function readMembers(
  client: RawSqlClient,
  tenantId: string,
  customerId: string,
): Promise<MemberRef[]> {
  return client.$queryRaw<MemberRef[]>(Prisma.sql`
    SELECT m2."tenantId", m2."customerId"
    FROM "customer_link_members" m1
    JOIN "customer_link_members" m2 ON m2."groupId" = m1."groupId"
    WHERE m1."tenantId" = ${tenantId} AND m1."customerId" = ${customerId}
    ORDER BY m2."tenantId", m2."customerId"`);
}

/** Transaction advisory locks, sorted (fixed order, no deadlock). */
async function lockKeys(client: RawSqlClient, keys: string[]): Promise<void> {
  for (const key of [...new Set(keys)].sort()) {
    await client.$queryRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
    );
  }
}

/** `customerSalesMetricsSql` per explicit pair, UNION ALL (one statement). */
export function groupDebtSql(
  members: readonly MemberRef[],
  overdueBefore: Date,
): Prisma.Sql {
  return Prisma.join(
    members.map(
      (m) => Prisma.sql`
        SELECT ${m.tenantId}::text AS "tenantId", ${m.customerId}::text AS "customerId",
               d."openDebtCents", d."overdueDebtCents"
        FROM (${customerSalesMetricsSql({
          tenantId: m.tenantId,
          customerId: Prisma.sql`${m.customerId}`,
          overdueBefore,
        })}) d`,
    ),
    ' UNION ALL ',
  );
}
