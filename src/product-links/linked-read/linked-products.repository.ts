/**
 * linked-products / T2 (doc 75 §3.3) — the cross-branch reads of `GET
 * /products/:id/linked`. Uses the ROOT client on purpose: the link tables are
 * not tenant-scoped and the reads are about OTHER branches, so every query
 * names its tenant explicitly (the group's variant-link keys of T6 are the
 * group's own rows, across its branches, by `groupId`) (`tenantId` in every `where`, nested lists
 * included). The caller (`LinkedProductsReader`) decides which branches may
 * be read at all; this class never checks permissions.
 */
import { Injectable } from '@nestjs/common';
import {
  loadReservedStock,
  type ReservedStockIndex,
} from '../../inventory/infrastructure/backorder-reserved-stock';
import { PrismaService } from '../../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { LinkedPrice, LinkedProductSnapshot } from './linked-snapshot';

export interface LinkedMember {
  tenantId: string;
  productId: string;
  /** The branch (tenant) name. */
  name: string;
}

type TierRow = { minQuantity: number; priceCents: number };

/** Any client with these delegates (root, or a transaction client). */
export type SnapshotClient = Pick<
  PrismaService,
  'product' | 'productVariantLink'
>;

const tiers = (rows: TierRow[]) =>
  rows.map(({ minQuantity, priceCents }) => ({ minQuantity, priceCents }));

function snapshotSelect(tenantId: string, groupId: string) {
  const tierSelect = {
    where: { tenantId },
    select: { minQuantity: true, priceCents: true },
    orderBy: { minQuantity: 'asc' as const },
  };
  return {
    id: true,
    name: true,
    archivedAt: true,
    description: true,
    location: true,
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
    quantity: true,
    soldInBulk: true,
    quantityScale: true,
    serviceDetail: { select: { capacity: true, notes: true } },
    // T6 — `images` (display order; the storage key is for copying only).
    images: {
      where: { tenantId },
      orderBy: [
        { sortOrder: 'asc' as const },
        { createdAt: 'asc' as const },
        { id: 'asc' as const },
      ],
      select: {
        variantId: true,
        url: true,
        isMain: true,
        file: {
          select: { storageKey: true, mimeType: true, sizeBytes: true },
        },
      },
    },
    catalogPriceLists: {
      where: { tenantId },
      select: { globalPriceListId: true },
    },
    priceLists: {
      where: { tenantId },
      select: {
        id: true,
        globalPriceListId: true,
        priceCents: true,
        globalPriceList: { select: { isDefault: true } },
        tierPrices: tierSelect,
      },
    },
    variants: {
      where: { tenantId },
      orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
      select: {
        id: true,
        name: true,
        sku: true,
        barcode: true,
        quantity: true,
        minQuantity: true,
        purchaseNetCostCents: true,
        linkRows: {
          where: { groupId, tenantId },
          select: { variantLinkKey: true },
        },
        variantPrices: {
          where: { tenantId },
          select: {
            priceCents: true,
            priceList: {
              select: {
                globalPriceListId: true,
                globalPriceList: { select: { isDefault: true } },
              },
            },
            tierPrices: tierSelect,
          },
        },
      },
    },
  };
}

@Injectable()
export class LinkedProductsRepository {
  constructor(private readonly prisma: PrismaService) {}

  async productExists(tenantId: string, productId: string): Promise<boolean> {
    const row = await this.prisma.product.findFirst({
      where: { id: productId, tenantId },
      select: { id: true },
    });
    return row !== null;
  }

  async groupOf(tenantId: string, productId: string): Promise<string | null> {
    const row = await this.prisma.productLinkMember.findUnique({
      where: { tenantId_productId: { tenantId, productId } },
      select: { groupId: true },
    });
    return row?.groupId ?? null;
  }

  async members(groupId: string): Promise<LinkedMember[]> {
    const rows = await this.prisma.productLinkMember.findMany({
      where: { groupId },
      select: {
        tenantId: true,
        productId: true,
        tenant: { select: { name: true } },
      },
    });
    return rows.map((r) => ({
      tenantId: r.tenantId,
      productId: r.productId,
      name: r.tenant.name,
    }));
  }

  /**
   * The comparable picture of a product in `tenantId`; null if absent.
   * `client`: T5 apply re-reads the target inside its own transaction (the
   * tenant transaction client of that branch); default the root client.
   */
  async snapshot(
    tenantId: string,
    productId: string,
    groupId: string,
    client: SnapshotClient = this.prisma,
  ): Promise<LinkedProductSnapshot | null> {
    const p = await client.product.findFirst({
      where: { id: productId, tenantId },
      select: snapshotSelect(tenantId, groupId),
    });
    if (!p) return null;
    // T6 — the keys still alive in the group (`removeVariant`).
    const groupKeys = groupId
      ? await client.productVariantLink.findMany({
          where: { groupId },
          distinct: ['variantLinkKey'],
          select: { variantLinkKey: true },
        })
      : [];
    const keyOf = new Map(
      p.variants.map((v) => [v.id, v.linkRows[0]?.variantLinkKey ?? null]),
    );

    const priceLists: Record<string, LinkedPrice> = {};
    const priceListRowIds: Record<string, string> = {};
    let defaultPrice = 0;
    let defaultPriceListId: string | null = null;
    for (const pl of p.priceLists) {
      priceLists[pl.globalPriceListId] = {
        priceCents: pl.priceCents,
        tiers: tiers(pl.tierPrices),
      };
      priceListRowIds[pl.globalPriceListId] = pl.id;
      if (pl.globalPriceList.isDefault) {
        defaultPrice = pl.priceCents;
        defaultPriceListId = pl.globalPriceListId;
      }
    }

    return {
      tenantId,
      productId: p.id,
      name: p.name,
      archived: p.archivedAt !== null,
      hasVariants: p.hasVariants,
      quantity: p.quantity,
      unit: p.unit,
      soldInBulk: p.soldInBulk,
      quantityScale: p.quantityScale,
      fields: {
        name: p.name,
        description: p.description,
        location: p.location,
        type: p.type,
        sku: p.sku,
        barcode: p.barcode,
        unit: p.unit,
        satKey: p.satKey,
        categoryId: p.categoryId,
        brandId: p.brandId,
        sellInPos: p.sellInPos,
        includeInOnlineCatalog: p.includeInOnlineCatalog,
        hidePriceInOnlineCatalog: p.hidePriceInOnlineCatalog,
        supportedCatalogPriceListIds: p.catalogPriceLists.map(
          (c) => c.globalPriceListId,
        ),
        onlineStockPresentation: p.onlineStockPresentation,
        onlineStockPresentationCustomQty: p.onlineStockPresentationCustomQty,
        requiresPrescription: p.requiresPrescription,
        chargeProductTaxes: p.chargeProductTaxes,
        ivaRate: p.ivaRate,
        iepsRate: p.iepsRate,
        purchaseCost: {
          mode: p.purchaseCostMode,
          netCents: p.purchaseNetCostCents,
          grossCents: p.purchaseGrossCostCents,
        },
        useStock: p.useStock,
        useLotsAndExpirations: p.useLotsAndExpirations,
        minQuantity: p.minQuantity,
        hasVariants: p.hasVariants,
        priceCents: defaultPrice,
        serviceDetail: p.serviceDetail
          ? { capacity: p.serviceDetail.capacity, notes: p.serviceDetail.notes }
          : null,
      },
      priceLists,
      priceListRowIds,
      defaultPriceListId,
      variants: p.variants.map((v) => {
        const prices: Record<string, LinkedPrice> = {};
        let variantDefault: number | null = null;
        for (const vp of v.variantPrices) {
          prices[vp.priceList.globalPriceListId] = {
            priceCents: vp.priceCents,
            tiers: tiers(vp.tierPrices),
          };
          if (vp.priceList.globalPriceList.isDefault)
            variantDefault = vp.priceCents;
        }
        return {
          variantId: v.id,
          variantLinkKey: v.linkRows[0]?.variantLinkKey ?? null,
          quantity: v.quantity,
          fields: {
            name: v.name,
            sku: v.sku,
            barcode: v.barcode,
            priceCents: variantDefault,
            purchaseCost: v.purchaseNetCostCents,
            minQuantity: v.minQuantity,
          },
          prices,
        };
      }),
      images: p.images.map((i) => ({
        variantId: i.variantId,
        variantLinkKey: i.variantId ? (keyOf.get(i.variantId) ?? null) : null,
        url: i.url,
        isMain: i.isMain,
        file: i.file,
      })),
      groupVariantLinkKeys: groupKeys.map((k) => k.variantLinkKey),
    };
  }

  /**
   * Reserved units of one product in `tenantId`, through the same
   * `loadReservedStock` the product and inventory reads use. That helper
   * asks a `TenantPrismaService` for its tenant and client; here both are
   * explicit (root client + the target tenant), and its queries filter
   * `tenantId` themselves.
   */
  reserved(tenantId: string, productId: string): Promise<ReservedStockIndex> {
    const scoped = {
      getTenantId: () => tenantId,
      getClient: () => this.prisma,
    } as unknown as TenantPrismaService;
    return loadReservedStock(scoped, [productId]);
  }
}
