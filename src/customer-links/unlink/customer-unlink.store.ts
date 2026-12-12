/**
 * linked-customers / T6 (doc 76 §1, §5.5, §7; doc 75 §6.4) — data access of
 * `DELETE /customers/:id/link`.
 *
 * `customer_link_*` rows name several tenants and are NOT tenant-scoped (see
 * customer-link-groups.repository.ts): ROOT client, every query names its
 * tenant explicitly. Nothing here writes a customer: only link and audit
 * rows.
 *
 * Locking, the same order as the product unlinker and the customer copies:
 *   1. the transaction advisory lock of the customer, with the key the
 *      copies already use (`customer-link-source:<tenant>:<customer>`);
 *   2. `FOR UPDATE` on its group row, re-reading the membership after each
 *      lock until no unlocked group appears (a concurrent merge may have
 *      moved the member meanwhile);
 *   3. the dissolve helper re-locks the same row (no-op) before counting.
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { dissolveIfSingleton } from '../customer-link-groups.repository';

type Tx = Prisma.TransactionClient;

export interface CustomerLinkRef {
  tenantId: string;
  customerId: string;
}

export interface UnlinkMembership {
  groupId: string;
  members: CustomerLinkRef[];
}

export interface UnlinkEvent {
  groupId: string;
  actorId: string;
  tenantId: string;
  customerId: string;
}

/** Longest the transaction may wait for / hold its locks. */
const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;
const MAX_LOCK_ROUNDS = 5;

/** Same format as CustomerLinkCopyStore's per-source lock. */
export const customerLinkLockKey = (tenantId: string, customerId: string) =>
  `customer-link-source:${tenantId}:${customerId}`;

@Injectable()
export class CustomerUnlinkStore {
  constructor(private readonly prisma: PrismaService) {}

  async customerExists(tenantId: string, customerId: string): Promise<boolean> {
    const row = await this.prisma.customer.findFirst({
      where: { id: customerId, tenantId },
      select: { id: true },
    });
    return row !== null;
  }

  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(fn, TX_OPTIONS);
  }

  async lockCustomer(tx: Tx, ref: CustomerLinkRef): Promise<void> {
    const key = customerLinkLockKey(ref.tenantId, ref.customerId);
    await tx.$queryRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
    );
  }

  /**
   * The customer's group with its row locked, re-read until stable; null
   * when the customer is in no group. Call after `lockCustomer`.
   */
  async lockedMembership(
    tx: Tx,
    ref: CustomerLinkRef,
  ): Promise<UnlinkMembership | null> {
    const locked = new Set<string>();
    for (let round = 0; ; round += 1) {
      const row = await tx.customerLinkMember.findUnique({
        where: {
          tenantId_customerId: {
            tenantId: ref.tenantId,
            customerId: ref.customerId,
          },
        },
        select: {
          groupId: true,
          group: {
            select: {
              members: { select: { tenantId: true, customerId: true } },
            },
          },
        },
      });
      if (!row) return null;
      if (locked.has(row.groupId)) {
        return { groupId: row.groupId, members: row.group.members };
      }
      if (round >= MAX_LOCK_ROUNDS) {
        throw new Error('Customer link group kept changing while locking it');
      }
      await tx.$queryRaw(
        Prisma.sql`SELECT "id" FROM "customer_link_groups" WHERE "id" = ${row.groupId} FOR UPDATE`,
      );
      locked.add(row.groupId);
    }
  }

  /**
   * The UNLINK audit row (doc 76 §7): the customer that leaves is both
   * sides. Written before the dissolve, which then nulls its groupId like
   * every row of a dissolved group.
   */
  async recordUnlink(tx: Tx, event: UnlinkEvent): Promise<void> {
    await tx.customerLinkEvent.create({
      data: {
        op: 'UNLINK',
        groupId: event.groupId,
        actorId: event.actorId,
        sourceTenantId: event.tenantId,
        targetTenantId: event.tenantId,
        sourceCustomerId: event.customerId,
        targetCustomerId: event.customerId,
        fields: [],
        excludedKeys: [],
        warnings: [],
        status: 'UNLINKED',
        reason: null,
        code: null,
      },
    });
  }

  /**
   * Takes the customer out of its group; a group left with ≤ 1 member is
   * dissolved (doc 76 §1). Returns whether it was dissolved.
   */
  async removeMember(
    tx: Tx,
    groupId: string,
    ref: CustomerLinkRef,
  ): Promise<boolean> {
    await tx.customerLinkMember.deleteMany({
      where: { groupId, tenantId: ref.tenantId, customerId: ref.customerId },
    });
    return dissolveIfSingleton(tx, groupId);
  }
}
