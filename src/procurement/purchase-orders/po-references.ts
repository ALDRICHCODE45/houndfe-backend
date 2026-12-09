import { Prisma, type Product, type Variant } from '@prisma/client';
import {
  BULK_SCALE,
  displayUnitFor,
  type BulkDisplayUnit,
} from '../../products/domain/bulk-quantity';
import type {
  OrderInput,
  PurchaseOrder,
  SupplierDisplaySnapshot,
} from './po-contract';
import type { PurchaseOrderReferenceFacts } from './po-validation';

export interface PurchaseOrderReferences {
  facts: PurchaseOrderReferenceFacts;
  /** po-receiving: productId → live lot / bulk facts for its lines. */
  lineProducts: ReadonlyMap<string, LiveLineProduct>;
  /** Live supplier.version read under the same lock; null when absent. */
  supplierVersion: number | null;
  supplierDisplaySnapshot: SupplierDisplaySnapshot | null;
  lineDisplaySnapshots: PurchaseOrder['lineDisplaySnapshots'];
  tenantName: string;
}

export type ReferenceProduct = Pick<
  Product,
  | 'id'
  | 'name'
  | 'type'
  | 'unit'
  | 'hasVariants'
  | 'useStock'
  | 'useLotsAndExpirations'
  | 'soldInBulk'
>;
type LineFactsProduct = Pick<
  Product,
  | 'id'
  | 'type'
  | 'unit'
  | 'hasVariants'
  | 'useStock'
  | 'useLotsAndExpirations'
  | 'soldInBulk'
>;

/** Live product facts every PO line view carries (doc 69 §2, doc 73 §10.1). */
export interface LiveLineProduct {
  /**
   * po-receiving (doc 69 §8): a receipt line of this product needs lots
   * exactly when the receiving rule does (stocked PRODUCT with lots, no
   * variants).
   */
  useLotsAndExpirations: boolean;
  /**
   * bulk-procurement-read-gaps: the product's bulk flags. The scale follows
   * from `soldInBulk` (products CHECK: soldInBulk <=> quantityScale = 1000),
   * so no stock column is read here.
   */
  soldInBulk: boolean;
  quantityScale: number;
  displayUnit: BulkDisplayUnit | null;
}

export function liveLineProductsOf(
  products: Iterable<LineFactsProduct>,
): Map<string, LiveLineProduct> {
  return new Map(
    [...products].map((product) => [
      product.id,
      {
        useLotsAndExpirations:
          product.type === 'PRODUCT' &&
          product.useStock &&
          product.useLotsAndExpirations &&
          !product.hasVariants,
        soldInBulk: product.soldInBulk,
        quantityScale: product.soldInBulk ? BULK_SCALE : 1,
        displayUnit: displayUnitFor(product.unit, product.soldInBulk),
      },
    ]),
  );
}

/** Lock-free read for responses that hold no product rows (cancel, receipts). */
export async function readLiveLineProducts(
  tx: Prisma.TransactionClient,
  tenantId: string,
  productIds: Iterable<string | null>,
): Promise<Map<string, LiveLineProduct>> {
  const ids = [
    ...new Set([...productIds].filter((id): id is string => id !== null)),
  ].sort();
  if (!ids.length) return new Map();
  const rows = await tx.$queryRaw<LineFactsProduct[]>(Prisma.sql`
    SELECT p."id", p."type", p."unit", p."hasVariants", p."useStock",
      p."useLotsAndExpirations", p."soldInBulk"
    FROM "products" p WHERE p."tenantId" = ${tenantId}
      AND p."id" IN (${Prisma.join(ids)})`);
  return liveLineProductsOf(rows);
}
export type ReferenceVariant = Pick<Variant, 'id' | 'name' | 'productId'>;

/** Pure: shared by the locking command reader and the lock-free query reader. */
export function deriveReferenceFacts(
  order: OrderInput,
  supplier: SupplierDisplaySnapshot['status'] | undefined,
  productById: ReadonlyMap<string, ReferenceProduct>,
  variantById: ReadonlyMap<string, ReferenceVariant>,
): PurchaseOrderReferenceFacts {
  return {
    supplier: supplier ?? 'missing',
    lines: Object.fromEntries(
      order.lines.map((line) => {
        const product = productById.get(line.productId ?? '');
        const variant = variantById.get(line.variantId ?? '');
        return [
          line.lineId,
          {
            product: product
              ? {
                  type: product.type,
                  unit: product.unit,
                  hasVariants: product.hasVariants,
                }
              : 'missing',
            variant: variant
              ? { belongsToProduct: variant.productId === line.productId }
              : 'missing',
          },
        ];
      }),
    ),
  };
}

/**
 * Caller owns lifecycle(shared) -> Tenant SHARE -> authority -> receipt -> order.
 * Then supplier UPDATE -> Product UPDATE (id) -> Variant SHARE (productId,id).
 * Never lock referencing orders from a supplier writer. Missing rows fail closed.
 */
export async function readPurchaseOrderReferences(
  tx: Prisma.TransactionClient,
  tenantId: string,
  tenantName: string,
  order: OrderInput,
): Promise<PurchaseOrderReferences> {
  const suppliers =
    order.supplierId === null
      ? []
      : await tx.$queryRaw<
          Array<SupplierDisplaySnapshot & { version: number }>
        >(Prisma.sql`
    SELECT s."id", s."displayName", s."status", s."version" FROM "procurement_suppliers" s
    WHERE s."tenantId" = ${tenantId} AND s."id" = ${order.supplierId}
    FOR UPDATE OF s
  `);
  const productIds = [
    ...new Set(
      order.lines.flatMap((line) =>
        line.productId === null ? [] : [line.productId],
      ),
    ),
  ].sort();
  const products =
    productIds.length === 0
      ? []
      : await tx.$queryRaw<ReferenceProduct[]>(Prisma.sql`
    SELECT p."id", p."name", p."type", p."unit", p."hasVariants",
      p."useStock", p."useLotsAndExpirations", p."soldInBulk"
    FROM "products" p WHERE p."tenantId" = ${tenantId}
      AND p."id" IN (${Prisma.join(productIds)})
    ORDER BY p."id" ASC FOR UPDATE OF p
  `);
  const variantIds = [
    ...new Set(
      order.lines.flatMap((line) =>
        line.variantId === null ? [] : [line.variantId],
      ),
    ),
  ].sort();
  // Tenant-only lookup deliberately observes a same-tenant wrong parent as
  // incompatible, not missing. No foreign-tenant name or parent escapes.
  const variants =
    variantIds.length === 0
      ? []
      : await tx.$queryRaw<
          Pick<Variant, 'id' | 'name' | 'productId'>[]
        >(Prisma.sql`
    SELECT v."id", v."name", v."productId" FROM "variants" v
    WHERE v."tenantId" = ${tenantId} AND v."id" IN (${Prisma.join(variantIds)})
    ORDER BY v."productId" ASC, v."id" ASC FOR SHARE OF v
  `);
  const productById = new Map(products.map((product) => [product.id, product]));
  const variantById = new Map(variants.map((variant) => [variant.id, variant]));
  const facts = deriveReferenceFacts(
    order,
    suppliers[0]?.status,
    productById,
    variantById,
  );
  return {
    facts,
    lineProducts: liveLineProductsOf(products),
    supplierVersion: suppliers[0]?.version ?? null,
    tenantName,
    supplierDisplaySnapshot: suppliers[0]
      ? {
          id: suppliers[0].id,
          displayName: suppliers[0].displayName,
          status: suppliers[0].status,
        }
      : null,
    lineDisplaySnapshots: order.lines.map((line) => {
      const product = productById.get(line.productId ?? '');
      const variant = variantById.get(line.variantId ?? '');
      return {
        lineId: line.lineId,
        productName: product?.type === 'PRODUCT' ? product.name : null,
        unit: product?.type === 'PRODUCT' ? product.unit : null,
        variantName:
          product?.type === 'PRODUCT' &&
          product.hasVariants &&
          variant?.productId === product.id
            ? variant.name
            : null,
      };
    }),
  };
}
