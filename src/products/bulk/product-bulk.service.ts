/**
 * bulk-selling / T1 (S1, S2) — POST /products/:id/bulk: converts a product to
 * bulk («granel», `quantityScale` 1000) or back to units, in ONE transaction.
 *
 * Lock order: catalog lifecycle (shared, like every product writer) → the
 * journal locks of the product (product row FOR UPDATE, its lots, its
 * variants; StockJournalWriter order) → reads and checks → writes.
 *
 * What is rescaled (×1000 to bulk, ÷1000 back):
 *   - stock buckets through the journal (untracked portion, lots, variants):
 *     one `UNIT_CONVERSION` row per non-zero bucket, stamped with the new
 *     `quantityScale`; zero buckets write nothing;
 *   - `minQuantity` of the product and its variants, the online custom
 *     quantity (`onlineStockPresentationCustomQty`) of both, and the tier
 *     thresholds (`tier_prices`, `variant_tier_prices`.minQuantity).
 * Prices are NOT touched: for a bulk product they mean «per 1 kg / 1 l» (S3).
 *
 * Refusals (nothing written):
 *   - 404 PRODUCT_NOT_FOUND; 409 BULK_VERSION_CONFLICT (`expectedVersion` ≠
 *     product `stockVersion`, body `currentVersion`);
 *   - 422 BULK_NOT_ALLOWED_FOR_SERVICE / BULK_UNIT_NOT_ALLOWED (only
 *     KILOGRAMO / LITRO products can be bulk; GRAMO stays scale 1);
 *   - 409 BULK_CONVERSION_BLOCKED (`blockers: [{kind, count}]`) while work in
 *     flight holds quantities in the OLD unit: draft sales or open quotations
 *     with a line of the product, active backorders, deferred-sale holds,
 *     deferred-sale shortages, transfers not settled, purchase orders with
 *     pending quantities and — going back to units — active presentations.
 *     Refusing is safer than rewriting those documents (agent decision).
 *   - 409 BULK_CONVERSION_NOT_WHOLE (`details: [{kind, id, quantity,
 *     quantityDisplay}]`) going back when any rescaled value is not a whole
 *     number of kg / l;
 *   - 422 BULK_CONVERSION_OUT_OF_RANGE when ×1000 would overflow INTEGER.
 * Converting to the state the product already has is a no-op (200).
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { lockCatalogLifecycle } from '../../catalog-editorial/infrastructure/prisma-catalog-lifecycle-gate';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  BULK_SCALE,
  MAX_INT_QUANTITY,
  isBulkUnit,
  quantityDisplay,
} from '../domain/bulk-quantity';
import { ProductStockJournal } from '../infrastructure/product-stock-journal';
import { ProductsService } from '../products.service';
import { conflict, productNotFound, unprocessable } from './bulk-http-errors';
import type { ConvertBulkDto } from './dto/bulk.dto';

export type BulkBlockerKind =
  | 'DRAFT_SALES'
  | 'OPEN_QUOTATIONS'
  | 'ACTIVE_BACKORDERS'
  | 'DEFERRED_SALE_HOLDS'
  | 'SALE_STOCK_SHORTAGES'
  | 'TRANSFERS_IN_PROGRESS'
  | 'PENDING_PURCHASE_ORDERS'
  | 'ACTIVE_PRESENTATIONS';

export interface BulkBlocker {
  kind: BulkBlockerKind;
  count: number;
}

export type RescaledValueKind =
  | 'PRODUCT_UNTRACKED'
  | 'LOT'
  | 'VARIANT'
  | 'PRODUCT_MIN_QUANTITY'
  | 'VARIANT_MIN_QUANTITY'
  | 'PRODUCT_ONLINE_CUSTOM_QUANTITY'
  | 'VARIANT_ONLINE_CUSTOM_QUANTITY'
  | 'TIER_MIN_QUANTITY'
  | 'VARIANT_TIER_MIN_QUANTITY';

interface RescaledValue {
  kind: RescaledValueKind;
  id: string;
  quantity: number;
}

@Injectable()
export class ProductBulkService {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly journal: ProductStockJournal,
    private readonly products: ProductsService,
  ) {}

  async convert(productId: string, dto: ConvertBulkDto) {
    await this.tenantPrisma.runInTransaction(async () => {
      const db = this.tenantPrisma.getClient();
      const tenantId = this.tenantPrisma.getTenantId();
      await lockCatalogLifecycle(db, 'shared');
      await this.journal.lockStock(productId);

      const product = await db.product.findFirst({
        where: { id: productId, tenantId },
        select: {
          id: true,
          type: true,
          unit: true,
          useStock: true,
          hasVariants: true,
          quantity: true,
          minQuantity: true,
          stockVersion: true,
          quantityScale: true,
          onlineStockPresentationCustomQty: true,
        },
      });
      if (!product) throw productNotFound();
      if (
        dto.expectedVersion !== undefined &&
        dto.expectedVersion !== product.stockVersion
      ) {
        throw conflict(
          'BULK_VERSION_CONFLICT',
          'The product changed since it was read; reload it and try again',
          { currentVersion: product.stockVersion },
        );
      }

      const toScale = dto.soldInBulk ? BULK_SCALE : 1;
      if (product.quantityScale === toScale) return;
      if (dto.soldInBulk) {
        if (product.type === 'SERVICE') {
          throw unprocessable(
            'BULK_NOT_ALLOWED_FOR_SERVICE',
            'Services cannot be sold in bulk',
          );
        }
        if (!isBulkUnit(product.unit)) {
          throw unprocessable(
            'BULK_UNIT_NOT_ALLOWED',
            'Only products measured in KILOGRAMO or LITRO can be sold in bulk',
            { unit: product.unit },
          );
        }
      }

      const blockers = await this.blockers(productId, !dto.soldInBulk);
      if (blockers.length > 0) {
        throw conflict(
          'BULK_CONVERSION_BLOCKED',
          'Finish or cancel the documents that still hold this product before converting it',
          { blockers },
        );
      }

      const values = await this.rescaledValues(product);
      if (dto.soldInBulk) {
        const overflow = values.filter(
          (v) => Math.abs(v.quantity) * BULK_SCALE > MAX_INT_QUANTITY,
        );
        if (overflow.length > 0) {
          throw unprocessable(
            'BULK_CONVERSION_OUT_OF_RANGE',
            'A quantity is too large to be stored in grams / millilitres',
            { details: overflow },
          );
        }
      } else {
        const notWhole = values.filter((v) => v.quantity % BULK_SCALE !== 0);
        if (notWhole.length > 0) {
          throw conflict(
            'BULK_CONVERSION_NOT_WHOLE',
            'Every quantity must be a whole number of kg / l to stop selling in bulk',
            {
              details: notWhole.map((v) => ({
                ...v,
                quantityDisplay: quantityDisplay(v.quantity, BULK_SCALE),
              })),
            },
          );
        }
      }

      await this.journal.rescale(productId, toScale);
      await this.rescaleColumns(product, values, toScale);
    });
    return this.products.findOne(productId);
  }

  /** Work in flight that holds quantities of the product in its current unit. */
  private async blockers(
    productId: string,
    backToUnits: boolean,
  ): Promise<BulkBlocker[]> {
    const db = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const [
      draftSales,
      quotations,
      backorders,
      holds,
      shortages,
      transfers,
      purchaseOrders,
      presentations,
    ] = await Promise.all([
      db.saleItem.findMany({
        where: { tenantId, productId, sale: { status: 'DRAFT' } },
        select: { saleId: true },
        distinct: ['saleId'],
      }),
      db.quotationItem.findMany({
        where: {
          tenantId,
          productId,
          quotation: { status: { in: ['DRAFT', 'SENT'] } },
        },
        select: { quotationId: true },
        distinct: ['quotationId'],
      }),
      db.backorder.count({
        where: { tenantId, productId, status: { in: ['WAITING', 'RESERVED'] } },
      }),
      db.stockMovement.groupBy({
        by: ['groupId'],
        where: {
          tenantId,
          productId,
          groupType: 'SALE',
          type: { in: ['SALE_RESERVE', 'SALE_RELEASE'] },
        },
        _sum: { delta: true },
      }),
      db.saleStockShortage.count({ where: { tenantId, productId } }),
      this.transfersInProgress(tenantId, productId),
      this.pendingPurchaseOrders(tenantId, productId),
      backToUnits
        ? db.bulkPresentation.count({
            where: { tenantId, productId, archivedAt: null },
          })
        : Promise.resolve(0),
    ]);
    const counts: Array<[BulkBlockerKind, number]> = [
      ['DRAFT_SALES', draftSales.length],
      ['OPEN_QUOTATIONS', quotations.length],
      ['ACTIVE_BACKORDERS', backorders],
      [
        'DEFERRED_SALE_HOLDS',
        holds.filter((row) => (row._sum.delta ?? 0) !== 0).length,
      ],
      ['SALE_STOCK_SHORTAGES', shortages],
      ['TRANSFERS_IN_PROGRESS', transfers],
      ['PENDING_PURCHASE_ORDERS', purchaseOrders],
      ['ACTIVE_PRESENTATIONS', presentations],
    ];
    return counts
      .filter(([, count]) => count > 0)
      .map(([kind, count]) => ({ kind, count }));
  }

  /**
   * Transfers whose quantities are still in flight for this product: as the
   * source, DRAFT / SENT ones and received ones with an unresolved shortage;
   * as the destination, SENT ones whose line is linked to this product.
   * Transfer rows are shared by two tenants, hence raw SQL with explicit
   * tenant predicates (src/transfers/transfer-scope.ts rule).
   */
  private async transfersInProgress(
    tenantId: string,
    productId: string,
  ): Promise<number> {
    const rows = await this.tenantPrisma.getClient().$queryRaw<
      Array<{ count: number }>
    >(Prisma.sql`
      SELECT count(DISTINCT t."id")::int AS "count"
        FROM "branch_transfers" t
        JOIN "branch_transfer_lines" l ON l."transferId" = t."id"
       WHERE (t."sourceTenantId" = ${tenantId}
              AND l."sourceProductId" = ${productId}
              AND (t."status" IN ('DRAFT', 'SENT')
                   OR (t."status" = 'RECEIVED_WITH_DIFFERENCES'
                       AND l."shortageResolution" IS NULL
                       AND COALESCE(l."receivedQuantity", 0) < l."quantity")))
          OR (t."destTenantId" = ${tenantId}
              AND t."status" = 'SENT'
              AND EXISTS (
                SELECT 1 FROM "branch_transfer_product_links" k
                 WHERE k."tenantId" = ${tenantId}
                   AND k."sourceTenantId" = t."sourceTenantId"
                   AND k."sourceProductId" = l."sourceProductId"
                   AND k."destProductId" = ${productId}))`);
    return rows[0]?.count ?? 0;
  }

  /** Confirmed / partially received purchase orders with a pending line of the product. */
  private async pendingPurchaseOrders(
    tenantId: string,
    productId: string,
  ): Promise<number> {
    const rows = await this.tenantPrisma.getClient().$queryRaw<
      Array<{ count: number }>
    >(Prisma.sql`
      SELECT count(DISTINCT o."id")::int AS "count"
        FROM "procurement_purchase_orders" o
        JOIN "procurement_purchase_order_lines" l
          ON l."tenantId" = o."tenantId" AND l."orderId" = o."id"
       WHERE o."tenantId" = ${tenantId}
         AND o."status" IN ('CONFIRMED', 'PARTIALLY_RECEIVED')
         AND l."productId" = ${productId}
         AND l."orderedQuantity" IS NOT NULL
         AND l."orderedQuantity"::numeric - l."receivedQuantity"::numeric
             - l."closedQuantity"::numeric > 0`);
    return rows[0]?.count ?? 0;
  }

  /** Every value the conversion rescales, read under the journal locks. */
  private async rescaledValues(product: {
    id: string;
    hasVariants: boolean;
    quantity: number;
    minQuantity: number;
    onlineStockPresentationCustomQty: number | null;
  }): Promise<RescaledValue[]> {
    const db = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const productId = product.id;
    const [lots, variants, tiers, variantTiers] = await Promise.all([
      db.lot.findMany({
        where: { tenantId, productId },
        select: { id: true, quantity: true },
        orderBy: { id: 'asc' },
      }),
      db.variant.findMany({
        where: { tenantId, productId },
        select: {
          id: true,
          quantity: true,
          minQuantity: true,
          onlineStockPresentationCustomQty: true,
        },
        orderBy: { id: 'asc' },
      }),
      db.tierPrice.findMany({
        where: { tenantId, priceList: { productId } },
        select: { id: true, minQuantity: true },
      }),
      db.variantTierPrice.findMany({
        where: { tenantId, variantPrice: { variant: { productId } } },
        select: { id: true, minQuantity: true },
      }),
    ]);
    const values: RescaledValue[] = [];
    if (!product.hasVariants) {
      const untracked =
        product.quantity - lots.reduce((sum, lot) => sum + lot.quantity, 0);
      values.push({
        kind: 'PRODUCT_UNTRACKED',
        id: productId,
        quantity: untracked,
      });
      for (const lot of lots) {
        values.push({ kind: 'LOT', id: lot.id, quantity: lot.quantity });
      }
    }
    values.push({
      kind: 'PRODUCT_MIN_QUANTITY',
      id: productId,
      quantity: product.minQuantity,
    });
    if (product.onlineStockPresentationCustomQty !== null) {
      values.push({
        kind: 'PRODUCT_ONLINE_CUSTOM_QUANTITY',
        id: productId,
        quantity: product.onlineStockPresentationCustomQty,
      });
    }
    for (const variant of variants) {
      values.push({
        kind: 'VARIANT',
        id: variant.id,
        quantity: variant.quantity,
      });
      values.push({
        kind: 'VARIANT_MIN_QUANTITY',
        id: variant.id,
        quantity: variant.minQuantity,
      });
      if (variant.onlineStockPresentationCustomQty !== null) {
        values.push({
          kind: 'VARIANT_ONLINE_CUSTOM_QUANTITY',
          id: variant.id,
          quantity: variant.onlineStockPresentationCustomQty,
        });
      }
    }
    for (const tier of tiers) {
      values.push({
        kind: 'TIER_MIN_QUANTITY',
        id: tier.id,
        quantity: tier.minQuantity,
      });
    }
    for (const tier of variantTiers) {
      values.push({
        kind: 'VARIANT_TIER_MIN_QUANTITY',
        id: tier.id,
        quantity: tier.minQuantity,
      });
    }
    return values;
  }

  /**
   * The non-bucket columns. Tier thresholds are unique per price list, so
   * they are rewritten one row at a time in an order that never collides
   * (descending when multiplying, ascending when dividing).
   */
  private async rescaleColumns(
    product: { id: string },
    values: RescaledValue[],
    toScale: number,
  ): Promise<void> {
    const db = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const up = toScale > 1;
    const scale = (quantity: number) =>
      up ? quantity * BULK_SCALE : quantity / BULK_SCALE;
    const of = (kind: RescaledValueKind) =>
      values.filter((value) => value.kind === kind);
    const one = (kind: RescaledValueKind, id: string) =>
      values.find((value) => value.kind === kind && value.id === id);

    const customQty = one('PRODUCT_ONLINE_CUSTOM_QUANTITY', product.id);
    await db.product.update({
      where: { id: product.id, tenantId },
      data: {
        soldInBulk: up,
        quantityScale: toScale,
        minQuantity: scale(
          one('PRODUCT_MIN_QUANTITY', product.id)?.quantity ?? 0,
        ),
        ...(customQty
          ? { onlineStockPresentationCustomQty: scale(customQty.quantity) }
          : {}),
      },
    });
    for (const variant of of('VARIANT_MIN_QUANTITY')) {
      const custom = one('VARIANT_ONLINE_CUSTOM_QUANTITY', variant.id);
      await db.variant.update({
        where: { id: variant.id, tenantId },
        data: {
          minQuantity: scale(variant.quantity),
          ...(custom
            ? { onlineStockPresentationCustomQty: scale(custom.quantity) }
            : {}),
        },
      });
    }
    const ordered = (kind: RescaledValueKind) =>
      of(kind).sort((a, b) =>
        up ? b.quantity - a.quantity : a.quantity - b.quantity,
      );
    for (const tier of ordered('TIER_MIN_QUANTITY')) {
      await db.tierPrice.update({
        where: { id: tier.id, tenantId },
        data: { minQuantity: scale(tier.quantity) },
      });
    }
    for (const tier of ordered('VARIANT_TIER_MIN_QUANTITY')) {
      await db.variantTierPrice.update({
        where: { id: tier.id, tenantId },
        data: { minQuantity: scale(tier.quantity) },
      });
    }
  }
}
