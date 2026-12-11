/**
 * linked-products / T3 (S4, S5, doc 75 §1, §2, §8) — the data access of a
 * copy to other branches.
 *
 * `product_link_*` rows name several tenants and are NOT tenant-scoped (see
 * product-link-groups.repository.ts): every query here names its tenants
 * explicitly. Reads of the source / of a conflicting product use the root
 * client with `tenantId` filters. `finishCopyInTx` runs in a transaction of
 * the TARGET branch opened by ProductLinkCopies right after
 * ProductsService.create committed the copy: its variant prices, link rows
 * and audit row commit or roll back together (on failure the caller removes
 * the copy).
 */
import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { barcodeTwins } from '../../products/barcode/barcode-format';
import { pairVariants, type VariantPlan } from './linked-copy-payload';
import type {
  CopyResult,
  SourceGroup,
  SourceSnapshot,
} from './linked-copy.types';

/** The group already has a product in the target branch (race or retry). */
export class AlreadyLinkedError extends Error {
  constructor(readonly productId: string) {
    super('The link group already has a product in that branch');
    this.name = 'AlreadyLinkedError';
  }
}

export interface CopyEvent {
  groupId: string | null;
  actorId: string;
  sourceTenantId: string;
  targetTenantId: string;
  fields: string[];
  status: CopyResult['status'];
  reason: string | null;
}

export interface FinishCopyInput {
  actorId: string;
  source: SourceSnapshot;
  targetTenantId: string;
  targetProductId: string;
  variants: VariantPlan[];
  fields: string[];
}

const tiers = {
  orderBy: { minQuantity: 'asc' },
  select: { minQuantity: true, priceCents: true },
} as const;

@Injectable()
export class ProductLinkCopyStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  /** The product as stored in `tenantId`, or null (not there / foreign). */
  async loadSource(
    tenantId: string,
    productId: string,
  ): Promise<SourceSnapshot | null> {
    const p = await this.prisma.product.findFirst({
      where: { id: productId, tenantId },
      select: {
        id: true,
        tenantId: true,
        name: true,
        location: true,
        description: true,
        type: true,
        sku: true,
        barcode: true,
        unit: true,
        satKey: true,
        categoryId: true,
        brandId: true,
        sellInPos: true,
        includeInOnlineCatalog: true,
        hidePriceInOnlineCatalog: true,
        onlineStockPresentation: true,
        onlineStockPresentationCustomQty: true,
        requiresPrescription: true,
        chargeProductTaxes: true,
        ivaRate: true,
        iepsRate: true,
        purchaseCostMode: true,
        purchaseNetCostCents: true,
        purchaseGrossCostCents: true,
        useStock: true,
        useLotsAndExpirations: true,
        minQuantity: true,
        hasVariants: true,
        soldInBulk: true,
        axes: {
          where: { tenantId },
          orderBy: { position: 'asc' },
          select: { id: true, name: true },
        },
        variants: {
          where: { tenantId },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            tenantId: true,
            name: true,
            option: true,
            value: true,
            combinationKey: true,
            sku: true,
            barcode: true,
            minQuantity: true,
            purchaseNetCostCents: true,
            optionValues: {
              where: { tenantId },
              select: { axisId: true, value: true },
            },
            variantPrices: {
              where: { tenantId },
              select: {
                priceCents: true,
                priceList: { select: { globalPriceListId: true } },
                tierPrices: { where: { tenantId }, ...tiers },
              },
            },
          },
        },
        priceLists: {
          where: { tenantId },
          select: {
            globalPriceListId: true,
            priceCents: true,
            globalPriceList: { select: { isDefault: true } },
            tierPrices: { where: { tenantId }, ...tiers },
          },
        },
        catalogPriceLists: {
          where: { tenantId },
          orderBy: { createdAt: 'asc' },
          select: { globalPriceListId: true },
        },
        serviceDetail: { select: { capacity: true, notes: true } },
        _count: { select: { images: true } },
      },
    });
    if (!p) return null;
    return {
      ...p,
      type: p.type,
      unit: p.unit,
      ivaRate: p.ivaRate,
      iepsRate: p.iepsRate,
      purchaseCostMode: p.purchaseCostMode,
      onlineStockPresentation: p.onlineStockPresentation,
      variants: p.variants.map(({ variantPrices, ...v }) => ({
        ...v,
        prices: variantPrices.map((vp) => ({
          globalPriceListId: vp.priceList.globalPriceListId,
          priceCents: vp.priceCents,
          tiers: vp.tierPrices,
        })),
      })),
      priceLists: p.priceLists.map((l) => ({
        globalPriceListId: l.globalPriceListId,
        isDefault: l.globalPriceList.isDefault,
        priceCents: l.priceCents,
        tiers: l.tierPrices,
      })),
      catalogPriceListIds: p.catalogPriceLists.map((c) => c.globalPriceListId),
      serviceDetail: p.serviceDetail,
      imageCount: p._count.images,
    };
  }

  /** The product's link group and its members, or null when unlinked. */
  async findGroup(
    tenantId: string,
    productId: string,
  ): Promise<SourceGroup | null> {
    const member = await this.prisma.productLinkMember.findUnique({
      where: { tenantId_productId: { tenantId, productId } },
      select: {
        groupId: true,
        group: {
          select: { members: { select: { tenantId: true, productId: true } } },
        },
      },
    });
    return member
      ? { groupId: member.groupId, members: member.group.members }
      : null;
  }

  /** Audit row of a target that was not created (doc 75 §8). */
  async recordEvent(event: CopyEvent): Promise<void> {
    await this.prisma.productLinkEvent.create({
      data: { ...event, op: 'COPY' },
    });
  }

  /** Who holds `sku` in `tenantId` (product, variant, then presentation). */
  async findSkuOwner(tenantId: string, sku: string): Promise<string | null> {
    const upper = sku.trim().toUpperCase();
    const product = await this.prisma.product.findFirst({
      where: { tenantId, sku: upper },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (product) return product.id;
    const variant = await this.prisma.variant.findFirst({
      where: { tenantId, sku: upper },
      orderBy: { createdAt: 'asc' },
      select: { productId: true },
    });
    if (variant) return variant.productId;
    const presentation = await this.prisma.bulkPresentation.findFirst({
      where: { tenantId, sku: upper },
      orderBy: { createdAt: 'asc' },
      select: { productId: true },
    });
    return presentation?.productId ?? null;
  }

  /**
   * Who holds `barcode` or its UPC-A ↔ EAN-13 twin in `tenantId`, in the
   * order of barcode-ownership.ts findBarcodeOwner (product, variant,
   * presentation). No lock: only to name the conflict.
   */
  async findBarcodeOwner(
    tenantId: string,
    barcode: string,
  ): Promise<string | null> {
    const codes = barcodeTwins(barcode.trim());
    if (!codes.length) return null;
    const where = { tenantId, barcode: { in: codes } };
    const product = await this.prisma.product.findFirst({
      where,
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (product) return product.id;
    const variant = await this.prisma.variant.findFirst({
      where,
      orderBy: { createdAt: 'asc' },
      select: { productId: true },
    });
    if (variant) return variant.productId;
    const presentation = await this.prisma.bulkPresentation.findFirst({
      where,
      orderBy: { createdAt: 'asc' },
      select: { productId: true },
    });
    return presentation?.productId ?? null;
  }

  /**
   * In a transaction of the target, right after ProductsService.create
   * committed the copy:
   *
   *   1. the source's variant prices (and CUSTOM PUBLICO overrides) on the
   *      created variants (create writes them at 0);
   *   2. the link: the source's group, or a new one with the source as its
   *      first member (origin COPY); the target member; one variant link per
   *      paired variant (the source variant's key when it already has one in
   *      the group, else a new key for both); `tenantId` of each variant link
   *      comes from its variant row;
   *   3. the CREATED audit row.
   *
   * A per-source advisory lock serializes two copies of the same source (the
   * group is created once). A group that already has a member in the target
   * throws AlreadyLinkedError (the caller removes the copy); a concurrent
   * link from another member surfaces as P2002 on (groupId, tenantId).
   */
  async finishCopyInTx(input: FinishCopyInput): Promise<{ groupId: string }> {
    if (!this.tenantPrisma.isInTransaction()) {
      throw new Error('finishCopyInTx must run inside the target transaction');
    }
    const tx = this.tenantPrisma.getClient();
    const { actorId, source, targetTenantId, targetProductId } = input;

    const pairs = input.variants.length
      ? pairVariants(
          input.variants,
          await tx.variant.findMany({
            where: { tenantId: targetTenantId, productId: targetProductId },
            select: {
              id: true,
              tenantId: true,
              name: true,
              combinationKey: true,
              sku: true,
              barcode: true,
            },
          }),
        )
      : [];

    // create wrote every variant price at 0 without tiers: only the others
    // are written, one UPDATE per distinct price and one tier insert.
    const pricesToWrite = pairs.flatMap(({ plan, target }) =>
      plan.prices
        .filter((p) => p.priceCents !== 0 || p.tiers.length)
        .map((price) => ({ price, target })),
    );
    if (pricesToWrite.length) {
      const [lists, rows] = await Promise.all([
        tx.priceList.findMany({
          where: { tenantId: targetTenantId, productId: targetProductId },
          select: { id: true, globalPriceListId: true },
        }),
        tx.variantPrice.findMany({
          where: {
            tenantId: targetTenantId,
            variantId: {
              in: [...new Set(pricesToWrite.map((p) => p.target.id))],
            },
          },
          select: { id: true, variantId: true, priceListId: true },
        }),
      ]);
      const listByGlobal = new Map(
        lists.map((l) => [l.globalPriceListId, l.id]),
      );
      const rowOf = new Map(
        rows.map((r) => [`${r.variantId}|${r.priceListId}`, r.id]),
      );
      const idsByPrice = new Map<number, string[]>();
      const tierRows: Prisma.VariantTierPriceCreateManyInput[] = [];
      for (const { price, target } of pricesToWrite) {
        const listId = listByGlobal.get(price.globalPriceListId);
        const rowId = listId ? rowOf.get(`${target.id}|${listId}`) : undefined;
        if (!rowId) continue;
        if (price.priceCents !== 0) {
          idsByPrice.set(price.priceCents, [
            ...(idsByPrice.get(price.priceCents) ?? []),
            rowId,
          ]);
        }
        for (const tier of price.tiers) {
          tierRows.push({
            tenantId: target.tenantId,
            variantPriceId: rowId,
            minQuantity: tier.minQuantity,
            priceCents: tier.priceCents,
          });
        }
      }
      for (const [priceCents, ids] of idsByPrice) {
        await tx.variantPrice.updateMany({
          where: { tenantId: targetTenantId, id: { in: ids } },
          data: { priceCents },
        });
      }
      if (tierRows.length) {
        await tx.variantTierPrice.createMany({ data: tierRows });
      }
    }

    const lockKey = `product-link-source:${source.tenantId}:${source.id}`;
    await tx.$queryRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))::text`,
    );

    const sourceMember = await tx.productLinkMember.findUnique({
      where: {
        tenantId_productId: { tenantId: source.tenantId, productId: source.id },
      },
      select: { groupId: true },
    });
    let groupId = sourceMember?.groupId;
    if (groupId) {
      const taken = await tx.productLinkMember.findUnique({
        where: { groupId_tenantId: { groupId, tenantId: targetTenantId } },
        select: { productId: true },
      });
      if (taken) throw new AlreadyLinkedError(taken.productId);
    } else {
      groupId = (
        await tx.productLinkGroup.create({
          data: { createdById: actorId },
          select: { id: true },
        })
      ).id;
      await tx.productLinkMember.create({
        data: {
          groupId,
          tenantId: source.tenantId,
          productId: source.id,
          origin: 'COPY',
          linkedById: actorId,
        },
      });
    }
    await tx.productLinkMember.create({
      data: {
        groupId,
        tenantId: targetTenantId,
        productId: targetProductId,
        origin: 'COPY',
        linkedById: actorId,
      },
    });

    if (pairs.length) {
      const existing = await tx.productVariantLink.findMany({
        where: {
          groupId,
          tenantId: source.tenantId,
          variantId: { in: pairs.map((p) => p.plan.source.id) },
        },
        select: { variantId: true, variantLinkKey: true },
      });
      const keyOf = new Map(
        existing.map((l) => [l.variantId, l.variantLinkKey]),
      );
      const rows: Prisma.ProductVariantLinkCreateManyInput[] = [];
      for (const { plan, target } of pairs) {
        let key = keyOf.get(plan.source.id);
        if (!key) {
          key = randomUUID();
          rows.push({
            groupId,
            variantLinkKey: key,
            tenantId: plan.source.tenantId,
            variantId: plan.source.id,
          });
        }
        rows.push({
          groupId,
          variantLinkKey: key,
          tenantId: target.tenantId,
          variantId: target.id,
        });
      }
      await tx.productVariantLink.createMany({ data: rows });
    }

    await tx.productLinkEvent.create({
      data: {
        groupId,
        actorId,
        sourceTenantId: source.tenantId,
        targetTenantId,
        op: 'COPY',
        fields: input.fields,
        status: 'CREATED',
        reason: null,
      },
    });
    return { groupId };
  }
}
