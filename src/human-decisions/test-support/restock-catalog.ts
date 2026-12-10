/**
 * Test support — RESTOCK intake against a seeded catalog.
 *
 * The RESTOCK intake validates its catalog references (the product must exist
 * in the active tenant and a sent variant must belong to it:
 * PRODUCT_NOT_FOUND / VARIANT_NOT_FOUND / VARIANT_NOT_OF_PRODUCT). Specs about
 * something else (wrapping, feed, backfill, races) submit RESTOCK details with
 * made-up product ids; this decorator seeds the referenced product (and
 * variant) in the active tenant right before delegating, so those specs keep
 * proving what they prove. Seeding is idempotent (`skipDuplicates`) and runs
 * on the raw client outside the intake transaction, so concurrent submits of
 * one product never collide.
 *
 * Never use it in a spec about the catalog validation itself.
 */
import type { PrismaClient } from '@prisma/client';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type {
  IRestockIntakeRepository,
  RestockIntakeInput,
  RestockIntakeOptions,
  RestockIntakeResult,
} from '../domain/restock-intake.repository';

type CatalogClient = Pick<PrismaClient, 'product' | 'variant'>;

/** Seed `productId` (and `variantId`, with `hasVariants`) in `tenantId`. */
export async function seedRestockCatalog(
  prisma: CatalogClient,
  tenantId: string,
  ref: { productId: string; productName?: string; variantId?: string | null },
): Promise<void> {
  const variantId = ref.variantId ?? null;
  await prisma.product.createMany({
    data: [
      {
        id: ref.productId,
        tenantId,
        name: ref.productName ?? 'Producto',
        hasVariants: variantId !== null,
      },
    ],
    skipDuplicates: true,
  });
  if (variantId !== null) {
    await prisma.variant.createMany({
      data: [
        { id: variantId, tenantId, productId: ref.productId, name: 'Variante' },
      ],
      skipDuplicates: true,
    });
  }
}

/** Decorates a RESTOCK intake repository so every submit finds its catalog rows. */
export function withSeededRestockCatalog(
  repository: IRestockIntakeRepository,
  prisma: CatalogClient,
  tenantPrisma: Pick<TenantPrismaService, 'getTenantId'>,
): IRestockIntakeRepository {
  return {
    async submit(
      input: RestockIntakeInput,
      options?: RestockIntakeOptions,
    ): Promise<RestockIntakeResult> {
      await seedRestockCatalog(prisma, tenantPrisma.getTenantId(), input);
      return repository.submit(input, options);
    },
  };
}
