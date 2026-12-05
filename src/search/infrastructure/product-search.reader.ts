/**
 * global-search T2 — `products` scope (S2, S3, S4, S7).
 *
 * Population = the POS catalog's (`ProductsService.buildPosCatalogWhere`:
 * `sellInPos = true`, every product type), minus ARCHIVED products
 * (`archivedAt` set — audit-fixes PRODUCTOS-08 «Archivar» hides them from the
 * catalog, so the global search never offers them either). Searchable: product name / SKU /
 * barcode, and variant name / SKU / barcode (variant rows).
 *
 * Rows:
 *  - a product row (`variantId: null`) when the product's own name, SKU or
 *    barcode hits. A variant parent row (`hasVariants: true`) is never
 *    `addable` (a variant must be picked); its stock is the sum of the
 *    variants' and its price the lowest variant PUBLICO price;
 *  - a variant row when the variant's own SKU / barcode hits, or its name
 *    hits through «product name + variant name» while the product name alone
 *    does not (so «croquetas» lists the product once, «croquetas 1kg» the
 *    variant).
 *
 * Stock = `quantity` like the POS catalog (`availableToSell`; RESERVED
 * backorder units are already journaled out). `null` for services and
 * `useStock = false`. Price = PUBLICO (the default global list).
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  barcodeCandidates,
  foldCol,
  foldSql,
  rankSql,
  type SearchTerm,
} from '../domain/search-text';
import type {
  ProductMeta,
  RankedHit,
  ScopeHits,
  SearchItem,
} from '../domain/search.types';
import {
  rankedBranch,
  rankedHitsSql,
  toScopeHits,
  type HitRow,
} from './search-sql';

const MISS = Prisma.sql`9`;

/** Ranked product + variant hits (one statement). */
export function buildProductHitsSql(
  tenantId: string,
  term: SearchTerm,
  limit: number,
): Prisma.Sql {
  const productName = foldCol('p."name"');
  const product = rankedBranch({
    id: Prisma.sql`p."id"`,
    from: Prisma.sql`FROM "products" p WHERE p."tenantId" = ${tenantId} AND p."sellInPos" = true AND p."archivedAt" IS NULL`,
    fields: [
      ['name', rankSql(productName, term, { words: true })],
      ['sku', rankSql(foldCol('p."sku"'), term)],
      ['barcode', rankSql(foldCol('p."barcode"'), term)],
    ],
    sorts: [['s0', Prisma.sql`p."name"`]],
  });
  const combined = foldSql(Prisma.sql`p."name" || ' ' || v."name"`);
  const variant = rankedBranch({
    id: Prisma.sql`p."id"`,
    subId: Prisma.sql`v."id"`,
    from: Prisma.sql`FROM "variants" v
      JOIN "products" p ON p."id" = v."productId" AND p."tenantId" = ${tenantId}
      WHERE v."tenantId" = ${tenantId} AND p."sellInPos" = true AND p."archivedAt" IS NULL AND p."hasVariants" = true`,
    fields: [
      [
        'name',
        Prisma.sql`(CASE WHEN ${rankSql(productName, term, { words: true })} < 9 THEN ${MISS} ELSE ${rankSql(combined, term, { words: true })} END)`,
      ],
      ['sku', rankSql(foldCol('v."sku"'), term)],
      ['barcode', rankSql(foldCol('v."barcode"'), term)],
    ],
    sorts: [['s0', Prisma.sql`p."name" || ' ' || v."name"`]],
  });
  return rankedHitsSql([product, variant], `h."s0" ASC`, limit);
}

/**
 * Exact SKU (trimmed, case-insensitive) or barcode (trimmed, UPC-A ↔ EAN-13
 * twin) on products and variants of the POS catalog. At most 2 rows: the
 * caller only accepts a unique hit.
 */
export function buildProductExactSql(
  tenantId: string,
  raw: string,
): Prisma.Sql {
  const lower = raw.trim().toLowerCase();
  const codes = barcodeCandidates(raw);
  return Prisma.sql`SELECT p."id", NULL::text AS "subId",
        CASE WHEN p."barcode" = ANY(${codes}::text[]) THEN 'barcode' ELSE 'sku' END AS "hitField"
      FROM "products" p
      WHERE p."tenantId" = ${tenantId} AND p."sellInPos" = true AND p."archivedAt" IS NULL
        AND (p."barcode" = ANY(${codes}::text[]) OR lower(btrim(p."sku")) = ${lower})
    UNION ALL
    SELECT p."id", v."id" AS "subId",
        CASE WHEN v."barcode" = ANY(${codes}::text[]) THEN 'barcode' ELSE 'sku' END AS "hitField"
      FROM "variants" v
      JOIN "products" p ON p."id" = v."productId" AND p."tenantId" = ${tenantId}
      WHERE v."tenantId" = ${tenantId} AND p."sellInPos" = true AND p."archivedAt" IS NULL AND p."hasVariants" = true
        AND (v."barcode" = ANY(${codes}::text[]) OR lower(btrim(v."sku")) = ${lower})
    LIMIT 2`;
}

const PRODUCT_META_SELECT = {
  id: true,
  name: true,
  type: true,
  sku: true,
  barcode: true,
  sellInPos: true,
  useStock: true,
  quantity: true,
  hasVariants: true,
  brand: { select: { name: true } },
  priceLists: {
    where: { globalPriceList: { isDefault: true } },
    select: { priceCents: true },
    take: 1,
  },
  variants: {
    select: {
      id: true,
      name: true,
      sku: true,
      barcode: true,
      quantity: true,
      variantPrices: {
        where: { priceList: { globalPriceList: { isDefault: true } } },
        select: { priceCents: true },
        take: 1,
      },
    },
  },
} satisfies Prisma.ProductSelect;

export type ProductMetaRow = Prisma.ProductGetPayload<{
  select: typeof PRODUCT_META_SELECT;
}>;

/** One hit + its loaded product → the wire item (null if it vanished). */
export function toProductItem(
  hit: RankedHit,
  product: ProductMetaRow | undefined,
): SearchItem<ProductMeta> | null {
  if (!product) return null;
  const isService = product.type === 'SERVICE';
  const tracked = product.useStock && !isService;
  const brand = product.brand?.name ?? null;
  const variant = hit.subId
    ? product.variants.find((v) => v.id === hit.subId)
    : undefined;
  if (hit.subId && !variant) return null;

  let stock: number | null;
  let priceCents: number | null;
  let sku: string | null;
  let barcode: string | null;
  let title: string;
  let addable: boolean;
  const parent = !variant && product.hasVariants;

  if (variant) {
    stock = tracked ? variant.quantity : null;
    priceCents = variant.variantPrices[0]?.priceCents ?? 0;
    sku = variant.sku;
    barcode = variant.barcode;
    title = `${product.name} — ${variant.name}`;
    addable = product.sellInPos && (stock === null || stock > 0);
  } else if (parent) {
    stock = tracked
      ? product.variants.reduce((sum, v) => sum + v.quantity, 0)
      : null;
    const prices = product.variants
      .map((v) => v.variantPrices[0]?.priceCents)
      .filter((p): p is number => typeof p === 'number');
    priceCents = prices.length > 0 ? Math.min(...prices) : null;
    sku = product.sku;
    barcode = product.barcode;
    title = product.name;
    addable = false;
  } else {
    stock = tracked ? product.quantity : null;
    priceCents = product.priceLists[0]?.priceCents ?? 0;
    sku = product.sku;
    barcode = product.barcode;
    title = product.name;
    addable = product.sellInPos && (stock === null || stock > 0);
  }

  const match =
    hit.hitField === 'sku' && sku
      ? { field: 'sku', value: sku }
      : hit.hitField === 'barcode' && barcode
        ? { field: 'barcode', value: barcode }
        : undefined;
  const subtitle = [brand, sku].filter(Boolean).join(' · ');

  return {
    id: variant ? variant.id : product.id,
    title,
    ...(subtitle ? { subtitle } : {}),
    ...(match ? { match } : {}),
    meta: {
      productId: product.id,
      variantId: variant?.id ?? null,
      sellInPos: product.sellInPos,
      stock,
      addable,
      priceCents,
      sku,
      barcode,
      brand,
      isService,
      hasVariants: parent,
    },
  };
}

@Injectable()
export class ProductSearchReader {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  async hits(
    tenantId: string,
    term: SearchTerm,
    limit: number,
  ): Promise<ScopeHits> {
    const rows = await this.tenantPrisma
      .getClient()
      .$queryRaw<HitRow[]>(buildProductHitsSql(tenantId, term, limit));
    return toScopeHits(rows);
  }

  async exact(tenantId: string, raw: string): Promise<RankedHit | null> {
    const rows = await this.tenantPrisma
      .getClient()
      .$queryRaw<
        Array<Omit<HitRow, 'total'>>
      >(buildProductExactSql(tenantId, raw));
    return rows.length === 1 ? rows[0] : null;
  }

  /** ONE batched meta read for the page (tenant-scoped client). */
  async items(hits: RankedHit[]): Promise<SearchItem<ProductMeta>[]> {
    if (hits.length === 0) return [];
    const products = await this.tenantPrisma.getClient().product.findMany({
      where: { id: { in: [...new Set(hits.map((h) => h.id))] } },
      select: PRODUCT_META_SELECT,
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    return hits
      .map((hit) => toProductItem(hit, byId.get(hit.id)))
      .filter((item): item is SearchItem<ProductMeta> => item !== null);
  }
}
