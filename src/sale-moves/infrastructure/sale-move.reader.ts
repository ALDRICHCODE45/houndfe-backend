/**
 * move-sale / T1 (doc 79 §2, §3) — every read of the move eligibility and
 * preview. Uses the ROOT client on purpose: the question spans two
 * sucursales (the sale's and the target) and the link / move tables are not
 * tenant-scoped, so EVERY query names its tenant explicitly (`tenantId`, or
 * `originTenantId` on sale_moves). Read-only: nothing here writes, locks or
 * allocates (the folio is peeked, never incremented).
 *
 * Blocker sources (doc 79 §2):
 *   status / debt / payment status / fulfillment columns → `sales`
 *   ALREADY_MOVED      → sale_moves (originTenantId, originSaleId)
 *   HAS_REFUNDS        → sale_refunds (tenantId, saleId)
 *   HAS_LATER_PAYMENTS → sale_idempotency (tenantId, 'sale_payment', saleId)
 *                        — every abono goes through POST /sales/:id/payments,
 *                        which requires an Idempotency-Key — plus
 *                        sale_payments with a «Cobrar todo» collectionId
 *   STORE_CREDIT_PAID  → sale_payments method STORE_CREDIT
 *   IN_FULFILLMENT     → sale columns + shipments, delivery_route_stops,
 *                        driver_cash_custody (tenantId, saleId)
 *   HAS_LOTS           → line products with useLotsAndExpirations, or a LOT
 *                        stock movement of the sale (groupType SALE)
 *   HAS_BULK           → line quantityScale ≠ 1, a presentation line, or a
 *                        soldInBulk product
 *   HAS_BACKORDERS     → backorders (tenantId, saleId)
 *   PENDING_REQUESTS   → receipt_evidences PENDING; sale cancellation
 *                        requests whose chatbot request is NEW / IN_PROGRESS
 *   INVOICED           → no invoicing model yet (doc 77): never blocks
 */
import { DEFAULT_SALE_MOVE_CLOSED_TILL_CORRECTION_MAX_DAYS } from '../../pos-settings/domain/pos-settings';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClsService } from 'nestjs-cls';
import { barcodeTwins } from '../../products/barcode/barcode-format';
import {
  matchReasons,
  skuKey,
  type SuggestionReason,
} from '../../product-links/suggestions/suggestion-matching';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { isWritableTillFor, type SaleMoveFacts } from '../domain/move-blockers';
import { tillStatus, type CatalogMethod } from '../domain/move-preview';
import type {
  TargetProductItem,
  TargetSearchQuery,
} from '../domain/move-target-search';
import { escapeLike, foldCol } from '../../search/domain/search-text';

/** How many candidates a not-linked line lists (per line). */
export const MAX_LINE_CANDIDATES = 10;

const saleSelect = (tenantId: string) =>
  ({
    id: true,
    tenantId: true,
    status: true,
    updatedAt: true,
    folio: true,
    subtotalCents: true,
    discountCents: true,
    totalCents: true,
    paidCents: true,
    debtCents: true,
    changeDueCents: true,
    paymentStatus: true,
    confirmedAt: true,
    customerId: true,
    fulfillmentMode: true,
    deliveryMethod: true,
    deliveryStatus: true,
    stockMode: true,
    paymentIntent: true,
    shippingApprovalId: true,
    shippingChargeCents: true,
    items: {
      where: { tenantId },
      orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
      select: {
        id: true,
        productId: true,
        variantId: true,
        productName: true,
        variantName: true,
        quantity: true,
        unitPriceCents: true,
        discountAmountCents: true,
        prePriceCentsBeforeDiscount: true,
        promotionId: true,
        quantityScale: true,
        presentationId: true,
        product: {
          select: {
            sku: true,
            barcode: true,
            useLotsAndExpirations: true,
            soldInBulk: true,
          },
        },
        variant: { select: { sku: true, barcode: true } },
      },
    },
    payments: {
      where: { tenantId },
      orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
      select: {
        id: true,
        method: true,
        amountCents: true,
        metadataJson: true,
        collectionId: true,
      },
    },
    customer: {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        phoneCountryCode: true,
        phone: true,
        email: true,
      },
    },
  }) satisfies Prisma.SaleSelect;

export type MoveSale = Prisma.SaleGetPayload<{
  select: ReturnType<typeof saleSelect>;
}>;

export interface WritableTill {
  cashSessionId: string;
  registerName: string;
  openedBy: string;
  openedAt: Date;
}

export interface OriginTill {
  cashSessionId: string;
  status: string;
  frozenAt: Date | null;
  registerName: string;
  /**
   * move-sale / T3 — some session holding the sale's money (this one or
   * another: mixed) is already counted or closed (not OPEN, or frozen): the
   * move books a post-close correction there (doc 79 §6).
   */
  anyClosed: boolean;
  /**
   * move-sale / T4 (L23) — the oldest cut among those closed / frozen
   * sessions (`closedAt`, else `frozenAt`); null when none is closed.
   */
  oldestClosedAt?: Date | null;
}

/** T4 (L23) — default limit when the branch never saved its setting. */
export const DEFAULT_CLOSED_TILL_CORRECTION_MAX_DAYS =
  DEFAULT_SALE_MOVE_CLOSED_TILL_CORRECTION_MAX_DAYS;

/**
 * move-sale / T2 (verify M3) — why a target product cannot receive a moved
 * line: archived, lot-tracked (lots are never chosen by a move) or bulk.
 */
export type TargetProductProblem = 'ARCHIVED' | 'LOTS' | 'BULK';

export function targetProductProblem(p: {
  archivedAt: Date | null;
  useLotsAndExpirations: boolean;
  soldInBulk: boolean;
}): TargetProductProblem | null {
  if (p.archivedAt !== null) return 'ARCHIVED';
  if (p.useLotsAndExpirations) return 'LOTS';
  if (p.soldInBulk) return 'BULK';
  return null;
}

export type LineLink =
  | {
      status: 'LINKED';
      groupId: string;
      productId: string;
      variantId: string | null;
      /** null = the target product does not track stock. */
      stockOnHand: number | null;
      /** Set when the target product cannot take the line (M3). */
      problem?: TargetProductProblem;
      /** The target product's name (for the blocker message). */
      targetName?: string;
    }
  | { status: 'NOT_LINKED'; groupId: string | null };

export interface LineCandidate {
  productId: string;
  variantId: string | null;
  name: string;
  sku: string | null;
  barcode: string | null;
  matchedBy: SuggestionReason[];
  /** The candidate already belongs to a link group (of any branches). */
  linked: boolean;
}

/** The catalog name a sale payment was charged with (custom methods). */
export function catalogNameOf(metadataJson: unknown): string | null {
  if (!metadataJson || typeof metadataJson !== 'object') return null;
  const catalog = (metadataJson as { catalog?: unknown }).catalog;
  if (!catalog || typeof catalog !== 'object') return null;
  const name = (catalog as { name?: unknown }).name;
  return typeof name === 'string' && name.trim() ? name : null;
}

const codesOf = (barcode: string | null | undefined): string[] => {
  const code = barcode?.trim();
  return code ? [code, ...barcodeTwins(code)] : [];
};

@Injectable()
export class SaleMoveReader {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly cls: ClsService<TenantClsStore>,
  ) {}

  /**
   * move-sale verify L1 — the client of every read: the root client for the
   * eligibility / preview endpoints; inside the MOVE transaction, its own
   * transaction client (the re-checks under the move's locks read on the
   * connection the move holds: no second pool connection, one view). There
   * the caller must be unscoped (MoveTenantScope.runUnscoped): these queries
   * name both tenants, and a tenant-scoped context would rewrite their
   * `tenantId` to the session branch.
   */
  private db(): PrismaService {
    if (!this.tenantPrisma.isInTransaction()) return this.prisma;
    if (
      this.cls.get('tenantId') !== null ||
      this.cls.get('isSuperAdmin') !== true
    )
      throw new Error(
        'SaleMoveReader inside a transaction runs only unscoped (MoveTenantScope.runUnscoped)',
      );
    return this.tenantPrisma.getClient() as unknown as PrismaService;
  }

  loadSale(tenantId: string, saleId: string): Promise<MoveSale | null> {
    return this.db().sale.findFirst({
      where: { id: saleId, tenantId },
      select: saleSelect(tenantId),
    });
  }

  /** The sale-level facts (without the origin permission). */
  async saleFacts(
    sale: MoveSale,
  ): Promise<Omit<SaleMoveFacts, 'canMoveInOrigin'>> {
    const tenantId = sale.tenantId;
    const saleId = sale.id;
    const [
      moves,
      refunds,
      laterPayments,
      shipments,
      routeStops,
      custody,
      backorders,
      receipts,
      cancellations,
      lotMovements,
    ] = await Promise.all([
      this.db().saleMove.count({
        where: { originTenantId: tenantId, originSaleId: saleId },
      }),
      this.db().saleRefund.count({ where: { tenantId, saleId } }),
      this.db().saleIdempotency.count({
        where: { tenantId, operation: 'sale_payment', saleId },
      }),
      this.db().shipment.count({ where: { tenantId, saleId } }),
      this.db().deliveryRouteStop.count({ where: { tenantId, saleId } }),
      this.db().driverCashCustody.count({ where: { tenantId, saleId } }),
      this.db().backorder.count({ where: { tenantId, saleId } }),
      this.db().receiptEvidence.count({
        where: { tenantId, saleId, status: 'PENDING' },
      }),
      this.db().saleCancellationRequest.count({
        where: {
          tenantId,
          saleId,
          chatbotRequest: {
            is: { tenantId, status: { in: ['NEW', 'IN_PROGRESS'] } },
          },
        },
      }),
      this.db().stockMovement.count({
        where: {
          tenantId,
          groupType: 'SALE',
          groupId: saleId,
          lotId: { not: null },
        },
      }),
    ]);
    return {
      status: sale.status,
      alreadyMoved: moves > 0,
      invoiced: false,
      refundCount: refunds,
      debtCents: sale.debtCents,
      paymentStatus: sale.paymentStatus,
      laterPaymentCount:
        laterPayments +
        sale.payments.filter((p) => p.collectionId !== null).length,
      storeCreditPaymentCount: sale.payments.filter(
        (p) => p.method === 'STORE_CREDIT',
      ).length,
      fulfillment: {
        fulfillmentMode: sale.fulfillmentMode,
        deliveryMethod: sale.deliveryMethod,
        deliveryStatus: sale.deliveryStatus,
        stockMode: sale.stockMode,
        paymentIntent: sale.paymentIntent,
        shippingApprovalId: sale.shippingApprovalId,
        shippingChargeCents: sale.shippingChargeCents,
        shipmentCount: shipments,
        routeStopCount: routeStops,
        driverCustodyCount: custody,
      },
      hasLots:
        lotMovements > 0 ||
        sale.items.some((i) => i.product.useLotsAndExpirations),
      hasBulk: sale.items.some(
        (i) =>
          i.quantityScale !== 1 ||
          i.presentationId !== null ||
          i.product.soldInBulk,
      ),
      backorderCount: backorders,
      pendingReceiptCount: receipts,
      pendingCancellationRequestCount: cancellations,
    };
  }

  async tenantName(tenantId: string): Promise<string | null> {
    const row = await this.db().tenant.findFirst({
      where: { id: tenantId },
      select: { name: true },
    });
    return row?.name ?? null;
  }

  /**
   * OPEN, non-frozen sessions of `tenantId` the actor may bind POS money to
   * (the cash ledger rule: the actor owns the session; see
   * `isWritableTillFor`), oldest first.
   */
  async writableTills(
    tenantId: string,
    actorId: string,
  ): Promise<WritableTill[]> {
    const rows = await this.db().cashSession.findMany({
      where: {
        tenantId,
        status: 'OPEN',
        frozenAt: null,
        cashierUserId: actorId,
      },
      orderBy: [{ openedAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        status: true,
        frozenAt: true,
        cashierUserId: true,
        openedAt: true,
        register: { select: { name: true } },
        cashier: { select: { name: true } },
      },
    });
    return rows
      .filter((row) => isWritableTillFor(row, actorId))
      .map((row) => ({
        cashSessionId: row.id,
        registerName: row.register.name,
        openedBy: row.cashier.name,
        openedAt: row.openedAt,
      }));
  }

  /**
   * The session the sale's money was registered in: the session of its
   * PAYMENT / SALE (change) cash movements, or — a sale that arrived by a
   * move (verify H2) — the SALE_MOVED_IN rows of its payments. Null when the
   * sale wrote no till movement. Several sessions (never for a sale without
   * later payments) → the earliest movement's, with `anyClosed` over all of
   * them (T3).
   */
  async originTill(sale: MoveSale): Promise<OriginTill | null> {
    const paymentIds = sale.payments.map((p) => p.id);
    const movements = await this.db().cashMovement.findMany({
      where: {
        tenantId: sale.tenantId,
        OR: [
          { sourceType: 'PAYMENT', sourceId: { in: paymentIds } },
          { kind: 'SALE_MOVED_IN', sourceId: { in: paymentIds } },
          { sourceType: 'SALE', sourceId: sale.id },
        ],
      },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      select: { sessionId: true },
    });
    if (!movements.length) return null;
    const sessions = await this.db().cashSession.findMany({
      where: {
        tenantId: sale.tenantId,
        id: { in: [...new Set(movements.map((m) => m.sessionId))] },
      },
      select: {
        id: true,
        status: true,
        frozenAt: true,
        closedAt: true,
        register: { select: { name: true } },
      },
    });
    const session = sessions.find((s) => s.id === movements[0].sessionId);
    if (!session) return null;
    const cuts = sessions
      .filter((s) => tillStatus(s) === 'CLOSED')
      .map((s) => s.closedAt ?? s.frozenAt)
      .filter((at): at is Date => at !== null)
      .sort((a, b) => a.getTime() - b.getTime());
    return {
      cashSessionId: session.id,
      status: session.status,
      frozenAt: session.frozenAt,
      registerName: session.register.name,
      anyClosed: sessions.some((s) => tillStatus(s) === 'CLOSED'),
      oldestClosedAt: cuts[0] ?? null,
    };
  }

  /**
   * move-sale / T4 (L23) — the branch setting
   * `saleMove.closedTillCorrectionMaxDays` (tenant_pos_settings): days after
   * a till's cut its money may still leave by a move. No settings row → 30;
   * a stored null = no limit. Explicit tenant filter.
   */
  async closedTillCorrectionMaxDays(tenantId: string): Promise<number | null> {
    const row = await this.db().tenantPosSettings.findFirst({
      where: { tenantId },
      select: { saleMoveClosedTillCorrectionMaxDays: true },
    });
    return row
      ? row.saleMoveClosedTillCorrectionMaxDays
      : DEFAULT_CLOSED_TILL_CORRECTION_MAX_DAYS;
  }

  /**
   * Each line's product in the target through the link group (doc 75) and,
   * for a variant line, the variant link (same group and variantLinkKey).
   * A product linked without its variant linked is NOT_LINKED (doc 79 §3).
   */
  async lineLinks(
    sale: MoveSale,
    targetTenantId: string,
  ): Promise<Map<string, LineLink>> {
    const origin = sale.tenantId;
    const productIds = [...new Set(sale.items.map((i) => i.productId))];
    const variantIds = [
      ...new Set(
        sale.items.map((i) => i.variantId).filter((v): v is string => !!v),
      ),
    ];
    const members = await this.db().productLinkMember.findMany({
      where: { tenantId: origin, productId: { in: productIds } },
      select: { productId: true, groupId: true },
    });
    const groupOf = new Map(members.map((m) => [m.productId, m.groupId]));
    const groupIds = [...new Set(members.map((m) => m.groupId))];
    const targetMembers = groupIds.length
      ? await this.db().productLinkMember.findMany({
          where: { tenantId: targetTenantId, groupId: { in: groupIds } },
          select: { groupId: true, productId: true },
        })
      : [];
    const targetProductOf = new Map(
      targetMembers.map((m) => [m.groupId, m.productId]),
    );
    const originVariantLinks = variantIds.length
      ? await this.db().productVariantLink.findMany({
          where: { tenantId: origin, variantId: { in: variantIds } },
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
      ? await this.db().productVariantLink.findMany({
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
    const targetProductIds = [
      ...new Set(targetMembers.map((m) => m.productId)),
    ];
    const targetVariantIds = [
      ...new Set(targetVariantLinks.map((l) => l.variantId)),
    ];
    // An empty `in` list matches nothing (no query error).
    const [products, variants] = await Promise.all([
      this.db().product.findMany({
        where: { tenantId: targetTenantId, id: { in: targetProductIds } },
        select: {
          id: true,
          name: true,
          useStock: true,
          type: true,
          quantity: true,
          archivedAt: true,
          useLotsAndExpirations: true,
          soldInBulk: true,
        },
      }),
      this.db().variant.findMany({
        where: { tenantId: targetTenantId, id: { in: targetVariantIds } },
        select: { id: true, productId: true, quantity: true },
      }),
    ]);
    const productById = new Map(products.map((p) => [p.id, p]));
    const variantById = new Map(variants.map((v) => [v.id, v]));
    const tracks = (p: { useStock: boolean; type: string }) =>
      p.useStock && p.type === 'PRODUCT';

    const out = new Map<string, LineLink>();
    for (const item of sale.items) {
      const groupId = groupOf.get(item.productId) ?? null;
      const targetProductId = groupId
        ? targetProductOf.get(groupId)
        : undefined;
      const product = targetProductId
        ? productById.get(targetProductId)
        : undefined;
      if (!groupId || !product) {
        out.set(item.id, { status: 'NOT_LINKED', groupId });
        continue;
      }
      const problem = targetProductProblem(product);
      const suitability = problem ? { problem, targetName: product.name } : {};
      if (!item.variantId) {
        out.set(item.id, {
          status: 'LINKED',
          groupId,
          productId: product.id,
          variantId: null,
          stockOnHand: tracks(product) ? product.quantity : null,
          ...suitability,
        });
        continue;
      }
      const link = keyOf.get(item.variantId);
      const targetVariantId =
        link && link.groupId === groupId
          ? targetVariantOf.get(`${link.groupId}|${link.key}`)
          : undefined;
      const variant = targetVariantId
        ? variantById.get(targetVariantId)
        : undefined;
      if (!variant || variant.productId !== product.id) {
        out.set(item.id, { status: 'NOT_LINKED', groupId });
        continue;
      }
      out.set(item.id, {
        status: 'LINKED',
        groupId,
        productId: product.id,
        variantId: variant.id,
        stockOnHand: tracks(product) ? variant.quantity : null,
        ...suitability,
      });
    }
    return out;
  }

  /**
   * LINK_EXISTING candidates of a not-linked line in the target (doc 75
   * §6.1 matching, codes only): the same trimmed case-insensitive SKU or the
   * same barcode / its UPC-A ↔ EAN-13 twin. Non-archived products (a plain
   * line) or variants of non-archived products (a variant line); never a
   * lot-tracked or bulk product (T2, verify M3: a move cannot sell them).
   * Reasons are re-derived with the shared `matchReasons`.
   */
  async lineCandidates(
    item: MoveSale['items'][number],
    targetTenantId: string,
  ): Promise<LineCandidate[]> {
    const anchor = item.variantId
      ? {
          sku: item.variant?.sku ?? null,
          barcode: item.variant?.barcode ?? null,
        }
      : { sku: item.product.sku, barcode: item.product.barcode };
    const sku = skuKey(anchor.sku);
    const codes = codesOf(anchor.barcode);
    if (!sku && codes.length === 0) return [];
    const skuSql = (column: string) =>
      sku
        ? Prisma.sql`lower(btrim(${Prisma.raw(column)})) = ${sku}`
        : Prisma.sql`FALSE`;
    const codeSql = (column: string) =>
      codes.length
        ? Prisma.sql`btrim(${Prisma.raw(column)}) = ANY(${codes}::text[])`
        : Prisma.sql`FALSE`;
    type Row = {
      productId: string;
      variantId: string | null;
      name: string;
      sku: string | null;
      barcode: string | null;
      linked: boolean;
    };
    const rows = item.variantId
      ? await this.db().$queryRaw<Row[]>`
          SELECT v."productId" AS "productId", v."id" AS "variantId",
                 p."name" || ' · ' || v."name" AS "name",
                 v."sku" AS "sku", v."barcode" AS "barcode",
                 EXISTS (SELECT 1 FROM "product_variant_links" l
                         WHERE l."tenantId" = v."tenantId" AND l."variantId" = v."id") AS "linked"
          FROM "variants" v
          JOIN "products" p ON p."id" = v."productId" AND p."tenantId" = v."tenantId"
          WHERE v."tenantId" = ${targetTenantId}
            AND p."archivedAt" IS NULL
            AND p."useLotsAndExpirations" = false
            AND p."soldInBulk" = false
            AND (${skuSql('v."sku"')} OR ${codeSql('v."barcode"')})
          ORDER BY p."name", v."name", v."id"
          LIMIT ${MAX_LINE_CANDIDATES * 2}`
      : await this.db().$queryRaw<Row[]>`
          SELECT p."id" AS "productId", NULL::text AS "variantId", p."name" AS "name",
                 p."sku" AS "sku", p."barcode" AS "barcode",
                 EXISTS (SELECT 1 FROM "product_link_members" m
                         WHERE m."tenantId" = p."tenantId" AND m."productId" = p."id") AS "linked"
          FROM "products" p
          WHERE p."tenantId" = ${targetTenantId}
            AND p."archivedAt" IS NULL
            AND p."useLotsAndExpirations" = false
            AND p."soldInBulk" = false
            AND p."hasVariants" = false
            AND (${skuSql('p."sku"')} OR ${codeSql('p."barcode"')})
          ORDER BY p."name", p."id"
          LIMIT ${MAX_LINE_CANDIDATES * 2}`;
    const out: LineCandidate[] = [];
    for (const row of rows) {
      const matchedBy = matchReasons(
        { name: '', sku: anchor.sku, barcode: anchor.barcode },
        { name: '', sku: row.sku, barcode: row.barcode },
        false,
      );
      if (matchedBy.length === 0) continue;
      out.push({ ...row, matchedBy });
      if (out.length === MAX_LINE_CANDIDATES) break;
    }
    return out;
  }

  /** The customer linked to the sale's customer in the target (doc 76). */
  async linkedCustomer(
    originTenantId: string,
    customerId: string,
    targetTenantId: string,
  ): Promise<{ customerId: string; groupId: string } | null> {
    const member = await this.db().customerLinkMember.findFirst({
      where: { tenantId: originTenantId, customerId },
      select: { groupId: true },
    });
    if (!member) return null;
    const target = await this.db().customerLinkMember.findFirst({
      where: { tenantId: targetTenantId, groupId: member.groupId },
      select: { customerId: true },
    });
    return target
      ? { customerId: target.customerId, groupId: member.groupId }
      : null;
  }

  /** The target's ACTIVE payment-method catalog. */
  async activeCatalog(targetTenantId: string): Promise<CatalogMethod[]> {
    return this.db().paymentMethod.findMany({
      where: { tenantId: targetTenantId, isActive: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, category: true },
    });
  }

  /**
   * move-sale / L14 (doc 79 §3.1) — the target products a LINK_EXISTING
   * resolution accepts, matching `query.folded` as a substring (accent- and
   * case-folded like the global search) on the product name, the variant
   * name, the SKU and the barcode. Not archived, not lot-tracked, not bulk
   * (verify M3). A product without variants is one row; a product with
   * variants lists each variant (its own SKU / barcode / stock). Up to
   * `limit + 1` rows after `query.after` in the order (name, variant name,
   * row id). Both branches name the target tenant on every table.
   */
  async targetProducts(
    targetTenantId: string,
    query: TargetSearchQuery,
  ): Promise<TargetProductItem[]> {
    const pattern = `%${escapeLike(query.folded)}%`;
    const hit = (column: string) =>
      Prisma.sql`${foldCol(column)} LIKE ${pattern}`;
    const after = query.after
      ? Prisma.sql`WHERE (r."name", r."sortVariant", r."rowId") > (${query.after.name}, ${query.after.variantName}, ${query.after.rowId})`
      : Prisma.empty;
    const rows = await this.db().$queryRaw<
      Array<TargetProductItem & { sortVariant: string; rowId: string }>
    >`
      SELECT r.* FROM (
        SELECT p."id" AS "productId", p."name" AS "name",
               NULL::text AS "variantId", NULL::text AS "variantName",
               ''::text AS "sortVariant", p."id" AS "rowId",
               p."sku" AS "sku", p."barcode" AS "barcode",
               EXISTS (SELECT 1 FROM "product_link_members" m
                       WHERE m."tenantId" = p."tenantId" AND m."productId" = p."id") AS "linked",
               CASE WHEN p."useStock" AND p."type" = 'PRODUCT' THEN p."quantity" END AS "stock"
        FROM "products" p
        WHERE p."tenantId" = ${targetTenantId}
          AND p."archivedAt" IS NULL
          AND p."useLotsAndExpirations" = false
          AND p."soldInBulk" = false
          AND p."hasVariants" = false
          AND (${hit('p."name"')} OR ${hit('p."sku"')} OR ${hit('p."barcode"')})
        UNION ALL
        SELECT p."id", p."name", v."id", v."name", v."name", v."id",
               v."sku", v."barcode",
               EXISTS (SELECT 1 FROM "product_variant_links" l
                       WHERE l."tenantId" = v."tenantId" AND l."variantId" = v."id"),
               CASE WHEN p."useStock" AND p."type" = 'PRODUCT' THEN v."quantity" END
        FROM "variants" v
        JOIN "products" p ON p."id" = v."productId" AND p."tenantId" = ${targetTenantId}
        WHERE v."tenantId" = ${targetTenantId}
          AND p."archivedAt" IS NULL
          AND p."useLotsAndExpirations" = false
          AND p."soldInBulk" = false
          AND p."hasVariants" = true
          AND (${hit('p."name"')} OR ${hit('v."name"')} OR ${hit('v."sku"')} OR ${hit('v."barcode"')})
      ) r
      ${after}
      ORDER BY r."name", r."sortVariant", r."rowId"
      LIMIT ${query.limit + 1}`;
    return rows.map((r) => ({
      productId: r.productId,
      name: r.name,
      variantId: r.variantId,
      variantName: r.variantName,
      sku: r.sku,
      barcode: r.barcode,
      linked: r.linked,
      stock: r.stock,
    }));
  }

  /** The folio counter of the period (peek only: never upserted). */
  async folioLastNumber(
    targetTenantId: string,
    period: string,
  ): Promise<number | null> {
    const row = await this.db().saleFolioCounter.findUnique({
      where: { tenantId_period: { tenantId: targetTenantId, period } },
      select: { lastNumber: true },
    });
    return row?.lastNumber ?? null;
  }
}
