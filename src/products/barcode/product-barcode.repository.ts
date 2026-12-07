/**
 * barcode-assignment / T1 (S2–S4) — persistence of the barcode endpoints.
 *
 * Every statement carries an explicit `tenantId` (raw SQL bypasses the Prisma
 * tenant extension; the delegates get it from the extension as well), so a
 * product or variant of another tenant is simply not found (404 upstream).
 *
 * Lock order of a write (one transaction, see ProductBarcodeService):
 *   1. catalog lifecycle (shared) — like every product writer;
 *   2. the product row FOR UPDATE — serializes writers of the same product;
 *   3. `pg_advisory_xact_lock` on the code (twins share the key) — serializes
 *      two assignments of the same code, also product vs variant, which no
 *      single unique index can cover (two tables).
 * The per-table UNIQUE (tenantId, barcode) indexes stay the backstop against
 * writers that do not take (3) (the product edit path).
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { lockCatalogLifecycle } from '../../catalog-editorial/infrastructure/prisma-catalog-lifecycle-gate';
import { productSearchTerms } from '../domain/product-search-terms';
import { barcodeLockKey } from './barcode-format';

export interface LockedProduct {
  id: string;
  name: string;
  sku: string | null;
  type: 'PRODUCT' | 'SERVICE';
  hasVariants: boolean;
}

export interface BarcodeVariant {
  id: string;
  name: string;
  sku: string | null;
}

export interface BarcodeOwner {
  productId: string;
  variantId: string | null;
  name: string;
  variantName: string | null;
}

export interface BarcodeQueueQuery {
  search?: string;
  categoryId?: string;
  page: number;
  limit: number;
}

export interface BarcodeQueueRow {
  productId: string;
  variantId: string | null;
  name: string;
  variantName: string | null;
  sku: string | null;
  imageUrl: string | null;
  categoryId: string | null;
  categoryName: string | null;
}

/** `contains` pattern with LIKE wildcards escaped (default escape `\`). */
const likeContains = (term: string) =>
  `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

@Injectable()
export class ProductBarcodeRepository {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  runInTransaction<T>(work: () => Promise<T>): Promise<T> {
    return this.tenantPrisma.runInTransaction(work);
  }

  /** Steps 1 + 2 of the lock order; null when not in this tenant. */
  async lockProduct(productId: string): Promise<LockedProduct | null> {
    const tx = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    await lockCatalogLifecycle(tx, 'shared');
    const rows = await tx.$queryRaw<LockedProduct[]>(Prisma.sql`
      SELECT "id", "name", "sku", "type"::text AS "type", "hasVariants"
        FROM "products"
       WHERE "tenantId" = ${tenantId} AND "id" = ${productId}
       FOR UPDATE`);
    return rows[0] ?? null;
  }

  async findVariant(
    productId: string,
    variantId: string,
  ): Promise<BarcodeVariant | null> {
    const tenantId = this.tenantPrisma.getTenantId();
    return this.tenantPrisma.getClient().variant.findFirst({
      where: { id: variantId, productId, tenantId },
      select: { id: true, name: true, sku: true },
    });
  }

  /** Step 3 of the lock order (released at COMMIT / ROLLBACK). */
  async lockCode(code: string): Promise<void> {
    const key = barcodeLockKey(this.tenantPrisma.getTenantId(), code);
    // pg_advisory_xact_lock returns void; cast only its result to a scalar.
    await this.tenantPrisma
      .getClient()
      .$queryRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
      );
  }

  /**
   * Who holds any of `codes` in this tenant (product first), excluding the
   * product / variant being written. Archived products still hold their code.
   */
  async findOwner(
    codes: string[],
    exclude: { productId?: string; variantId?: string },
  ): Promise<BarcodeOwner | null> {
    const db = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const product = await db.product.findFirst({
      where: {
        tenantId,
        barcode: { in: codes },
        ...(exclude.productId ? { id: { not: exclude.productId } } : {}),
      },
      select: { id: true, name: true },
      orderBy: { createdAt: 'asc' },
    });
    if (product) {
      return {
        productId: product.id,
        variantId: null,
        name: product.name,
        variantName: null,
      };
    }
    const variant = await db.variant.findFirst({
      where: {
        tenantId,
        barcode: { in: codes },
        ...(exclude.variantId ? { id: { not: exclude.variantId } } : {}),
      },
      select: {
        id: true,
        name: true,
        product: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
    return variant
      ? {
          productId: variant.product.id,
          variantId: variant.id,
          name: variant.product.name,
          variantName: variant.name,
        }
      : null;
  }

  async setProductBarcode(
    productId: string,
    barcode: string | null,
  ): Promise<void> {
    const tenantId = this.tenantPrisma.getTenantId();
    await this.tenantPrisma.getClient().product.updateMany({
      where: { id: productId, tenantId },
      data: { barcode },
    });
  }

  async setVariantBarcode(
    variantId: string,
    barcode: string | null,
  ): Promise<void> {
    const tenantId = this.tenantPrisma.getTenantId();
    await this.tenantPrisma.getClient().variant.updateMany({
      where: { id: variantId, tenantId },
      data: { barcode },
    });
  }

  /**
   * S3 — sellable lines without a barcode: simple products (no variants) and
   * the variants of products with variants. Archived products and services
   * are excluded. Every search word must match the product name, the variant
   * name or the line SKU (case-insensitive `contains`). Thumbnail: the line's
   * own image (variant), else the product's main / first image.
   */
  async listQueue(
    query: BarcodeQueueQuery,
  ): Promise<{ items: BarcodeQueueRow[]; total: number }> {
    const db = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const terms = productSearchTerms(query.search).map(likeContains);
    const productImage = Prisma.sql`(SELECT i."url" FROM "product_images" i
        WHERE i."tenantId" = ${tenantId} AND i."productId" = p."id" AND i."variantId" IS NULL
        ORDER BY i."isMain" DESC, i."sortOrder" ASC, i."createdAt" ASC LIMIT 1)`;
    const variantImage = Prisma.sql`(SELECT i."url" FROM "product_images" i
        WHERE i."tenantId" = ${tenantId} AND i."variantId" = v."id"
        ORDER BY i."isMain" DESC, i."sortOrder" ASC, i."createdAt" ASC LIMIT 1)`;
    const productFilters = (variantName: Prisma.Sql, sku: Prisma.Sql) => {
      const parts: Prisma.Sql[] = [
        Prisma.sql`p."tenantId" = ${tenantId}`,
        Prisma.sql`p."archivedAt" IS NULL`,
        Prisma.sql`p."type" = 'PRODUCT'`,
      ];
      if (query.categoryId) {
        parts.push(Prisma.sql`p."categoryId" = ${query.categoryId}`);
      }
      for (const term of terms) {
        parts.push(
          Prisma.sql`(p."name" ILIKE ${term} OR ${variantName} ILIKE ${term} OR ${sku} ILIKE ${term})`,
        );
      }
      return Prisma.join(parts, ' AND ');
    };
    const lines = Prisma.sql`
      SELECT p."id" AS "productId", NULL::text AS "variantId", p."name",
             NULL::text AS "variantName", p."sku", p."categoryId",
             ${productImage} AS "imageUrl"
        FROM "products" p
       WHERE ${productFilters(Prisma.sql`NULL::text`, Prisma.sql`p."sku"`)}
         AND p."hasVariants" = false AND p."barcode" IS NULL
      UNION ALL
      SELECT p."id", v."id", p."name", v."name", v."sku", p."categoryId",
             COALESCE(${variantImage}, ${productImage})
        FROM "variants" v
        JOIN "products" p ON p."id" = v."productId" AND p."tenantId" = ${tenantId}
       WHERE v."tenantId" = ${tenantId}
         AND ${productFilters(Prisma.sql`v."name"`, Prisma.sql`v."sku"`)}
         AND p."hasVariants" = true AND v."barcode" IS NULL`;
    const offset = (query.page - 1) * query.limit;
    const [items, counted] = await Promise.all([
      db.$queryRaw<BarcodeQueueRow[]>(Prisma.sql`
        SELECT q."productId", q."variantId", q."name", q."variantName", q."sku",
               q."imageUrl", q."categoryId", c."name" AS "categoryName"
          FROM (${lines}) q
          LEFT JOIN "categories" c ON c."id" = q."categoryId"
         ORDER BY q."name" ASC, q."productId" ASC,
                  q."variantName" ASC NULLS FIRST, q."variantId" ASC
         LIMIT ${query.limit} OFFSET ${offset}`),
      db.$queryRaw<Array<{ total: number }>>(Prisma.sql`
        SELECT count(*)::int AS "total" FROM (${lines}) q`),
    ]);
    return { items, total: counted[0]?.total ?? 0 };
  }
}
