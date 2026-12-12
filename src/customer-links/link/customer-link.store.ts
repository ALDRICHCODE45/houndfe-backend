/**
 * linked-customers / T5 (S4, doc 76 §2, §5.2, §5.5) — data access of the
 * shared customer linking core (`POST /customer-links` and the `SAME` answer
 * of the decisions). Nothing here writes a customer: only link rows,
 * decisions and audit rows.
 *
 * `customer_link_*` / `customer_pair_decisions` rows name several tenants
 * and are NOT tenant-scoped (customer-link-groups.repository.ts): this store
 * uses the root client and every query names its tenants explicitly.
 *
 * Locking (mirrors src/product-links/link/product-link.store.ts):
 *   1. transaction advisory locks on the customers involved, sorted. The key
 *      is the one «Copiar a» takes for its source
 *      (copies/customer-link-copy.store.ts), so a copy and a link of the same
 *      customer serialize;
 *   2. `FOR UPDATE` on the group rows, sorted by id, re-reading the
 *      memberships after each lock until no unlocked group appears (a
 *      concurrent merge may have moved a member meanwhile).
 * The unique indexes stay the backstop of any other writer: a violation
 * aborts the transaction and the caller retries (isRetryableLinkError).
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { canonicalCustomerPair } from '../customer-link-groups.repository';
import type {
  CustomerLinkOrigin,
  CustomerLinkPlan,
  CustomerLinkState,
  CustomerRef,
} from './customer-link.types';

export type Tx = Prisma.TransactionClient;

/** Audit row (doc 76 §7) of a LINK or DECISION. */
export interface CustomerLinkEventRow {
  groupId: string | null;
  actorId: string;
  sourceTenantId: string;
  targetTenantId: string;
  sourceCustomerId: string | null;
  targetCustomerId: string | null;
  op: 'LINK' | 'DECISION';
  status: string;
  reason: string | null;
  code: string | null;
}

/** A decision row removed by a link, with its pair (canonical order). */
export interface RemovedPairDecision {
  id: string;
  status: string;
  tenantAId: string;
  customerAId: string;
  tenantBId: string;
  customerBId: string;
}

/** Longest a group's transaction may wait for / hold its locks. */
const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;
const MAX_LOCK_ROUNDS = 5;

/** Same key as CustomerLinkCopyStore's per-source lock. */
export const customerLockKey = (tenantId: string, customerId: string) =>
  `customer-link-source:${tenantId}:${customerId}`;

const refWhere = (refs: readonly CustomerRef[]) =>
  refs.map((r) => ({ tenantId: r.tenantId, customerId: r.customerId }));

/** Every unordered cross-branch pair of `refs`, canonical order. */
export function crossPairs(refs: readonly CustomerRef[]) {
  const pairs: Array<ReturnType<typeof canonicalCustomerPair>> = [];
  for (let i = 0; i < refs.length; i += 1) {
    for (let j = i + 1; j < refs.length; j += 1) {
      if (refs[i].tenantId === refs[j].tenantId) continue;
      pairs.push(canonicalCustomerPair(refs[i], refs[j]));
    }
  }
  return pairs;
}

@Injectable()
export class CustomerLinkStore {
  constructor(private readonly prisma: PrismaService) {}

  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(fn, TX_OPTIONS);
  }

  /** Advisory locks of the customers, sorted (fixed order, no deadlock). */
  async lockCustomers(tx: Tx, refs: readonly CustomerRef[]): Promise<void> {
    const keys = [
      ...new Set(refs.map((r) => customerLockKey(r.tenantId, r.customerId))),
    ].sort();
    for (const key of keys) {
      await tx.$queryRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
      );
    }
  }

  /**
   * Locks the groups the customers belong to now (`FOR UPDATE`, sorted,
   * re-read until stable), like loadState with `lock`. A pair decision
   * (DISTINCT / LATER) takes it after lockCustomers so it cannot interleave
   * with a link that joins / merges those groups without naming either
   * customer.
   */
  async lockGroupsOf(tx: Tx, refs: readonly CustomerRef[]): Promise<void> {
    await this.stableMemberships(tx, refs, true);
  }

  /**
   * Everything a link decision needs. With `lock`, the groups of the
   * requested customers are locked and the memberships re-read until
   * stable; without (dryRun) one plain read.
   */
  async loadState(
    tx: Tx,
    refs: readonly CustomerRef[],
    opts: { lock: boolean },
  ): Promise<CustomerLinkState> {
    const memberships = await this.stableMemberships(tx, refs, opts.lock);
    const groupIds = [...new Set(memberships.map((m) => m.groupId))];
    const customers = await tx.customer.findMany({
      where: {
        OR: refs.map((r) => ({ tenantId: r.tenantId, id: r.customerId })),
      },
      select: { id: true, tenantId: true, archivedAt: true },
    });
    const groups = groupIds.length
      ? await tx.customerLinkGroup.findMany({
          where: { id: { in: groupIds } },
          select: {
            id: true,
            createdAt: true,
            members: { select: { tenantId: true, customerId: true } },
          },
        })
      : [];
    return {
      customers: customers.map((c) => ({
        tenantId: c.tenantId,
        id: c.id,
        archived: c.archivedAt !== null,
      })),
      memberships,
      groups,
    };
  }

  /**
   * Writes a plan computed by planCustomerLink on the state read under the
   * same locks: the merged groups' members and audit rows move to the
   * survivor, the emptied groups go, the new members are inserted.
   */
  async writePlan(
    tx: Tx,
    actorId: string,
    plan: CustomerLinkPlan,
    origin: CustomerLinkOrigin,
  ): Promise<string> {
    const groupId =
      plan.survivorGroupId ??
      (
        await tx.customerLinkGroup.create({
          data: { createdById: actorId },
          select: { id: true },
        })
      ).id;
    if (plan.mergedGroupIds.length) {
      const merged = { in: plan.mergedGroupIds };
      await tx.customerLinkMember.updateMany({
        where: { groupId: merged },
        data: { groupId },
      });
      await tx.customerLinkEvent.updateMany({
        where: { groupId: merged },
        data: { groupId },
      });
      await tx.customerLinkGroup.deleteMany({ where: { id: merged } });
    }
    if (plan.newMembers.length) {
      await tx.customerLinkMember.createMany({
        data: plan.newMembers.map((m) => ({
          groupId,
          tenantId: m.tenantId,
          customerId: m.customerId,
          origin,
          linkedById: actorId,
        })),
      });
    }
    return groupId;
  }

  /**
   * Removes the decisions of the pairs (all cross-branch pairs of `refs`):
   * only PENDING ones, or every status. Returns the removed rows.
   */
  async removeDecisions(
    tx: Tx,
    refs: readonly CustomerRef[],
    statuses: Array<'PENDING' | 'DISTINCT'>,
  ): Promise<Array<{ id: string; status: string }>> {
    const pairs = crossPairs(refs);
    if (!pairs.length) return [];
    const where = { OR: pairs, status: { in: statuses } };
    const rows = await tx.customerPairDecision.findMany({
      where,
      select: { id: true, status: true },
    });
    if (rows.length) {
      await tx.customerPairDecision.deleteMany({
        where: { id: { in: rows.map((r) => r.id) } },
      });
    }
    return rows;
  }

  /**
   * Removes, in ONE statement, every PENDING decision whose two customers
   * are both in `refs` (the final member set of a group after a link, join
   * or merge): each side is matched against the explicit tenant/customer
   * pairs, so the canonical order does not matter. DISTINCT decisions stay
   * as a record. Returns the removed rows with their pair (each one is
   * audited DECISION / RESOLVED_SAME by the linker, doc 76 §7).
   */
  async removePendingAmong(
    tx: Tx,
    refs: readonly CustomerRef[],
  ): Promise<RemovedPairDecision[]> {
    const unique = [
      ...new Map(
        refs.map((r) => [`${r.tenantId}:${r.customerId}`, r]),
      ).values(),
    ];
    if (unique.length < 2) return [];
    const set = Prisma.join(
      unique.map((r) => Prisma.sql`(${r.tenantId}, ${r.customerId})`),
    );
    return tx.$queryRaw<RemovedPairDecision[]>(
      Prisma.sql`DELETE FROM "customer_pair_decisions"
        WHERE "status" = 'PENDING'
          AND ("tenantAId", "customerAId") IN (${set})
          AND ("tenantBId", "customerBId") IN (${set})
        RETURNING "id", "status"::text AS "status", "tenantAId", "customerAId", "tenantBId", "customerBId"`,
    );
  }

  /** Audit rows (doc 76 §7); inside `tx`, or on their own with null. */
  async recordEvents(
    tx: Tx | null,
    events: CustomerLinkEventRow[],
  ): Promise<void> {
    if (!events.length) return;
    await (tx ?? this.prisma).customerLinkEvent.createMany({
      data: events.map((e) => ({
        ...e,
        fields: [],
        excludedKeys: [],
        warnings: [],
      })),
    });
  }

  private async stableMemberships(
    tx: Tx,
    refs: readonly CustomerRef[],
    lock: boolean,
  ): Promise<Array<CustomerRef & { groupId: string }>> {
    const locked = new Set<string>();
    for (let round = 0; ; round += 1) {
      const rows = await tx.customerLinkMember.findMany({
        where: { OR: refWhere(refs) },
        select: { tenantId: true, customerId: true, groupId: true },
      });
      if (!lock) return rows;
      const pending = [
        ...new Set(rows.map((r) => r.groupId).filter((g) => !locked.has(g))),
      ].sort();
      if (!pending.length) return rows;
      if (round >= MAX_LOCK_ROUNDS) {
        throw new Error('Customer link groups kept changing while locking');
      }
      for (const id of pending) {
        await tx.$queryRaw(
          Prisma.sql`SELECT "id" FROM "customer_link_groups" WHERE "id" = ${id} FOR UPDATE`,
        );
        locked.add(id);
      }
    }
  }
}
