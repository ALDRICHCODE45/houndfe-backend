/**
 * linked-products / T5 (doc 75 §5.3, §8) — data access of apply that is not
 * a product edit:
 *
 *   - `lockTargetInTx`: inside the TARGET transaction, the same gates
 *     PATCH /products/:id takes first and in the same order (catalog
 *     lifecycle shared lock, the tenant row FOR SHARE, the product row FOR
 *     UPDATE), so the token check, the re-read and every write of that branch
 *     see one stable product and nothing deadlocks against the normal edit
 *     paths (their own locks are re-entrant in the same transaction);
 *   - the ProductLinkEvent rows (op APPLY): `recordEventInTx` for APPLIED,
 *     inside the target transaction (commits or rolls back with the writes);
 *     `recordEvent` for every other outcome (root client; the link tables
 *     are not tenant-scoped and every row names its tenants);
 *   - T6 `addVariant`: the source variant (read in the source branch with
 *     the root client), the variant-link key lock / reads / rows and the new
 *     variant's packaging (inside the target transaction).
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { lockCatalogLifecycle } from '../../catalog-editorial/infrastructure/prisma-catalog-lifecycle-gate';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { lockProductLinks } from '../product-link-groups.repository';

/**
 * T12 — `fields` = the applied (non-excluded) keys, `excludedKeys` = the
 * target's excludeChanges, `warnings` of an APPLIED run, `code` of a SKIPPED
 * VALIDATION; source / target = the session product and the target's member
 * product (null when the branch has none in the group).
 */
export interface ApplyEvent {
  groupId: string | null;
  actorId: string;
  sourceTenantId: string;
  targetTenantId: string;
  sourceProductId: string;
  targetProductId: string | null;
  fields: string[];
  excludedKeys: string[];
  warnings: string[];
  status: 'APPLIED' | 'UNCHANGED' | 'SKIPPED' | 'FAILED';
  reason: string | null;
  code: string | null;
}

export const APPLY_OP = 'APPLY';

/** T6 — the source variant `addVariant` copies (read in the SOURCE branch). */
export interface SourceVariant {
  id: string;
  /** From the variant row (the link row's tenant). */
  tenantId: string;
  name: string;
  option: string | null;
  value: string | null;
  /** Its value per product axis (axis NAME, as the add route takes it). */
  options: Array<{ axis: string; value: string }>;
  sku: string | null;
  barcode: string | null;
  minQuantity: number;
  purchaseNetCostCents: number | null;
  catalogPublishMode: 'INHERIT' | 'ON' | 'OFF';
  onlineStockPresentation: string | null;
  onlineStockPresentationCustomQty: number | null;
  prices: Array<{
    globalPriceListId: string;
    priceCents: number;
    tiers: Array<{ minQuantity: number; priceCents: number }>;
  }>;
  packaging: {
    weightG: number;
    lengthCm: string;
    widthCm: string;
    heightCm: string;
  } | null;
}

@Injectable()
export class LinkedApplyStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  private txClient() {
    if (!this.tenantPrisma.isInTransaction()) {
      throw new Error('linked apply must run inside the target transaction');
    }
    return this.tenantPrisma.getClient();
  }

  /**
   * T11 — inside the TARGET transaction and BEFORE `lockTargetInTx`, the
   * locks every membership change takes (T10 order: the product's advisory
   * lock — the key of link / unlink / copies — then the group row), then
   * whether `productId` is still the member of `tenantId` in the group.
   * Unlink and link of this product wait on the advisory lock; a merge that
   * moves its member row, or a dissolve, waits on the group row (`FOR
   * SHARE`: applies of other members of the group do not wait for each
   * other; link / unlink / merge take it `FOR UPDATE`). Both are held until
   * the transaction ends, so the answer stays true for every write of the
   * branch (variant link rows of addVariant included). False: the branch is
   * NOT_LINKED and nothing is written.
   */
  async lockMembershipInTx(
    groupId: string,
    tenantId: string,
    productId: string,
  ): Promise<boolean> {
    const tx = this.txClient();
    await lockProductLinks(tx as unknown as Prisma.TransactionClient, [
      { tenantId, productId },
    ]);
    const group = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "product_link_groups" WHERE "id" = ${groupId} FOR SHARE
    `);
    if (group.length !== 1) return false;
    const member = await tx.$queryRaw<{ productId: string }[]>(Prisma.sql`
      SELECT "productId" FROM "product_link_members"
        WHERE "groupId" = ${groupId} AND "tenantId" = ${tenantId}
    `);
    return member.length === 1 && member[0].productId === productId;
  }

  async lockTargetInTx(tenantId: string, productId: string): Promise<void> {
    const tx = this.txClient();
    await lockCatalogLifecycle(tx, 'shared');
    const tenants = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "tenants" WHERE "id" = ${tenantId} FOR SHARE
    `);
    if (tenants.length !== 1)
      throw new EntityNotFoundError('Product', productId);
    const products = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "products" WHERE "tenantId" = ${tenantId}
        AND "id" = ${productId} FOR UPDATE
    `);
    if (products.length !== 1)
      throw new EntityNotFoundError('Product', productId);
  }

  async recordEventInTx(event: ApplyEvent): Promise<void> {
    await this.txClient().productLinkEvent.create({
      data: { ...event, op: APPLY_OP },
    });
  }

  async recordEvent(event: ApplyEvent): Promise<void> {
    await this.prisma.productLinkEvent.create({
      data: { ...event, op: APPLY_OP },
    });
  }

  // ==================== T6 — addVariant ====================

  /**
   * The source variant as stored in the SOURCE branch (root client, every
   * query names `tenantId`), or null when it is not a variant of that
   * product there any more.
   */
  async loadSourceVariant(
    tenantId: string,
    productId: string,
    variantId: string,
  ): Promise<SourceVariant | null> {
    const v = await this.prisma.variant.findFirst({
      where: { id: variantId, productId, tenantId },
      select: {
        id: true,
        tenantId: true,
        name: true,
        option: true,
        value: true,
        sku: true,
        barcode: true,
        minQuantity: true,
        purchaseNetCostCents: true,
        catalogPublishMode: true,
        onlineStockPresentation: true,
        onlineStockPresentationCustomQty: true,
        optionValues: {
          where: { tenantId },
          orderBy: { axis: { position: 'asc' } },
          select: { value: true, axis: { select: { name: true } } },
        },
        variantPrices: {
          where: { tenantId },
          select: {
            priceCents: true,
            priceList: { select: { globalPriceListId: true } },
            tierPrices: {
              where: { tenantId },
              orderBy: { minQuantity: 'asc' },
              select: { minQuantity: true, priceCents: true },
            },
          },
        },
        packaging: {
          select: {
            weightG: true,
            lengthCm: true,
            widthCm: true,
            heightCm: true,
          },
        },
      },
    });
    if (!v) return null;
    return {
      id: v.id,
      tenantId: v.tenantId,
      name: v.name,
      option: v.option,
      value: v.value,
      options: v.optionValues.map((o) => ({
        axis: o.axis.name,
        value: o.value,
      })),
      sku: v.sku,
      barcode: v.barcode,
      minQuantity: v.minQuantity,
      purchaseNetCostCents: v.purchaseNetCostCents,
      catalogPublishMode: v.catalogPublishMode,
      onlineStockPresentation: v.onlineStockPresentation,
      onlineStockPresentationCustomQty: v.onlineStockPresentationCustomQty,
      prices: v.variantPrices.map((p) => ({
        globalPriceListId: p.priceList.globalPriceListId,
        priceCents: p.priceCents,
        tiers: p.tierPrices,
      })),
      packaging: v.packaging && {
        weightG: v.packaging.weightG,
        lengthCm: v.packaging.lengthCm.toString(),
        widthCm: v.packaging.widthCm.toString(),
        heightCm: v.packaging.heightCm.toString(),
      },
    };
  }

  /** Serializes two applies creating the key of one source variant. */
  async lockVariantLinkInTx(
    groupId: string,
    sourceVariantId: string,
  ): Promise<void> {
    const lockKey = `product-variant-link:${groupId}:${sourceVariantId}`;
    await this.txClient().$queryRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))::text`,
    );
  }

  /** The variantLinkKey of a variant in the group, or null. */
  async variantLinkKeyInTx(
    groupId: string,
    tenantId: string,
    variantId: string,
  ): Promise<string | null> {
    const row = await this.txClient().productVariantLink.findFirst({
      where: { groupId, tenantId, variantId },
      select: { variantLinkKey: true },
    });
    return row?.variantLinkKey ?? null;
  }

  /** The variant of `tenantId` linked as `key` in the group, or null. */
  async linkedVariantInTx(
    groupId: string,
    tenantId: string,
    key: string,
  ): Promise<string | null> {
    const row = await this.txClient().productVariantLink.findFirst({
      where: { groupId, tenantId, variantLinkKey: key },
      select: { variantId: true },
    });
    return row?.variantId ?? null;
  }

  /** The product's own PriceList row id by globalPriceListId, in the target. */
  async priceListRowsInTx(
    tenantId: string,
    productId: string,
  ): Promise<Record<string, string>> {
    const rows = await this.txClient().priceList.findMany({
      where: { tenantId, productId },
      select: { id: true, globalPriceListId: true },
    });
    return Object.fromEntries(rows.map((r) => [r.globalPriceListId, r.id]));
  }

  /**
   * The new variant's packaging, as PUT …/variants/:id/packaging writes it
   * (same permission, `update:Product`; no such field on the add route).
   */
  async createVariantPackagingInTx(
    tenantId: string,
    variantId: string,
    packaging: NonNullable<SourceVariant['packaging']>,
  ): Promise<void> {
    await this.txClient().variantPackaging.create({
      data: { variantId, tenantId, ...packaging },
    });
  }

  /** Variant link rows; each `tenantId` comes from its variant's row. */
  async linkVariantsInTx(
    groupId: string,
    variantLinkKey: string,
    rows: ReadonlyArray<{ tenantId: string; variantId: string }>,
  ): Promise<void> {
    await this.txClient().productVariantLink.createMany({
      data: rows.map((r) => ({ groupId, variantLinkKey, ...r })),
    });
  }
}
