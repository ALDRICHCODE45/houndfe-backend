/**
 * linked-customers / T5 (S3, S4, doc 76 §2, §5.2, §5.4) — data access of
 * the pair decisions («Es otro cliente» / «Decidir después») and their
 * inbox. Root client on purpose: `customer_pair_decisions` names two
 * tenants and is NOT tenant-scoped (customer-link-groups.repository.ts);
 * every query names its tenants explicitly. Writes run in the caller's
 * transaction, under the customers' advisory locks (CustomerLinkStore),
 * so a decision and a SAME link of the same pair serialize.
 */
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { canonicalCustomerPair } from '../customer-link-groups.repository';
import type { ContactFields, MatchedBy } from '../duplicates/customer-match';
import { fullName } from '../duplicates/customer-match';
import type { Tx } from '../link/customer-link.store';
import type { CustomerRef } from '../link/customer-link.types';

export type DecisionStatus = 'PENDING' | 'DISTINCT';

export interface PairState {
  /** The two customers' contact fields; null when missing in its branch. */
  mine: ContactFields | null;
  other: ContactFields | null;
  /** Both in the same link group: its id. */
  sameGroupId: string | null;
  decision: { id: string; status: DecisionStatus; matchedBy: string[] } | null;
}

/** A decision seen from one of its branches. */
export interface DecisionRow {
  id: string;
  status: DecisionStatus;
  matchedBy: string[];
  mine: CustomerRef;
  other: CustomerRef;
}

export interface InboxRow {
  id: string;
  status: DecisionStatus;
  matchedBy: string[];
  createdAt: Date;
  resolvedAt: Date | null;
  mine: CustomerRef & { customerName: string };
  other: CustomerRef & { branchName: string; customerName: string };
  /** Resolver once resolved, else creator; null when the person is gone. */
  by: { userId: string; name: string } | null;
}

export type Pair = ReturnType<typeof canonicalCustomerPair>;

/** The oldest address of a customer in the compare view (T15). */
export interface CompareAddress {
  street: string;
  exteriorNumber: string | null;
  neighborhood: string | null;
  city: string | null;
  state: string | null;
  zipCode: string | null;
}

/**
 * One side of a decision compare (T15): the customer's name and branch,
 * plus its key fields when the caller asked for them (read access there).
 * Never money, isTrusted or sale amounts.
 */
export interface CompareSideRow {
  customerName: string;
  branchName: string;
  detail: {
    phoneCountryCode: string | null;
    phone: string | null;
    email: string | null;
    rfc: string | null;
    createdAt: Date;
    firstAddress: CompareAddress | null;
    petsCount: number;
    lastPurchaseAt: Date | null;
  } | null;
}

const contactSelect = {
  phoneCountryCode: true,
  phone: true,
  email: true,
} as const;

const sideSelect = {
  id: true,
  tenantId: true,
  firstName: true,
  lastName: true,
  tenant: { select: { name: true } },
} as const;

const involving = (tenantId: string) => ({
  OR: [{ tenantAId: tenantId }, { tenantBId: tenantId }],
});

@Injectable()
export class CustomerDecisionStore {
  constructor(private readonly prisma: PrismaService) {}

  async pairState(
    tx: Tx,
    mine: CustomerRef,
    other: CustomerRef,
  ): Promise<PairState> {
    const pair = canonicalCustomerPair(mine, other);
    const [a, b, members, decision] = await Promise.all([
      tx.customer.findFirst({
        where: { tenantId: mine.tenantId, id: mine.customerId },
        select: contactSelect,
      }),
      tx.customer.findFirst({
        where: { tenantId: other.tenantId, id: other.customerId },
        select: contactSelect,
      }),
      tx.customerLinkMember.findMany({
        where: { OR: [mine, other] },
        select: { groupId: true },
      }),
      tx.customerPairDecision.findUnique({
        where: { tenantAId_customerAId_tenantBId_customerBId: pair },
        select: { id: true, status: true, matchedBy: true },
      }),
    ]);
    const sameGroupId =
      members.length === 2 && members[0].groupId === members[1].groupId
        ? members[0].groupId
        : null;
    return { mine: a, other: b, sameGroupId, decision };
  }

  async createDecision(
    tx: Tx,
    pair: Pair,
    status: DecisionStatus,
    matchedBy: MatchedBy[],
    actorId: string,
  ): Promise<string> {
    const row = await tx.customerPairDecision.create({
      data: { ...pair, status, matchedBy, createdById: actorId },
      select: { id: true },
    });
    return row.id;
  }

  async markDistinct(tx: Tx, id: string, actorId: string): Promise<void> {
    await tx.customerPairDecision.update({
      where: { id },
      data: {
        status: 'DISTINCT',
        resolvedById: actorId,
        resolvedAt: new Date(),
      },
    });
  }

  async deleteDecision(tx: Tx, id: string): Promise<boolean> {
    const { count } = await tx.customerPairDecision.deleteMany({
      where: { id },
    });
    return count > 0;
  }

  /** The decision when one of its sides is `tenantId`, else null. */
  async findForBranch(
    id: string,
    tenantId: string,
  ): Promise<DecisionRow | null> {
    const d = await this.prisma.customerPairDecision.findFirst({
      where: { id, ...involving(tenantId) },
      select: {
        id: true,
        status: true,
        matchedBy: true,
        tenantAId: true,
        customerAId: true,
        tenantBId: true,
        customerBId: true,
      },
    });
    if (!d) return null;
    const a = { tenantId: d.tenantAId, customerId: d.customerAId };
    const b = { tenantId: d.tenantBId, customerId: d.customerBId };
    const mineIsA = d.tenantAId === tenantId;
    return {
      id: d.id,
      status: d.status,
      matchedBy: d.matchedBy,
      mine: mineIsA ? a : b,
      other: mineIsA ? b : a,
    };
  }

  /**
   * T15 — one side of a decision compare, archived customers included;
   * null when the customer no longer exists in `ref.tenantId`. Without
   * `detail`: name + branch only (one query). With `detail`: one customer
   * query (oldest address, ACTIVE pets count) + one aggregate of the
   * latest CONFIRMED sale. Every query and nested relation names the
   * tenant explicitly (root client).
   */
  async compareSide(
    ref: CustomerRef,
    detail: boolean,
  ): Promise<CompareSideRow | null> {
    const where = { id: ref.customerId, tenantId: ref.tenantId };
    const base = {
      firstName: true,
      lastName: true,
      tenant: { select: { name: true } },
    } as const;
    if (!detail) {
      const c = await this.prisma.customer.findFirst({ where, select: base });
      return c
        ? { customerName: fullName(c), branchName: c.tenant.name, detail: null }
        : null;
    }
    const [c, sales] = await Promise.all([
      this.prisma.customer.findFirst({
        where,
        select: {
          ...base,
          phoneCountryCode: true,
          phone: true,
          email: true,
          rfc: true,
          createdAt: true,
          addresses: {
            where: { tenantId: ref.tenantId },
            orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
            take: 1,
            select: {
              street: true,
              exteriorNumber: true,
              neighborhood: true,
              city: true,
              state: true,
              zipCode: true,
            },
          },
          _count: {
            select: {
              pets: {
                where: { tenantId: ref.tenantId, status: 'ACTIVE' as const },
              },
            },
          },
        },
      }),
      this.prisma.sale.aggregate({
        where: {
          tenantId: ref.tenantId,
          customerId: ref.customerId,
          status: 'CONFIRMED',
        },
        _max: { confirmedAt: true },
      }),
    ]);
    if (!c) return null;
    return {
      customerName: fullName(c),
      branchName: c.tenant.name,
      detail: {
        phoneCountryCode: c.phoneCountryCode,
        phone: c.phone,
        email: c.email,
        rfc: c.rfc,
        createdAt: c.createdAt,
        firstAddress: c.addresses[0] ?? null,
        petsCount: c._count.pets,
        lastPurchaseAt: sales._max.confirmedAt ?? null,
      },
    };
  }

  /**
   * The branch's decisions of one status, newest first (createdAt, id),
   * strictly after the cursor position; `take` rows.
   */
  async list(
    tenantId: string,
    status: DecisionStatus,
    after: { createdAt: Date; id: string } | null,
    take: number,
  ): Promise<InboxRow[]> {
    const rows = await this.prisma.customerPairDecision.findMany({
      where: {
        status,
        AND: [
          involving(tenantId),
          ...(after
            ? [
                {
                  OR: [
                    { createdAt: { lt: after.createdAt } },
                    { createdAt: after.createdAt, id: { lt: after.id } },
                  ],
                },
              ]
            : []),
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
      select: {
        id: true,
        status: true,
        matchedBy: true,
        createdAt: true,
        resolvedAt: true,
        tenantAId: true,
        customerA: { select: sideSelect },
        customerB: { select: sideSelect },
        createdBy: { select: { id: true, name: true } },
        resolvedBy: { select: { id: true, name: true } },
      },
    });
    return rows.map((r) => {
      const [mine, other] =
        r.tenantAId === tenantId
          ? [r.customerA, r.customerB]
          : [r.customerB, r.customerA];
      const by = r.resolvedAt ? r.resolvedBy : r.createdBy;
      return {
        id: r.id,
        status: r.status,
        matchedBy: r.matchedBy,
        createdAt: r.createdAt,
        resolvedAt: r.resolvedAt,
        mine: {
          tenantId: mine.tenantId,
          customerId: mine.id,
          customerName: fullName(mine),
        },
        other: {
          tenantId: other.tenantId,
          customerId: other.id,
          branchName: other.tenant.name,
          customerName: fullName(other),
        },
        by: by ? { userId: by.id, name: by.name } : null,
      };
    });
  }
}
