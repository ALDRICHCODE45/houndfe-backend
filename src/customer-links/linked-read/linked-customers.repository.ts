/**
 * linked-customers / T2 (doc 76 §3.3) — the cross-branch reads of `GET
 * /customers/:id/linked`. Uses the ROOT client on purpose: the link and
 * decision tables are not tenant-scoped and the reads are about OTHER
 * branches, so every query names its tenant explicitly (`tenantId` in every
 * customer `where`; nested customers are reached through the composite
 * (tenantId, customerId) FKs, so they always live in the row's own branch).
 * The caller (`LinkedCustomersReader`) decides which branches may be read;
 * this class never checks permissions.
 *
 * Never selects money (credit override, store credit), `isTrusted` or sales
 * (S8).
 */
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../shared/prisma/prisma.service';
import {
  customerDisplayName,
  customerSnapshot,
  type LinkedCustomerSnapshot,
} from './linked-customer-fields';

export interface LinkedCustomerMember {
  tenantId: string;
  customerId: string;
  /** The branch (tenant) name. */
  branchName: string;
  /** First + last name: shown even with NONE (S5). */
  customerName: string;
}

export interface LinkedCustomerDecisionRow {
  id: string;
  status: 'PENDING' | 'DISTINCT';
  matchedBy: string[];
  /** The other side of the pair (another branch). */
  other: {
    tenantId: string;
    branchName: string;
    customerId: string;
    customerName: string;
  };
  /** Who decided (resolver once resolved, else creator); null if deleted. */
  by: { userId: string; name: string } | null;
  at: Date;
}

/** Any client with the customer delegate (root, or a transaction client). */
export type CustomerSnapshotClient = Pick<PrismaService, 'customer'>;

/** The §6.1 scalar columns + archive flag; no money columns. */
export const LINKED_CUSTOMER_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  phoneCountryCode: true,
  phone: true,
  email: true,
  businessName: true,
  rfc: true,
  fiscalRegime: true,
  fiscalZipCode: true,
  billingStreet: true,
  billingExteriorNumber: true,
  billingInteriorNumber: true,
  billingZipCode: true,
  billingNeighborhood: true,
  billingMunicipality: true,
  billingCity: true,
  billingState: true,
  comments: true,
  globalPriceListId: true,
  preferredPaymentMethod: true,
  archivedAt: true,
} as const;

const sideSelect = {
  firstName: true,
  lastName: true,
  tenant: { select: { name: true } },
} as const;

const userSelect = { select: { id: true, name: true } } as const;

@Injectable()
export class LinkedCustomersRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The comparable picture of a customer in `tenantId` (archived included);
   * null if it does not exist there. `client`: the phase-3 apply may re-read
   * inside its own transaction; default the root client.
   */
  async snapshot(
    tenantId: string,
    customerId: string,
    client: CustomerSnapshotClient = this.prisma,
  ): Promise<LinkedCustomerSnapshot | null> {
    const row = await client.customer.findFirst({
      where: { id: customerId, tenantId },
      select: LINKED_CUSTOMER_SELECT,
    });
    return row ? customerSnapshot(tenantId, row) : null;
  }

  async groupOf(tenantId: string, customerId: string): Promise<string | null> {
    const row = await this.prisma.customerLinkMember.findUnique({
      where: { tenantId_customerId: { tenantId, customerId } },
      select: { groupId: true },
    });
    return row?.groupId ?? null;
  }

  async members(groupId: string): Promise<LinkedCustomerMember[]> {
    const rows = await this.prisma.customerLinkMember.findMany({
      where: { groupId },
      select: {
        tenantId: true,
        customerId: true,
        tenant: { select: { name: true } },
        customer: { select: { firstName: true, lastName: true } },
      },
    });
    return rows.map((r) => ({
      tenantId: r.tenantId,
      customerId: r.customerId,
      branchName: r.tenant.name,
      customerName: customerDisplayName(
        r.customer.firstName,
        r.customer.lastName,
      ),
    }));
  }

  /**
   * PENDING and DISTINCT pair decisions of the customer, on either side of
   * the canonical order, newest first.
   */
  async decisions(
    tenantId: string,
    customerId: string,
  ): Promise<LinkedCustomerDecisionRow[]> {
    const rows = await this.prisma.customerPairDecision.findMany({
      where: {
        OR: [
          { tenantAId: tenantId, customerAId: customerId },
          { tenantBId: tenantId, customerBId: customerId },
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: {
        id: true,
        status: true,
        matchedBy: true,
        tenantAId: true,
        customerAId: true,
        tenantBId: true,
        customerBId: true,
        createdAt: true,
        resolvedAt: true,
        customerA: { select: sideSelect },
        customerB: { select: sideSelect },
        createdBy: userSelect,
        resolvedBy: userSelect,
      },
    });
    return rows.map((r) => {
      const sessionIsA = r.tenantAId === tenantId;
      const side = sessionIsA ? r.customerB : r.customerA;
      const resolved = r.resolvedAt !== null;
      const by = resolved ? r.resolvedBy : r.createdBy;
      return {
        id: r.id,
        status: r.status,
        matchedBy: r.matchedBy,
        other: {
          tenantId: sessionIsA ? r.tenantBId : r.tenantAId,
          customerId: sessionIsA ? r.customerBId : r.customerAId,
          branchName: side.tenant.name,
          customerName: customerDisplayName(side.firstName, side.lastName),
        },
        by: by ? { userId: by.id, name: by.name } : null,
        at: resolved ? (r.resolvedAt as Date) : r.createdAt,
      };
    });
  }
}
