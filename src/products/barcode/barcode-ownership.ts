/**
 * barcode-assignment — the ONE barcode ownership check of every writer that
 * sets a product or variant barcode:
 *
 *   - PATCH /products/:id/barcode, PATCH /products/:id/variants/:variantId/
 *     barcode (ProductBarcodeRepository → ProductBarcodeService, 409
 *     BARCODE_IN_USE);
 *   - the product form: POST /products, PATCH /products/:id, POST
 *     /products/:id/variants, PATCH /products/:id/variants/:variantId
 *     (PrismaProductRepository.isBarcodeTaken → ProductsService, its
 *     historical 409 `Barcode "…" already exists` / 400 for inline variants).
 *
 * `claimBarcode` takes the code's transaction-scoped advisory lock (twins
 * share the key, see barcodeLockKey) and then looks for another holder of
 * the code or of its UPC-A ↔ EAN-13 twin in BOTH tables. It must run inside
 * the write's transaction, after the locks the writer already takes (catalog
 * lifecycle → product FOR UPDATE → this advisory lock), so two writers of the
 * same code — product vs variant included, which no single unique index can
 * cover — serialize and the second one sees the first one's row.
 *
 * Create is the one exception to that order, and it is deadlock-free:
 * POST /products takes NO catalog lifecycle lock and has no existing product
 * row to lock, so it claims its codes FIRST thing in its transaction (all of
 * them, in lock-key order, before any insert). After the advisory locks it
 * only takes (a) row locks on its own new rows (the stock journal's FOR
 * UPDATE on the new product / lots / variants), invisible to every other
 * transaction until commit, and (b) the implicit FK key-share locks of its
 * inserts (tenant, category, brand, global price lists: ROW SHARE /
 * FOR KEY SHARE), which do not conflict with what the other barcode writers
 * hold while they wait for an advisory lock (lifecycle SHARE MODE on
 * global_price_lists, tenant FOR SHARE, their own product FOR UPDATE). So no
 * barcode writer can hold anything create waits for. Claiming first also
 * keeps two creates of the same code from waiting on each other's uncommitted
 * unique-index entries. Pinned by barcode-claim-callers.spec.ts. Every
 * caller (both product-form and endpoint paths) runs claimBarcode inside its
 * transaction (same spec); the guard below throws otherwise.
 *
 * Twins and the lock key are computed from the trimmed code (barcodeTwins,
 * barcodeLockKey), so a padded value locks and matches like its stored form.
 *
 * bulk-selling / T1 (S5) — bulk presentations (`bulk_presentations`) hold
 * codes too: the lookup covers the THREE tables, so a product, a variant and
 * a presentation can never share a code or its twin. A presentation owner
 * carries `presentationId` (the field is absent for product / variant owners).
 *
 * Every statement carries an explicit `tenantId`.
 */
import { Prisma } from '@prisma/client';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { barcodeLockKey, barcodeTwins } from './barcode-format';

export interface BarcodeOwner {
  productId: string;
  variantId: string | null;
  name: string;
  variantName: string | null;
  /** bulk-selling / T1 — set only when a bulk presentation holds the code. */
  presentationId?: string;
}

/** The product / variant / presentation being written (never its own conflict). */
export type BarcodeExclude = {
  productId?: string;
  variantId?: string;
  presentationId?: string;
};

/**
 * Who holds `code` or a twin of it in this tenant (product first, oldest
 * first), excluding the row being written. Archived products still hold
 * their code. No lock: the P2002 fallback reads it after the rollback.
 */
export async function findBarcodeOwner(
  tenantPrisma: TenantPrismaService,
  code: string,
  exclude: BarcodeExclude,
): Promise<BarcodeOwner | null> {
  const db = tenantPrisma.getClient();
  const tenantId = tenantPrisma.getTenantId();
  const codes = barcodeTwins(code);
  if (codes.length === 0) return null;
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
  if (variant) {
    return {
      productId: variant.product.id,
      variantId: variant.id,
      name: variant.product.name,
      variantName: variant.name,
    };
  }
  const presentation = await db.bulkPresentation.findFirst({
    where: {
      tenantId,
      barcode: { in: codes },
      ...(exclude.presentationId
        ? { id: { not: exclude.presentationId } }
        : {}),
    },
    select: {
      id: true,
      variantId: true,
      name: true,
      product: { select: { id: true, name: true } },
      variant: { select: { name: true } },
    },
    orderBy: { createdAt: 'asc' },
  });
  return presentation
    ? {
        productId: presentation.product.id,
        variantId: presentation.variantId,
        name: presentation.product.name,
        variantName: presentation.variant?.name ?? null,
        presentationId: presentation.id,
      }
    : null;
}

/**
 * Advisory lock on `code` (released at COMMIT / ROLLBACK), then the owner
 * lookup. Throws when called outside a transaction: the lock would be
 * released right away and protect nothing.
 */
export async function claimBarcode(
  tenantPrisma: TenantPrismaService,
  code: string,
  exclude: BarcodeExclude,
): Promise<BarcodeOwner | null> {
  if (!tenantPrisma.isInTransaction()) {
    throw new Error(
      'claimBarcode must run inside the write transaction (the advisory lock is transaction-scoped)',
    );
  }
  const key = barcodeLockKey(tenantPrisma.getTenantId(), code);
  // pg_advisory_xact_lock returns void; cast only its result to a scalar.
  await tenantPrisma
    .getClient()
    .$queryRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
    );
  return findBarcodeOwner(tenantPrisma, code, exclude);
}
