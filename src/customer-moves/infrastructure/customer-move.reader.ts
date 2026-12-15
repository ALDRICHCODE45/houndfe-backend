/**
 * move-user-customer / T7 (doc 80 §4) — the reads of a customer move. Every
 * query names its tenant explicitly: the eligibility / preview pass the root
 * client; the move passes its own transaction client, used unscoped
 * (MoveTenantScope.runUnscoped), so the re-checks read on the connection
 * that holds the move's locks.
 */
import { Prisma } from '@prisma/client';
import { customerLockKey } from '../../customer-links/link/customer-link.store';
import {
  customerOpenDebtCents,
  customerStoreCreditCents,
} from '../../customers/infrastructure/prisma-customer.repository';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import type {
  CustomerMoney,
  QuotationLineTarget,
} from '../domain/customer-move-rules';

export type Db = PrismaService | Prisma.TransactionClient;

export interface MoveCustomerRow {
  id: string;
  firstName: string;
  lastName: string | null;
  archivedAt: Date | null;
  movedToTenantId: string | null;
  movedToCustomerId: string | null;
  storeCreditBalanceCents: number;
  creditEnabled: boolean | null;
  creditLimitCents: number | null;
  creditDays: number | null;
  creditNote: string | null;
}

const CUSTOMER_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  archivedAt: true,
  movedToTenantId: true,
  movedToCustomerId: true,
  storeCreditBalanceCents: true,
  creditEnabled: true,
  creditLimitCents: true,
  creditDays: true,
  creditNote: true,
} as const;

export interface OpenQuotationRow {
  id: string;
  folio: string | null;
  status: 'DRAFT' | 'SENT';
  totalCents: number;
  items: Array<{
    id: string;
    productId: string;
    variantId: string | null;
    productName: string;
    presentationId: string | null;
    quantityScale: number;
  }>;
}

export interface LineTargetRef {
  productId: string;
  variantId: string | null;
  archived: boolean;
  soldInBulk: boolean;
}

export interface StaysInOrigin {
  sales: number;
  drafts: number;
  openOrders: number;
  backorders: number;
  chatbotRequests: number;
}

export const customerName = (c: {
  firstName: string;
  lastName: string | null;
}) => [c.firstName, c.lastName].filter((v) => v && v.trim()).join(' ');

export class CustomerMoveReader {
  customer(
    db: Db,
    tenantId: string,
    customerId: string,
  ): Promise<MoveCustomerRow | null> {
    return db.customer.findFirst({
      where: { tenantId, id: customerId },
      select: CUSTOMER_SELECT,
    });
  }

  /**
   * The move's lock 2 (§4.3): the doc 76 per-customer advisory keys
   * (`customer-link-source:<tenant>:<customer>`, customerLockKey), sorted,
   * in one round — the keys linking, unlinking, copies, shared credit and
   * shared store credit take BEFORE any customer row, so the move takes
   * them before its customer row too (no lock-order inversion). The copy
   * engine re-takes the same keys later (advisory locks are re-entrant in
   * a session: no wait).
   */
  async lockLinkKeys(
    db: Db,
    refs: ReadonlyArray<{ tenantId: string; customerId: string }>,
  ): Promise<void> {
    const keys = [
      ...new Set(refs.map((r) => customerLockKey(r.tenantId, r.customerId))),
    ].sort();
    for (const key of keys)
      await db.$queryRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
      );
  }

  /**
   * The move's lock 3 (§4.3): the origin customer FOR UPDATE, then its row
   * re-read on the same connection. The store-credit ledger and the POS
   * charge lock this row first (FOR NO KEY UPDATE), so no credit or debt can
   * land between this check and the commit.
   */
  async lockCustomer(
    db: Db,
    tenantId: string,
    customerId: string,
  ): Promise<MoveCustomerRow | null> {
    const rows = await db.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`SELECT "id" FROM "customers" WHERE "id" = ${customerId} AND "tenantId" = ${tenantId} FOR UPDATE`,
    );
    if (!rows.length) return null;
    return this.customer(db, tenantId, customerId);
  }

  /** Debt and store credit «calculados igual que al borrar un cliente». */
  async money(
    db: Db,
    tenantId: string,
    customer: MoveCustomerRow,
  ): Promise<CustomerMoney> {
    return {
      openDebtCents: await customerOpenDebtCents(
        db as unknown as Parameters<typeof customerOpenDebtCents>[0],
        customer.id,
        tenantId,
      ),
      storeCreditCents: customerStoreCreditCents(customer),
    };
  }

  /** The customer of the source's link group in `targetTenantId`, if any. */
  async linkedIn(
    db: Db,
    tenantId: string,
    customerId: string,
    targetTenantId: string,
  ): Promise<{ customerId: string; archived: boolean } | null> {
    const member = await db.customerLinkMember.findUnique({
      where: { tenantId_customerId: { tenantId, customerId } },
      select: { groupId: true },
    });
    if (!member) return null;
    const there = await db.customerLinkMember.findUnique({
      where: {
        groupId_tenantId: { groupId: member.groupId, tenantId: targetTenantId },
      },
      select: { customerId: true },
    });
    if (!there) return null;
    const row = await db.customer.findFirst({
      where: { tenantId: targetTenantId, id: there.customerId },
      select: { archivedAt: true },
    });
    return {
      customerId: there.customerId,
      archived: !row || row.archivedAt !== null,
    };
  }

  async tenantName(db: Db, tenantId: string): Promise<string | null> {
    const row = await db.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true },
    });
    return row?.name ?? null;
  }

  /**
   * The customer's DRAFT / SENT quotations of the origin with their lines,
   * oldest first. `lock` (the move): the rows FOR UPDATE ordered by id first
   * (the quotation writers' root lock), after the customer lock.
   */
  async openQuotations(
    db: Db,
    tenantId: string,
    customerId: string,
    lock: boolean,
  ): Promise<OpenQuotationRow[]> {
    if (lock)
      await db.$queryRaw(
        Prisma.sql`SELECT "id" FROM "quotations" WHERE "tenantId" = ${tenantId} AND "customerId" = ${customerId} AND "status" IN ('DRAFT', 'SENT') ORDER BY "id" FOR UPDATE`,
      );
    const rows = await db.quotation.findMany({
      where: { tenantId, customerId, status: { in: ['DRAFT', 'SENT'] } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        folio: true,
        status: true,
        totalCents: true,
        items: {
          where: { tenantId },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            productId: true,
            variantId: true,
            productName: true,
            presentationId: true,
            quantityScale: true,
          },
        },
      },
    });
    return rows as OpenQuotationRow[];
  }

  /**
   * Each line's product in the target through the doc 75 link group and,
   * for a variant line, the variant link (same group and variantLinkKey):
   * the same mapping the doc 79 move uses (SaleMoveReader.lineLinks). A
   * product linked without its variant linked has no target.
   */
  async lineTargets(
    db: Db,
    originTenantId: string,
    targetTenantId: string,
    lines: ReadonlyArray<{
      id: string;
      productId: string;
      variantId: string | null;
    }>,
  ): Promise<Map<string, LineTargetRef | null>> {
    const out = new Map<string, LineTargetRef | null>();
    if (!lines.length) return out;
    const productIds = [...new Set(lines.map((l) => l.productId))];
    const variantIds = [
      ...new Set(lines.map((l) => l.variantId).filter((v): v is string => !!v)),
    ];
    const members = await db.productLinkMember.findMany({
      where: { tenantId: originTenantId, productId: { in: productIds } },
      select: { productId: true, groupId: true },
    });
    const groupOf = new Map(members.map((m) => [m.productId, m.groupId]));
    const groupIds = [...new Set(members.map((m) => m.groupId))];
    const targetMembers = groupIds.length
      ? await db.productLinkMember.findMany({
          where: { tenantId: targetTenantId, groupId: { in: groupIds } },
          select: { groupId: true, productId: true },
        })
      : [];
    const targetProductOf = new Map(
      targetMembers.map((m) => [m.groupId, m.productId]),
    );
    const originVariantLinks = variantIds.length
      ? await db.productVariantLink.findMany({
          where: { tenantId: originTenantId, variantId: { in: variantIds } },
          select: { variantId: true, groupId: true, variantLinkKey: true },
        })
      : [];
    const keyOf = new Map(
      originVariantLinks.map((l) => [
        l.variantId,
        { groupId: l.groupId, key: l.variantLinkKey },
      ]),
    );
    const targetVariantLinks = originVariantLinks.length
      ? await db.productVariantLink.findMany({
          where: {
            tenantId: targetTenantId,
            groupId: {
              in: [...new Set(originVariantLinks.map((l) => l.groupId))],
            },
            variantLinkKey: {
              in: originVariantLinks.map((l) => l.variantLinkKey),
            },
          },
          select: { groupId: true, variantLinkKey: true, variantId: true },
        })
      : [];
    const targetVariantOf = new Map(
      targetVariantLinks.map((l) => [
        `${l.groupId}|${l.variantLinkKey}`,
        l.variantId,
      ]),
    );
    const [products, variants] = await Promise.all([
      db.product.findMany({
        where: {
          tenantId: targetTenantId,
          id: { in: [...new Set(targetMembers.map((m) => m.productId))] },
        },
        select: { id: true, archivedAt: true, soldInBulk: true },
      }),
      db.variant.findMany({
        where: {
          tenantId: targetTenantId,
          id: { in: [...new Set(targetVariantLinks.map((l) => l.variantId))] },
        },
        select: { id: true, productId: true },
      }),
    ]);
    const productById = new Map(products.map((p) => [p.id, p]));
    const variantById = new Map(variants.map((v) => [v.id, v]));

    for (const line of lines) {
      const groupId = groupOf.get(line.productId);
      const targetProductId = groupId ? targetProductOf.get(groupId) : null;
      const product = targetProductId ? productById.get(targetProductId) : null;
      if (!groupId || !product) {
        out.set(line.id, null);
        continue;
      }
      const base = {
        productId: product.id,
        archived: product.archivedAt !== null,
        soldInBulk: product.soldInBulk,
      };
      if (!line.variantId) {
        out.set(line.id, { ...base, variantId: null });
        continue;
      }
      const link = keyOf.get(line.variantId);
      const targetVariantId =
        link && link.groupId === groupId
          ? targetVariantOf.get(`${link.groupId}|${link.key}`)
          : undefined;
      const variant = targetVariantId
        ? variantById.get(targetVariantId)
        : undefined;
      out.set(
        line.id,
        variant && variant.productId === product.id
          ? { ...base, variantId: variant.id }
          : null,
      );
    }
    return out;
  }

  /** The quotation lines with their resolved targets, for the rules. */
  async quotationLineTargets(
    db: Db,
    originTenantId: string,
    targetTenantId: string,
    quotations: readonly OpenQuotationRow[],
  ): Promise<Map<string, QuotationLineTarget[]>> {
    const lines = quotations.flatMap((q) => q.items);
    const targets = await this.lineTargets(
      db,
      originTenantId,
      targetTenantId,
      lines,
    );
    return new Map(
      quotations.map((q) => [
        q.id,
        q.items.map((i) => ({
          productName: i.productName,
          presentationId: i.presentationId,
          quantityScale: i.quantityScale,
          target: targets.get(i.id) ?? null,
        })),
      ]),
    );
  }

  /** §4.2 `staysInOrigin` (informative). */
  async staysInOrigin(
    db: Db,
    tenantId: string,
    customerId: string,
  ): Promise<StaysInOrigin> {
    const [sales, drafts, openOrders, backorders, chatbotRequests] =
      await Promise.all([
        db.sale.count({
          where: { tenantId, customerId, status: { not: 'DRAFT' } },
        }),
        db.sale.count({ where: { tenantId, customerId, status: 'DRAFT' } }),
        db.sale.count({
          where: {
            tenantId,
            customerId,
            status: 'CONFIRMED',
            deliveryStatus: { in: ['PENDING', 'SHIPPED'] },
          },
        }),
        db.backorder.count({
          where: {
            tenantId,
            customerId,
            status: { in: ['WAITING', 'RESERVED'] },
          },
        }),
        db.chatbotRequest.count({
          where: {
            tenantId,
            customerId,
            status: { in: ['NEW', 'IN_PROGRESS'] },
          },
        }),
      ]);
    return { sales, drafts, openOrders, backorders, chatbotRequests };
  }

  /** Active pets and addresses of the customer (the copy counts). */
  async copyCounts(
    db: Db,
    tenantId: string,
    customerId: string,
  ): Promise<{ addresses: number; pets: number }> {
    const [addresses, pets] = await Promise.all([
      db.customerAddress.count({ where: { tenantId, customerId } }),
      db.customerPet.count({
        where: { tenantId, customerId, status: 'ACTIVE' },
      }),
    ]);
    return { addresses, pets };
  }

  /** Whether `userId` is a member of `tenantId` (the moved quotation seller). */
  async isMember(db: Db, tenantId: string, userId: string): Promise<boolean> {
    return (
      (await db.tenantMembership.count({ where: { tenantId, userId } })) > 0
    );
  }
}
