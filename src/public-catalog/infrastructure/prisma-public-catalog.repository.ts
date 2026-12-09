import { Injectable, Logger } from '@nestjs/common';
import { chatbotMgSpacingQueries } from './chatbot-mg-spacing';
import {
  ACCENT_FROM,
  ACCENT_TO,
  chatbotSearchTokenSets,
} from './chatbot-token-search';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { PublicBranchDto } from '../application/dto/public-branch.dto';
import type { PublicPriceContextDto } from '../application/dto/public-price-context.dto';
import type { PublicCatalogCategoryFacet } from '../application/dto/public-category-facet.dto';
import type {
  IPublicCatalogRepository,
  ListProductsParams,
  PublicBranchProfile,
  PublicCartCandidate,
  PublicProductDetailProjection,
  ProductSearchMatch,
  PublicProductListProjection,
  ResolvedPublicCatalogContext,
} from '../application/ports/public-catalog.repository';
import type {
  ProductWithIncludes,
  ProductDetailWithIncludes,
} from '../application/mappers/public-product.mapper';
import { Prisma } from '@prisma/client';
import { readEditorialPublishedCoverageV2 } from '../../catalog-editorial/infrastructure/prisma-editorial-published-coverage-v2';
import {
  readEditorialPublicFacetVocabularyV2,
  readEditorialTenantPublishedFacetSourcesV2,
} from '../../catalog-editorial/infrastructure/prisma-editorial-published-facets-v2';
import { facetValuesBySubjectV2 } from '../../catalog-editorial/domain/editorial-public-facets-v2';
import {
  countFacets,
  matchFacetSelection,
  toFacetSelection,
  unknownFacetSelection,
  type FacetCandidate,
} from '../application/services/public-attribute-facets';
import { AttributeFacetNotAvailableError } from '../domain/errors/attribute-facet-not-available.error';
import type { PublicCatalogAttributeFacet } from '../application/dto/public-category-facet.dto';
import { readEditorialPublicVocabularyV2 } from '../../catalog-editorial/infrastructure/prisma-editorial-public-vocabulary-v2';
import {
  coversPublishedSubjectV2,
  type PublishedCoverageV2,
} from '../../catalog-editorial/domain/editorial-published-subjects-v2';
import {
  projectPublishedEditorialV2,
  type PublicEditorialProjectionV2,
} from '../../catalog-editorial/domain/editorial-public-projection-v2';
import { EditorialDocumentShapeError } from '../../catalog-editorial/domain/editorial-document-shape-error';
import { productSearchTerms } from '../../products/domain/product-search-terms';

/**
 * F1.WU5c1 — single publication-survivorship predicate. A product survives
 * when it has no variants, or when at least one variant is not OFF
 * (INHERIT or ON). Always combined with the parent gates, so an ON variant
 * can never widen a false `includeInOnlineCatalog` gate.
 */
const PUBLICATION_SURVIVORSHIP: Prisma.ProductWhereInput = {
  OR: [
    { hasVariants: false },
    { variants: { some: { catalogPublishMode: { not: 'OFF' } } } },
  ],
};

/**
 * P4 S2/S5 — Published editorial scope, applied in the `where` before
 * pagination when the tenant switch is on. A product needs a current
 * Published version; a variant must be a subject that version covered (an
 * unrecorded publication covers all), so an uncovered variant is treated
 * exactly like an OFF one; a simple product needs its presentation covered.
 * T4 facet/search predicates join the same `AND` list.
 */
type EditorialScope = {
  products: Prisma.ProductWhereInput;
  variants: Prisma.VariantWhereInput;
  /** The same variant gate as `variants`, as ids for the raw price sort. */
  unrecordedProductIds: string[];
  coveredVariantIds: string[];
};

function editorialScope(
  coverage: ReadonlyMap<string, PublishedCoverageV2>,
): EditorialScope {
  const simple: string[] = [];
  const unrecorded: string[] = [];
  const covered: string[] = [];
  for (const [productId, { subjects }] of coverage) {
    if (coversPublishedSubjectV2(coverage.get(productId), null))
      simple.push(productId);
    if (subjects === null) unrecorded.push(productId);
    else for (const s of subjects) if (s !== null) covered.push(s);
  }
  return {
    products: {
      OR: [
        { hasVariants: false, id: { in: simple } },
        { hasVariants: true, id: { in: [...coverage.keys()] } },
      ],
    },
    variants: {
      OR: [{ productId: { in: unrecorded } }, { id: { in: covered } }],
    },
    unrecordedProductIds: unrecorded,
    coveredVariantIds: covered,
  };
}

/** Same-tenant non-OFF variants, narrowed to covered subjects when scoped. */
function publicVariantWhere(
  tenantId: string,
  scope: EditorialScope | null,
): Prisma.VariantWhereInput {
  return scope
    ? { tenantId, catalogPublishMode: { not: 'OFF' }, AND: [scope.variants] }
    : { tenantId, catalogPublishMode: { not: 'OFF' } };
}

/**
 * audit-fixes-backend / D15 (PRODUCTOS-01, CHATBOT-CATALOGO-04) — a variant
 * "has its own price" when it has a positive price in the default (PUBLICO)
 * list. A public variant WITHOUT its own price takes the parent product's
 * price in the selected context, so the eligibility of a product with
 * variants is: a positive selected product price AND a public variant that
 * is either priced in the selected list or has no own price. A variant with
 * its own price keeps today's exact-context rule (priced only by its own row
 * in the selected list).
 */
function variantInheritsOrIsPriced(
  tenantId: string,
  variantPriceWhere: Prisma.VariantPriceWhereInput,
): Prisma.VariantWhereInput {
  return {
    OR: [
      { variantPrices: { some: variantPriceWhere } },
      {
        variantPrices: {
          none: {
            tenantId,
            priceCents: { gt: 0 },
            priceList: { tenantId, globalPriceList: { isDefault: true } },
          },
        },
      },
    ],
  };
}

type InheritablePriceProduct = {
  hasVariants: boolean;
  hidePriceInOnlineCatalog?: boolean;
  requiresPrescription?: boolean;
  priceLists: Array<{ priceCents: number }>;
  variants: Array<{
    id: string;
    catalogPublishMode?: string | null;
    variantPrices: Array<{ priceCents: number }>;
  }>;
};

const PUBLISHED_DOCUMENT_INCLUDE = {
  editorialState: { select: { publishedDocument: true } },
} as const;

/**
 * multi-axis-variants T3 (S6/S8) — a variant's axis values with their axis,
 * so the mapper can list `options: [{axis, value}]` in axis order.
 */
const VARIANT_OPTION_VALUES_SELECT = {
  select: {
    value: true,
    axis: { select: { name: true, position: true } },
  },
} as const;

/** multi-axis-variants T3 (S6) — the product's axes in position order. */
const PRODUCT_AXES_SELECT = {
  orderBy: { position: 'asc' },
  select: { name: true, position: true },
} as const;

/**
 * audit-fixes D33 — the price-list name a customer sees: the list's
 * `customerFacingName` when set (non-blank), else its internal name.
 */
function customerFacingPriceListName(list: {
  name: string;
  customerFacingName?: string | null;
}): string {
  const label = list.customerFacingName?.trim();
  return label ? label : list.name;
}

@Injectable()
export class PrismaPublicCatalogRepository implements IPublicCatalogRepository {
  private readonly logger = new Logger(PrismaPublicCatalogRepository.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  async findActiveBranches(): Promise<PublicBranchDto[]> {
    // Uses raw PrismaService (NOT tenant-scoped) — global query
    const tenants = await this.prisma.tenant.findMany({
      where: { isActive: true, catalogPublished: true },
      select: {
        id: true,
        name: true,
        slug: true,
        address: true,
        phone: true,
        catalogWhatsappNumber: true,
      },
      orderBy: { name: 'asc' },
    });

    return tenants.map((t) => ({
      id: t.id,
      name: t.name,
      slug: t.slug,
      address: t.address,
      phone: t.phone,
      whatsappNumber: t.catalogWhatsappNumber ?? null,
    }));
  }

  async findPublicBranchProfile(
    tenantId: string,
  ): Promise<PublicBranchProfile> {
    const client = this.tenantPrisma.getClient();
    const [tenant, zone] = await Promise.all([
      client.tenant.findUnique({
        where: { id: tenantId },
        select: { phone: true, catalogWhatsappNumber: true },
      }),
      client.deliveryZone.findFirst({
        where: { tenantId, isActive: true, type: { not: 'DENIED' } },
        select: { id: true },
      }),
    ]);
    return {
      phone: tenant?.phone ?? null,
      deliveryAvailable: zone !== null,
      whatsappNumber: tenant?.catalogWhatsappNumber ?? null,
    };
  }

  async listTenantPublicPriceContexts(
    tenantId: string,
  ): Promise<PublicPriceContextDto[]> {
    // TenantPrismaService overwrites a supplied tenantId with its CLS value.
    // Reject a mismatched guarded tenant instead of returning the CLS tenant's
    // bindings under an unrelated route parameter.
    if (tenantId !== this.tenantPrisma.getTenantId()) return [];

    const bindings = await this.tenantPrisma
      .getClient()
      .tenantCatalogPriceList.findMany({
        where: { tenantId },
        select: {
          globalPriceListId: true,
          isCatalogDefault: true,
          globalPriceList: { select: { name: true, customerFacingName: true } },
        },
        orderBy: [
          { isCatalogDefault: 'desc' },
          { globalPriceList: { name: 'asc' } },
          { globalPriceListId: 'asc' },
        ],
      });

    return bindings.map((binding) => ({
      priceListId: binding.globalPriceListId,
      name: customerFacingPriceListName(binding.globalPriceList),
      isCatalogDefault: binding.isCatalogDefault,
    }));
  }

  /**
   * F1.WU5b — resolves the current tenant's catalog-default binding to its
   * global price-list ID. Returns null (never a fallback list) when the
   * tenant has no `isCatalogDefault=true` binding.
   */
  async findTenantCatalogDefaultPriceListId(): Promise<string | null> {
    const client = this.tenantPrisma.getClient();

    const binding = await client.tenantCatalogPriceList.findFirst({
      where: {
        tenantId: this.tenantPrisma.getTenantId(),
        isCatalogDefault: true,
      },
      select: { globalPriceListId: true },
    });

    return binding?.globalPriceListId ?? null;
  }

  /**
   * F2.WU6 — one query resolves the request price context. The tenant-scoped
   * client injects the CLS tenantId (defense in depth); gates and slug checks
   * are explicit so every miss collapses into the same null.
   */
  async resolveTenantCatalogContext(
    tenantSlug: string,
    requestedGlobalPriceListId?: string,
  ): Promise<ResolvedPublicCatalogContext | null> {
    const client = this.tenantPrisma.getClient();

    const binding = await client.tenantCatalogPriceList.findFirst({
      where: requestedGlobalPriceListId
        ? { globalPriceListId: requestedGlobalPriceListId }
        : { isCatalogDefault: true },
      select: {
        globalPriceListId: true,
        isCatalogDefault: true,
        globalPriceList: { select: { name: true, customerFacingName: true } },
        tenant: {
          select: {
            id: true,
            slug: true,
            isActive: true,
            catalogPublished: true,
            // F3.WU9 slice 5 — tenant stock-presentation defaults ride the
            // same one-query lookup; no second query, no fallback.
            catalogStockPresentationDefault: true,
            catalogStockPresentationDefaultCustomQty: true,
            catalogRequiresPublishedEditorial: true,
          },
        },
      },
    });

    if (!binding) return null;
    if (!binding.tenant.isActive || !binding.tenant.catalogPublished) {
      return null;
    }
    if (binding.tenant.slug !== tenantSlug) return null;

    return {
      tenantId: binding.tenant.id,
      tenantSlug: binding.tenant.slug,
      globalPriceListId: binding.globalPriceListId,
      name: customerFacingPriceListName(binding.globalPriceList),
      isCatalogDefault: binding.isCatalogDefault,
      stockPresentationDefaults: {
        catalogStockPresentationDefault:
          binding.tenant.catalogStockPresentationDefault,
        catalogStockPresentationDefaultCustomQty:
          binding.tenant.catalogStockPresentationDefaultCustomQty,
      },
      requiresPublishedEditorial:
        binding.tenant.catalogRequiresPublishedEditorial === true,
    };
  }

  async findProducts(params: ListProductsParams): Promise<{
    items: ProductWithIncludes[];
    total: number;
    matches?: ReadonlyMap<string, ProductSearchMatch>;
  }> {
    const client = this.tenantPrisma.getClient();

    const where: Prisma.ProductWhereInput = {
      includeInOnlineCatalog: true,
      // audit-fixes PRODUCTOS-08 — archived products leave the store.
      archivedAt: null,
      type: 'PRODUCT',
      AND: [PUBLICATION_SURVIVORSHIP],
    };

    if (params.categoryId) where.categoryId = params.categoryId;
    if (params.q && params.chatbotTokenSearch) {
      const tokenSets = chatbotSearchTokenSets(
        params.chatbotMgSpacing
          ? chatbotMgSpacingQueries(params.q)
          : [params.q],
      );
      // No searchable word (e.g. punctuation only): keep the whole-phrase path.
      if (tokenSets.length > 0) {
        return this.findProductsByTokens(client, params, where, tokenSets);
      }
    }
    if (params.q) {
      const queries = params.chatbotMgSpacing
        ? chatbotMgSpacingQueries(params.q)
        : [params.q];
      where.OR = queries.flatMap((q) => [
        { name: { contains: q, mode: 'insensitive' as const } },
        {
          brand: {
            name: {
              contains: q,
              mode: 'insensitive' as const,
            },
          },
        },
        {
          variants: {
            some: {
              catalogPublishMode: { not: 'OFF' },
              OR: [
                {
                  name: {
                    contains: q,
                    mode: 'insensitive' as const,
                  },
                },
                {
                  option: {
                    contains: q,
                    mode: 'insensitive' as const,
                  },
                },
                {
                  value: {
                    contains: q,
                    mode: 'insensitive' as const,
                  },
                },
                // multi-axis-variants T3 (S8) — any axis value.
                {
                  optionValues: {
                    some: {
                      value: {
                        contains: q,
                        mode: 'insensitive' as const,
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      ]);
    }

    const orderBy = this.resolveOrderBy(params.sort);

    // F1.WU5b — tenant catalog-default compatibility: when a resolved ID is
    // threaded, ONLY that global price list is queried (no fallback to the
    // global default). The legacy isDefault filter remains exclusively for
    // callers that predate tenant price contexts (e.g. chatbot-api).
    const { priceListWhere, variantPriceWhere } = this.resolvePriceFilters(
      params.globalPriceListId,
    );

    const productQuery = client.product.findMany({
      where,
      orderBy,
      skip: (params.page - 1) * params.limit,
      take: params.limit,
      include: this.productListInclude(priceListWhere, variantPriceWhere),
    });

    const [items, total] = await Promise.all([
      productQuery,
      client.product.count({ where }),
    ]);

    return {
      items: this.sortByPriceIfNeeded(
        // SAFETY: The include shape above matches ProductWithIncludes; this bridges Prisma's conditional query inference.
        await this.withInheritedVariantPrices(
          items as unknown as ProductWithIncludes[],
          !params.globalPriceListId,
        ),
        params.sort,
      ),
      total,
    };
  }

  /**
   * Chatbot token search. Text matching runs in one tenant-scoped SQL query
   * that folds accents with `translate()` (no `unaccent` extension) and checks
   * each word with `strpos` over name + brand + category + non-OFF variant
   * text (no LIKE wildcards to escape). It returns, per candidate product and
   * per token set, which words match. The usual Prisma gates (publication
   * survivorship, online-catalog flag, category) are then applied to those ids
   * BEFORE the AND/OR decision, so a gated-out AND match never suppresses the
   * OR fallback.
   *
   * S5 — "effective" words: a word that matches no product that SURVIVED the
   * gates (so also a word found only in unpublished/hidden products, or only
   * in another tenant) is ignored when deciding "all". If every word of a set
   * is ignored the set matches nothing (0 items). "All" = every effective
   * word; otherwise OR fallback ranked by matched-word count, marked
   * `partial`. Cost is one tenant-bounded scan of products, the same order as
   * the existing unindexed `ILIKE '%q%'`.
   */
  private async findProductsByTokens(
    client: ReturnType<TenantPrismaService['getClient']>,
    params: ListProductsParams,
    where: Prisma.ProductWhereInput,
    tokenSets: string[][],
  ): Promise<{
    items: ProductWithIncludes[];
    total: number;
    matches?: ReadonlyMap<string, ProductSearchMatch>;
  }> {
    const tenantId = this.tenantPrisma.getTenantId();

    // One boolean[] column per token set: m{i}[j] = token j of set i matches.
    const columns = tokenSets.map((tokens, i) => ({
      column: Prisma.raw(`m${i}`),
      expr: Prisma.sql`ARRAY[${Prisma.join(
        tokens.map((t) => Prisma.sql`(strpos(h.hay, ${t}) > 0)`),
        ', ',
      )}]`,
    }));
    const anyMatch = Prisma.join(
      columns.map((c) => Prisma.sql`true = ANY(${c.column})`),
      ' OR ',
    );
    type Candidate = { id: string } & Record<string, unknown>;
    const candidates = await client.$queryRaw<Candidate[]>(Prisma.sql`
      SELECT p.id, ${Prisma.join(
        columns.map((c) => c.column),
        ', ',
      )}
      FROM products p
      LEFT JOIN brands b ON b.id = p."brandId"
      LEFT JOIN categories c ON c.id = p."categoryId"
      CROSS JOIN LATERAL (
        SELECT lower(translate(
                 concat_ws(' ', p.name, b.name, c.name, (
                   SELECT string_agg(concat_ws(' ', v.name, v.option, v.value, (
                            -- multi-axis-variants T3 (S8) — any axis value.
                            SELECT string_agg(ov.value, ' ')
                            FROM variant_option_values ov
                            WHERE ov."variantId" = v.id
                              AND ov."tenantId" = v."tenantId"
                          )), ' ')
                   FROM variants v
                   WHERE v."productId" = p.id
                     AND v."tenantId" = p."tenantId"
                     AND v."catalogPublishMode" <> 'OFF'
                 )),
                 ${ACCENT_FROM}, ${ACCENT_TO}
               )) AS hay
      ) h
      CROSS JOIN LATERAL (SELECT ${Prisma.join(
        columns.map((c) => Prisma.sql`${c.expr} AS ${c.column}`),
        ', ',
      )}) m
      WHERE p."tenantId" = ${tenantId}
        AND p."includeInOnlineCatalog" = true
        AND p."archivedAt" IS NULL
        AND p.type = 'PRODUCT'
        AND (${anyMatch})
    `);

    if (candidates.length === 0) return { items: [], total: 0 };

    const byCandidate = new Map(candidates.map((c) => [c.id, c]));
    const gated = await client.product.findMany({
      where: { ...where, id: { in: [...byCandidate.keys()] } },
      orderBy: this.resolveOrderBy(params.sort),
      select: { id: true },
    });
    const survivors = gated.map(({ id }) => byCandidate.get(id)!);

    // Effective words per set: those matching at least one surviving product.
    const effective = tokenSets.map((tokens, i) => {
      const key = `m${i}`;
      return tokens.map((_, j) =>
        survivors.some((c) => (c[key] as boolean[])[j]),
      );
    });
    const scored = survivors.map((c) => {
      let score = 0;
      let all = false;
      tokenSets.forEach((_, i) => {
        const flags = c[`m${i}`] as boolean[];
        const used = flags.filter((hit, j) => effective[i][j] && hit).length;
        const needed = effective[i].filter(Boolean).length;
        score = Math.max(score, used);
        if (needed > 0 && used === needed) all = true;
      });
      return { id: c.id, score, all };
    });
    const matching = scored.filter((c) => c.score > 0);
    const allMatches = matching.filter((c) => c.all);
    const chosen = allMatches.length > 0 ? allMatches : matching;
    const kind: ProductSearchMatch = allMatches.length > 0 ? 'all' : 'partial';
    const ranked = chosen
      // Array#sort is stable: ties keep the existing (newest-first) order.
      .map((c, index) => ({ c, index }))
      .sort((a, b) => b.c.score - a.c.score || a.index - b.index)
      .map(({ c }) => c.id);

    const pageIds = ranked.slice(
      (params.page - 1) * params.limit,
      params.page * params.limit,
    );
    if (pageIds.length === 0) return { items: [], total: ranked.length };

    const { priceListWhere, variantPriceWhere } = this.resolvePriceFilters(
      params.globalPriceListId,
    );
    const rows = await client.product.findMany({
      where: { id: { in: pageIds } },
      include: this.productListInclude(priceListWhere, variantPriceWhere),
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const items = pageIds.flatMap((id) => byId.get(id) ?? []);
    return {
      items: this.sortByPriceIfNeeded(
        // SAFETY: same include shape as findProducts (ProductWithIncludes).
        await this.withInheritedVariantPrices(
          items as unknown as ProductWithIncludes[],
          !params.globalPriceListId,
        ),
        params.sort,
      ),
      total: ranked.length,
      matches: new Map(pageIds.map((id) => [id, kind] as const)),
    };
  }

  /**
   * F2.WU6 slice 3 — optional, unactivated exact-context public listing.
   * Eligibility is applied entirely in the Prisma `where` before
   * `skip`/`take`; no production caller activates the seam yet. `total`
   * (context-eligible, filter-matching) and the aggregate `excludedCount`
   * (base published/filter-matching minus eligible) are computed before
   * pagination; category facets count only context-eligible products
   * under the same q/category filters. The projection carries only exact
   * selected-context positive prices, with no fallback; independent of
   * the active `findProducts`. A priced variant product is eligible only
   * when BOTH a positive selected product price row AND a published
   * variant with a positive selected variant price exist; nested
   * tenant-owned predicates repeat the explicit `tenantId`.
   *
   * F3.WU9 slice 8 — items additionally carry the internal
   * `stockPresentationParticipants` snapshot (every same-tenant non-OFF
   * variant returned by the publication-gated query, captured before any
   * selected-price display eligibility can remove rows) and the persisted
   * product-level override scalars already transported by the root
   * `include`. No public list/card presentation behavior changes.
   */
  async listPublicProducts(params: {
    tenantId: string;
    context: ResolvedPublicCatalogContext;
    filters: ListProductsParams;
  }): Promise<{
    items: PublicProductListProjection[];
    total: number;
    excludedCount: number;
    categories: PublicCatalogCategoryFacet[];
    attributes?: PublicCatalogAttributeFacet[];
  }> {
    const client = this.tenantPrisma.getClient();
    const { tenantId } = params;
    const invalid = new Set<string>();
    // P4 S4/S5 — one read gives coverage and the FACET choice values; a
    // Published row that is not document shape V2 counts as not published.
    const sources = params.context.requiresPublishedEditorial
      ? await readEditorialTenantPublishedFacetSourcesV2(
          this.prisma,
          tenantId,
          {
            onInvalid: (ids) => ids.forEach((id) => invalid.add(id)),
          },
        )
      : null;
    const scope = sources
      ? editorialScope(
          new Map([...sources].map(([id, source]) => [id, source.coverage])),
        )
      : null;
    const publicVariant = publicVariantWhere(tenantId, scope);

    const { globalPriceListId } = params.context;
    // F2 exact-context only: the selected global list, positive prices, no
    // default/alternate-list fallback anywhere in the query.
    const priceListWhere: Prisma.PriceListWhereInput = {
      tenantId,
      globalPriceListId,
      priceCents: { gt: 0 },
    };
    const variantPriceWhere: Prisma.VariantPriceWhereInput = {
      tenantId,
      priceList: { tenantId, globalPriceListId },
      priceCents: { gt: 0 },
    };

    // F2.WU6 slice 3 — published base scope shared by total/facet/excluded
    // counting; q/category filters apply to base, eligible, and facet
    // scopes alike so the three aggregates always agree.
    const gatesAnd: Prisma.ProductWhereInput[] = [
      PUBLICATION_SURVIVORSHIP,
      // Same-tenant survivorship: variant must be tenant-owned non-OFF.
      {
        OR: [{ hasVariants: false }, { variants: { some: publicVariant } }],
      },
    ];
    if (scope) gatesAnd.push(scope.products);
    if (params.filters.categoryId) {
      gatesAnd.push({ categoryId: params.filters.categoryId });
    }
    // audit-fixes-backend / CHATBOT-CATALOGO-01 — word search: every word
    // (plural reduced to singular, connectors dropped) must match, in any
    // order and any searchable field; one gate per word.
    for (const term of productSearchTerms(params.filters.q)) {
      if (scope) {
        // P4 S4 — Published title and description, never operational names;
        // same case-insensitive contains as the operational search. Public
        // catalog v0 S2 — the brand name also matches (brand is public data,
        // already shown on the card); the Published scope above still gates
        // which products can match.
        const text = (field: 'commercialTitle' | 'description') => ({
          publishedDocument: {
            path: [field],
            string_contains: term,
            mode: 'insensitive' as const,
          },
        });
        gatesAnd.push({
          OR: [
            {
              editorialState: {
                is: { OR: [text('commercialTitle'), text('description')] },
              },
            },
            {
              brand: {
                name: { contains: term, mode: 'insensitive' as const },
              },
            },
          ],
        });
      } else {
        const ci = { contains: term, mode: 'insensitive' as const };
        gatesAnd.push({
          OR: [
            { name: ci },
            { brand: { name: ci } },
            {
              variants: {
                some: {
                  ...publicVariant,
                  OR: [
                    { name: ci },
                    { option: ci },
                    { value: ci },
                    // multi-axis-variants T3 (S8) — any axis value.
                    { optionValues: { some: { value: ci } } },
                  ],
                },
              },
            },
          ],
        });
      }
    }
    const baseOf = (gates: Prisma.ProductWhereInput[]) => ({
      tenantId,
      includeInOnlineCatalog: true,
      // audit-fixes PRODUCTOS-08 — archived products leave the store.
      archivedAt: null,
      type: 'PRODUCT' as const,
      AND: [...gates],
    });
    const eligibleOf = (
      baseWhere: Prisma.ProductWhereInput,
    ): Prisma.ProductWhereInput => ({
      AND: [
        baseWhere,
        {
          OR: [
            // Hidden-price precedence: bypass allowlist and positive-price
            // eligibility; the projection below never exposes a fallback.
            {
              OR: [
                { hidePriceInOnlineCatalog: true },
                { requiresPrescription: true },
              ],
            },
            {
              AND: [
                { hidePriceInOnlineCatalog: false },
                { requiresPrescription: false },
                // Allowlist support: zero rows = all contexts; non-empty
                // requires the selected global list.
                {
                  OR: [
                    { catalogPriceLists: { none: { tenantId } } },
                    {
                      catalogPriceLists: {
                        some: { tenantId, globalPriceListId },
                      },
                    },
                  ],
                },
                // Positive-price eligibility per product shape.
                {
                  OR: [
                    {
                      hasVariants: false,
                      priceLists: { some: priceListWhere },
                    },
                    {
                      hasVariants: true,
                      // Positive product price AND a published variant
                      // priced in the selected list or (D15) without its
                      // own price, which inherits the product price.
                      priceLists: { some: priceListWhere },
                      variants: {
                        some: {
                          ...publicVariant,
                          ...variantInheritsOrIsPriced(
                            tenantId,
                            variantPriceWhere,
                          ),
                        },
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    // P4 S4 — attribute facets over every other filter: the selection becomes
    // one `id IN` gate before pagination, so total, excludedCount and the
    // category facets count the same unique products.
    let attributes: PublicCatalogAttributeFacet[] | undefined;
    if (sources) {
      const vocabulary = await readEditorialPublicFacetVocabularyV2(
        this.prisma,
      );
      const selection = toFacetSelection(params.filters.attributeFacets);
      const unknown = unknownFacetSelection(selection, vocabulary.definitions);
      if (unknown !== null) throw new AttributeFacetNotAvailableError(unknown);

      const unfiltered = baseOf(gatesAnd);
      const facetSelect = {
        id: true,
        hasVariants: true,
        variants: { where: publicVariant, select: { id: true } },
      } as const;
      const [eligibleRows, baseRows] = await Promise.all([
        client.product.findMany({
          where: eligibleOf(unfiltered),
          select: facetSelect,
        }),
        selection.size > 0
          ? client.product.findMany({ where: unfiltered, select: facetSelect })
          : Promise.resolve([]),
      ]);
      const candidateOf = (row: (typeof eligibleRows)[number]) => {
        const source = sources.get(row.id);
        const values = source
          ? facetValuesBySubjectV2(source, vocabulary)
          : () => new Map<string, ReadonlySet<string>>();
        return {
          id: row.id,
          subjects: row.hasVariants
            ? row.variants.map((v) => values(v.id))
            : [values(null)],
        } satisfies FacetCandidate;
      };
      attributes = countFacets(
        eligibleRows.map(candidateOf),
        selection,
        vocabulary.definitions,
      );
      if (selection.size > 0)
        gatesAnd.push({
          id: { in: matchFacetSelection(baseRows.map(candidateOf), selection) },
        });
    }
    const baseWhere = baseOf(gatesAnd);
    const eligibleWhere = eligibleOf(baseWhere);

    const [eligibleTotal, baseTotal, facetGroups] = await Promise.all([
      client.product.count({ where: eligibleWhere }),
      client.product.count({ where: baseWhere }),
      client.product.groupBy({
        by: ['categoryId'],
        where: eligibleWhere,
        _count: { id: true },
      }),
    ]);

    // Public catalog v0 S1 — price sorts order ALL eligible products in SQL by
    // the card's «desde» price; the page is then loaded by id in that order.
    // Other sorts keep the Prisma createdAt order and paging.
    const priceSort =
      params.filters.sort === 'price_asc' ||
      params.filters.sort === 'price_desc'
        ? params.filters.sort
        : null;
    const pageIds = priceSort
      ? await this.orderedPriceSortPageIds({
          tenantId,
          globalPriceListId,
          sort: priceSort,
          eligibleIds: (
            await client.product.findMany({
              where: eligibleWhere,
              select: { id: true },
            })
          ).map((row) => row.id),
          scope,
          skip: (params.filters.page - 1) * params.filters.limit,
          take: params.filters.limit,
        })
      : null;

    const loaded = await client.product.findMany({
      where: pageIds
        ? { AND: [eligibleWhere, { id: { in: pageIds } }] }
        : eligibleWhere,
      ...(pageIds
        ? {}
        : {
            orderBy: this.resolveOrderBy(params.filters.sort),
            skip: (params.filters.page - 1) * params.filters.limit,
            take: params.filters.limit,
          }),
      include: {
        category: { select: { id: true, name: true } },
        brand: { select: { name: true } },
        images: {
          where: { variantId: null },
          orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }],
          take: 1,
          select: { url: true },
        },
        priceLists: {
          where: priceListWhere,
          select: { priceCents: true },
          take: 1,
        },
        variants: {
          where: publicVariant,
          select: {
            id: true,
            name: true,
            option: true,
            value: true,
            quantity: true,
            minQuantity: true,
            catalogPublishMode: true,
            variantPrices: {
              where: variantPriceWhere,
              select: { priceCents: true },
              take: 1,
            },
          },
        },
        ...(scope ? PUBLISHED_DOCUMENT_INCLUDE : {}),
      },
    });

    // SAFETY: The include shape above matches ProductWithIncludes; this bridges Prisma's conditional query inference.
    const items = await this.withInheritedVariantPrices(
      loaded as unknown as ProductWithIncludes[],
      false,
      tenantId,
    );
    const sorted = pageIds
      ? this.inOrderOf(items, pageIds)
      : this.sortByPriceIfNeeded(items, params.filters.sort);

    const participating = this.withStockPresentationParticipants(sorted);
    const projected = scope
      ? await this.withEditorial(participating, invalid)
      : participating;
    this.warnInvalidPublished(invalid);
    return {
      items: projected,
      total: eligibleTotal,
      excludedCount: baseTotal - eligibleTotal,
      categories: await this.toCategoryFacets(facetGroups),
      ...(attributes ? { attributes } : {}),
    };
  }

  /**
   * Public catalog v0 S1 — one page of eligible product ids ordered by the
   * card's «desde» price in the selected context, over ALL eligible products.
   *
   * «Desde» mirrors `computeFromPrice`: for a variant product the cheapest
   * positive selected-list price among its public (non-OFF, and covered when
   * editorial-scoped) variants, else the product price; hidden-price and
   * prescription products sort last in both directions (their price is never
   * public); ties break by name, then id. Raw SQL does not pass through the
   * tenant-scoped client, so every table repeats `tenantId` explicitly, and
   * the ids come from the same eligibility `where` as the page itself.
   */
  private async orderedPriceSortPageIds(input: {
    tenantId: string;
    globalPriceListId: string;
    sort: 'price_asc' | 'price_desc';
    eligibleIds: string[];
    scope: EditorialScope | null;
    skip: number;
    take: number;
  }): Promise<string[]> {
    if (input.eligibleIds.length === 0) return [];
    const { tenantId, globalPriceListId, scope } = input;
    const variantScope = scope
      ? Prisma.sql`AND (v."productId" = ANY(${scope.unrecordedProductIds}::text[]) OR v."id" = ANY(${scope.coveredVariantIds}::text[]))`
      : Prisma.empty;
    const direction =
      input.sort === 'price_asc' ? Prisma.sql`ASC` : Prisma.sql`DESC`;
    const rows = await this.prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT p."id"
      FROM "products" p
      LEFT JOIN "price_lists" pl
        ON pl."productId" = p."id"
       AND pl."tenantId" = ${tenantId}
       AND pl."globalPriceListId" = ${globalPriceListId}
       AND pl."priceCents" > 0
      LEFT JOIN (
        -- D15 — per public variant: its own positive selected price, else
        -- the product's selected price when the variant has no own price
        -- (no positive default-list price); MIN ignores the rest.
        SELECT v."productId",
               MIN(COALESCE(own."priceCents", CASE WHEN NOT EXISTS (
                 SELECT 1
                 FROM "variant_prices" dvp
                 JOIN "price_lists" dpl
                   ON dpl."id" = dvp."priceListId"
                  AND dpl."tenantId" = ${tenantId}
                 JOIN "global_price_lists" dg
                   ON dg."id" = dpl."globalPriceListId"
                  AND dg."isDefault" = true
                 WHERE dvp."variantId" = v."id"
                   AND dvp."tenantId" = ${tenantId}
                   AND dvp."priceCents" > 0
               ) THEN ppl."priceCents" END)) AS "minCents"
        FROM "variants" v
        LEFT JOIN LATERAL (
          SELECT vp."priceCents"
          FROM "variant_prices" vp
          JOIN "price_lists" vpl
            ON vpl."id" = vp."priceListId"
           AND vpl."tenantId" = ${tenantId}
           AND vpl."globalPriceListId" = ${globalPriceListId}
          WHERE vp."variantId" = v."id"
            AND vp."tenantId" = ${tenantId}
            AND vp."priceCents" > 0
          LIMIT 1
        ) own ON true
        LEFT JOIN "price_lists" ppl
          ON ppl."productId" = v."productId"
         AND ppl."tenantId" = ${tenantId}
         AND ppl."globalPriceListId" = ${globalPriceListId}
         AND ppl."priceCents" > 0
        WHERE v."tenantId" = ${tenantId}
          AND v."catalogPublishMode" <> 'OFF'
          ${variantScope}
        GROUP BY v."productId"
      ) vmin ON vmin."productId" = p."id" AND p."hasVariants"
      WHERE p."tenantId" = ${tenantId}
        AND p."id" = ANY(${input.eligibleIds}::text[])
      ORDER BY
        (p."hidePriceInOnlineCatalog" OR p."requiresPrescription") ASC,
        CASE
          WHEN p."hidePriceInOnlineCatalog" OR p."requiresPrescription" THEN NULL
          ELSE COALESCE(vmin."minCents", pl."priceCents")
        END ${direction} NULLS LAST,
        p."name" ASC,
        p."id" ASC
      LIMIT ${input.take} OFFSET ${input.skip}
    `);
    return rows.map((row) => row.id);
  }

  /** Reorders loaded rows to the order of `ids` (unknown ids are dropped). */
  private inOrderOf<T extends { id: string }>(items: T[], ids: string[]): T[] {
    const byId = new Map(items.map((item) => [item.id, item]));
    return ids.flatMap((id) => {
      const item = byId.get(id);
      return item ? [item] : [];
    });
  }

  /**
   * F3.WU9 slice 8 — attaches the internal
   * `stockPresentationParticipants` snapshot to each list item: one row
   * per same-tenant non-OFF variant returned by the publication-gated
   * query, captured BEFORE selected-price display eligibility can remove
   * rows — unpriced, zero-priced, and context-less variants all
   * participate. Each participant carries only `quantity` and
   * `minQuantity`; non-variant products carry an empty collection.
   * Internal only: never consumed by the public mapper/controller/use
   * case/DTO, never a fallback to product `quantity`/`minQuantity`, and
   * never a public `stockPresentation` activation.
   */
  private withStockPresentationParticipants(
    items: ProductWithIncludes[],
  ): PublicProductListProjection[] {
    return items.map((product) => ({
      ...product,
      stockPresentationParticipants: product.hasVariants
        ? product.variants.map((v) => ({
            quantity: v.quantity,
            minQuantity: v.minQuantity,
          }))
        : [],
    }));
  }

  /**
   * F2.WU6 slice 4a — optional, unactivated exact-context public detail.
   * Independent of the active `findProductById`: one `findFirst` collapses
   * every miss into the same null — param/context tenant mismatch, wrong
   * tenant, unpublished, excluded, SERVICE, all-OFF, allowlist mismatch,
   * missing/zero selected price, failed variant BOTH. Hidden/prescription
   * precedence bypasses allowlist and positive-price eligibility only;
   * same-tenant survivorship still applies. Only exact selected-context
   * positive prices project — no fallback; no production caller.
   */
  async getPublicProductDetail(params: {
    tenantId: string;
    productId: string;
    context: ResolvedPublicCatalogContext;
  }): Promise<PublicProductDetailProjection | null> {
    if (params.tenantId !== params.context.tenantId) return null;

    const client = this.tenantPrisma.getClient();
    const { tenantId, productId } = params;
    const { globalPriceListId } = params.context;

    // P4 S2/S5 — with the switch on, no Published version is a generic miss
    // and only covered subjects survive, exactly like the list.
    // A Published row that is not document shape V2 is the same miss.
    let coverage: PublishedCoverageV2 | undefined;
    const invalid = new Set<string>();
    if (params.context.requiresPublishedEditorial) {
      coverage = (
        await readEditorialPublishedCoverageV2(
          this.prisma,
          tenantId,
          [productId],
          { onInvalid: (ids) => ids.forEach((id) => invalid.add(id)) },
        )
      ).get(productId);
      if (!coverage) {
        this.warnInvalidPublished(invalid);
        return null;
      }
    }
    const scope = coverage
      ? editorialScope(new Map([[productId, coverage]]))
      : null;
    const publicVariant = publicVariantWhere(tenantId, scope);

    // F2 exact-context only: selected global list, positive prices, no
    // default/alternate-list fallback.
    const priceListWhere: Prisma.PriceListWhereInput = {
      tenantId,
      globalPriceListId,
      priceCents: { gt: 0 },
    };
    const variantPriceWhere: Prisma.VariantPriceWhereInput = {
      tenantId,
      priceList: { tenantId, globalPriceListId },
      priceCents: { gt: 0 },
    };

    const product = await client.product.findFirst({
      where: {
        id: productId,
        tenantId,
        includeInOnlineCatalog: true,
        // audit-fixes PRODUCTOS-08 — archived products leave the store.
        archivedAt: null,
        type: 'PRODUCT',
        AND: [
          // Same-tenant publication survivorship (never bypassed).
          {
            OR: [{ hasVariants: false }, { variants: { some: publicVariant } }],
          },
          ...(scope ? [scope.products] : []),
          {
            OR: [
              // Hidden-price precedence: bypass allowlist and price gates;
              // the projection never exposes alternate numeric rows.
              {
                OR: [
                  { hidePriceInOnlineCatalog: true },
                  { requiresPrescription: true },
                ],
              },
              {
                AND: [
                  { hidePriceInOnlineCatalog: false },
                  { requiresPrescription: false },
                  // Allowlist support: zero same-tenant rows = all
                  // contexts; non-empty requires the selected list.
                  {
                    OR: [
                      { catalogPriceLists: { none: { tenantId } } },
                      {
                        catalogPriceLists: {
                          some: { tenantId, globalPriceListId },
                        },
                      },
                    ],
                  },
                  // Positive-price eligibility per product shape —
                  // variants require BOTH positive selected prices.
                  {
                    OR: [
                      {
                        hasVariants: false,
                        priceLists: { some: priceListWhere },
                      },
                      {
                        hasVariants: true,
                        priceLists: { some: priceListWhere },
                        variants: {
                          some: {
                            ...publicVariant,
                            // D15 — priced in the list, or inheriting.
                            ...variantInheritsOrIsPriced(
                              tenantId,
                              variantPriceWhere,
                            ),
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      include: {
        category: { select: { id: true, name: true } },
        brand: { select: { name: true } },
        images: {
          where: { variantId: null },
          orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }],
          select: { id: true, url: true, isMain: true },
        },
        priceLists: {
          where: priceListWhere,
          select: { priceCents: true },
          take: 1,
        },
        // multi-axis-variants T3 (S6).
        axes: PRODUCT_AXES_SELECT,
        variants: {
          where: publicVariant,
          include: {
            optionValues: VARIANT_OPTION_VALUES_SELECT,
            images: {
              orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }],
              take: 1,
              select: { url: true },
            },
            variantPrices: {
              where: variantPriceWhere,
              select: { priceCents: true },
              take: 1,
            },
          },
        },
        ...(scope ? PUBLISHED_DOCUMENT_INCLUDE : {}),
      },
    });

    if (!product) return null;
    // Defensive boundary, like the mapper's OFF filter: never an uncovered subject.
    if (coverage)
      product.variants = product.variants.filter((v) =>
        coversPublishedSubjectV2(coverage, v.id),
      );

    // F3.WU9 slice 4 — independent participant snapshot from every
    // same-tenant non-OFF variant returned by the publication-gated
    // query above, captured BEFORE the selected-price display filtering
    // below. Only quantity/minQuantity project; non-variant products
    // carry an empty collection. Internal only — never consumed by the
    // public mapper/controller/use case/DTO.
    const stockPresentationParticipants = product.hasVariants
      ? product.variants.map((v) => ({
          quantity: v.quantity,
          minQuantity: v.minQuantity,
        }))
      : [];

    // D15 — a variant without its own price shows the product price.
    await this.withInheritedVariantPrices([product], false, tenantId);

    // Hidden/prescription precedence: zero numeric rows; visible
    // products project only variants priced in the selected context.
    if (product.hidePriceInOnlineCatalog || product.requiresPrescription) {
      product.priceLists = [];
      product.variants.forEach((v) => {
        v.variantPrices = [];
      });
    } else {
      product.variants = product.variants.filter(
        (v) => v.variantPrices.length > 0,
      );
    }

    const projection = { ...product, stockPresentationParticipants };
    if (!scope)
      // SAFETY: The include shape above matches ProductDetailWithIncludes; this bridges Prisma's conditional query inference.
      return projection as unknown as PublicProductDetailProjection;
    const [projected] = await this.withEditorial([projection], invalid);
    this.warnInvalidPublished(invalid);
    // SAFETY: as above; an unreadable Published document is a generic miss.
    return (projected ??
      null) as unknown as PublicProductDetailProjection | null;
  }

  /**
   * P4 S3 — replaces the raw `editorialState` include with the public
   * projection of each Published document (title, description, FACET/DETAIL
   * attributes with vocabulary labels). The raw document never leaves the
   * repository. A Published document that vanished after coverage was read
   * (a concurrent unpublish) counts as not published and the item is dropped;
   * one that is not document shape V2 is dropped too and its id added to
   * `invalid` (the SQL readers already exclude the common case, so this only
   * meets deeper breaches).
   */
  private async withEditorial<T extends object>(
    items: T[],
    invalid: Set<string>,
  ): Promise<
    (Omit<T, 'editorialState'> & { editorial: PublicEditorialProjectionV2 })[]
  > {
    const documents = items.map((item) => {
      const state = (
        item as { editorialState?: { publishedDocument: unknown } | null }
      ).editorialState;
      return state?.publishedDocument ?? null;
    });
    const families = new Set(
      documents.flatMap((document) => {
        if (document === null) return [];
        const family = (document as { familyCode?: unknown }).familyCode;
        return typeof family === 'string' ? [family] : [];
      }),
    );
    const vocabulary = await readEditorialPublicVocabularyV2(this.prisma, [
      ...families,
    ]);
    return items.flatMap((item, i) => {
      if (documents[i] === null) return [];
      let editorial: PublicEditorialProjectionV2;
      try {
        editorial = projectPublishedEditorialV2(documents[i], vocabulary);
      } catch (error) {
        if (!(error instanceof EditorialDocumentShapeError)) throw error;
        invalid.add((item as { id: string }).id);
        return [];
      }
      const rest: T & { editorialState?: unknown } = { ...item };
      delete rest.editorialState;
      return [{ ...(rest as Omit<T, 'editorialState'>), editorial }];
    });
  }

  /** One warning per request; product ids only, never document contents. */
  private warnInvalidPublished(invalid: ReadonlySet<string>): void {
    if (invalid.size === 0) return;
    this.logger.warn(
      `Published editorial not readable as document shape V2, treated as not published: ${[...invalid].sort().join(', ')}`,
    );
  }

  /**
   * F2.WU7 slice 1 — optional, unactivated exact-context cart bulk-load.
   * One `product.findMany` projects the requested products, their requested
   * variants, same-tenant allowlist rows, and exact selected-context
   * positive price projections, with no publication/stock/price decision
   * applied here: excluded/SERVICE products and requested OFF variants are
   * retained so later application reconciliation classifies them.
   * Tenant/context mismatch returns no candidates without issuing the
   * database query. No write delegate and no default-list fallback exists.
   */
  async findPublicCartCandidates(params: {
    tenantId: string;
    context: ResolvedPublicCatalogContext;
    productIds: string[];
    variantIds: string[];
  }): Promise<PublicCartCandidate[]> {
    if (params.tenantId !== params.context.tenantId) return [];

    const client = this.tenantPrisma.getClient();
    const { tenantId } = params;
    const { globalPriceListId } = params.context;

    // F2 exact-context only: selected global list, positive prices, no
    // default/alternate-list fallback anywhere in the query. Every nested
    // predicate repeats same-tenant ownership so a mutation cannot widen
    // disclosure.
    const rows = await client.product.findMany({
      where: { tenantId, id: { in: params.productIds } },
      select: {
        id: true,
        name: true,
        type: true,
        includeInOnlineCatalog: true,
        // audit-fixes PRODUCTOS-08 — folded into `includeInOnlineCatalog`.
        archivedAt: true,
        hasVariants: true,
        useStock: true,
        quantity: true,
        minQuantity: true,
        hidePriceInOnlineCatalog: true,
        requiresPrescription: true,
        // bulk-selling / T3 (S8): kg quantities and scaled line totals.
        unit: true,
        soldInBulk: true,
        quantityScale: true,
        images: {
          where: { isMain: true, variantId: null },
          take: 1,
          select: { url: true },
        },
        // Allowlist rows: zero rows = all contexts; non-empty is classified
        // by the application against the selected context.
        catalogPriceLists: {
          where: { tenantId },
          select: { globalPriceListId: true },
        },
        priceLists: {
          where: { tenantId, globalPriceListId, priceCents: { gt: 0 } },
          select: { priceCents: true },
          take: 1,
        },
        // Requested variants only: an empty variantIds list loads nothing.
        // OFF modes are retained for later application classification.
        variants: {
          where: { tenantId, id: { in: params.variantIds } },
          select: {
            id: true,
            name: true,
            catalogPublishMode: true,
            quantity: true,
            minQuantity: true,
            variantPrices: {
              where: {
                tenantId,
                priceList: { tenantId, globalPriceListId },
                priceCents: { gt: 0 },
              },
              select: { priceCents: true },
              take: 1,
            },
          },
        },
      },
    });

    // SAFETY: The select shape above matches PublicCartCandidate; this bridges Prisma's conditional query inference.
    // D15 — a requested variant without its own price is priced like its
    // product (the product row above is the selected positive price).
    // audit-fixes PRODUCTOS-08 — an archived product is out of the store:
    // the cart validation sees it exactly like `includeInOnlineCatalog =
    // false` (the column itself never leaves this adapter).
    const visibleRows = rows.map(({ archivedAt, ...row }) => ({
      ...row,
      includeInOnlineCatalog: row.includeInOnlineCatalog && archivedAt == null,
    }));
    const candidates = await this.withInheritedVariantPrices(
      visibleRows as unknown as PublicCartCandidate[],
      false,
      tenantId,
    );
    if (!params.context.requiresPublishedEditorial) return candidates;
    // P4 S2/S5 — the application classifies against the current coverage.
    const invalid = new Set<string>();
    const coverage = await readEditorialPublishedCoverageV2(
      this.prisma,
      tenantId,
      candidates.map((c) => c.id),
      { onInvalid: (ids) => ids.forEach((id) => invalid.add(id)) },
    );
    this.warnInvalidPublished(invalid);
    return candidates.map((c) => ({
      ...c,
      publishedCoverage: coverage.get(c.id) ?? null,
    }));
  }

  async findCategoryFacets(params: {
    q?: string;
  }): Promise<PublicCatalogCategoryFacet[]> {
    const client = this.tenantPrisma.getClient();

    const where: Prisma.ProductWhereInput = {
      includeInOnlineCatalog: true,
      // audit-fixes PRODUCTOS-08 — archived products leave the store.
      archivedAt: null,
      type: 'PRODUCT',
      AND: [PUBLICATION_SURVIVORSHIP],
    };

    if (params.q) {
      where.OR = [
        { name: { contains: params.q, mode: 'insensitive' as const } },
        {
          brand: {
            name: {
              contains: params.q,
              mode: 'insensitive' as const,
            },
          },
        },
      ];
    }

    const facets = await client.product.groupBy({
      by: ['categoryId'],
      where,
      _count: { id: true },
    });

    return this.toCategoryFacets(facets);
  }

  /**
   * F2.WU6 slice 3 — maps grouped category rows to public facets with
   * names resolved from the global category table, name-ordered. Shared
   * by the legacy `findCategoryFacets` and the exact-context seam so
   * facet shapes never drift.
   */
  private async toCategoryFacets(
    groups: { categoryId: string | null; _count: { id: number } }[],
  ): Promise<PublicCatalogCategoryFacet[]> {
    const ids = groups
      .map((f) => f.categoryId)
      .filter((id): id is string => id != null);

    if (ids.length === 0) return [];

    const categories = await this.prisma.category.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });

    const names = new Map(categories.map((c) => [c.id, c.name]));

    return groups
      .flatMap((g) => {
        const name = g.categoryId == null ? undefined : names.get(g.categoryId);
        return g.categoryId != null && name != null
          ? [{ id: g.categoryId, name, count: g._count.id }]
          : [];
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async findProductById(
    productId: string,
    globalPriceListId?: string,
  ): Promise<ProductDetailWithIncludes | null> {
    const client = this.tenantPrisma.getClient();

    const { priceListWhere, variantPriceWhere } =
      this.resolvePriceFilters(globalPriceListId);

    const product = await client.product.findFirst({
      where: {
        id: productId,
        includeInOnlineCatalog: true,
        // audit-fixes PRODUCTOS-08 — archived products leave the store.
        archivedAt: null,
        type: 'PRODUCT',
        AND: [PUBLICATION_SURVIVORSHIP],
      },
      include: {
        category: { select: { id: true, name: true } },
        brand: { select: { name: true } },
        images: {
          where: { variantId: null },
          orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }],
          select: { id: true, url: true, isMain: true },
        },
        priceLists: {
          where: priceListWhere,
          select: { priceCents: true },
          take: 1,
        },
        // multi-axis-variants T3 (S6).
        axes: PRODUCT_AXES_SELECT,
        variants: {
          where: { catalogPublishMode: { not: 'OFF' } },
          // include carries every variant scalar — catalogPublishMode
          // included — so the mapper's defensive OFF filter (F1.WU5c2)
          // always sees the mode.
          include: {
            // multi-axis-variants T3 (S6).
            optionValues: VARIANT_OPTION_VALUES_SELECT,
            images: {
              orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }],
              take: 1,
              select: { url: true },
            },
            variantPrices: {
              where: variantPriceWhere,
              select: { priceCents: true },
              take: 1,
            },
          },
        },
      },
    });

    if (!product) return null;

    // D15 — a variant without its own price carries the product price.
    await this.withInheritedVariantPrices([product], !globalPriceListId);

    // SAFETY: The include shape above matches ProductDetailWithIncludes; this bridges Prisma's conditional query inference.
    return product as unknown as ProductDetailWithIncludes;
  }

  /**
   * audit-fixes-backend / D15 — fills `variantPrices` of each variant that
   * has no positive price in the selected list with the product's selected
   * positive price, unless the variant has its own price (a positive
   * default/PUBLICO price): such a variant keeps the exact-context rule.
   * `selectedIsDefaultList` (legacy default-list reads) means the selected
   * list already is the default one, so no extra read is needed; otherwise
   * ONE tenant-scoped read, and only when some variant could inherit.
   * OFF variants and hidden-price/prescription products never receive a
   * price (they expose none). Mutates and returns the given rows.
   */
  private async withInheritedVariantPrices<P extends InheritablePriceProduct>(
    products: P[],
    selectedIsDefaultList: boolean,
    tenantId?: string,
  ): Promise<P[]> {
    const inheritedPrice = (p: P): number =>
      p.hasVariants && !p.hidePriceInOnlineCatalog && !p.requiresPrescription
        ? (p.priceLists[0]?.priceCents ?? 0)
        : 0;
    const canInherit = (v: P['variants'][number]) =>
      v.catalogPublishMode !== 'OFF' &&
      (v.variantPrices[0]?.priceCents ?? 0) <= 0;
    const candidateIds = products.flatMap((p) =>
      inheritedPrice(p) > 0
        ? p.variants.filter(canInherit).map((v) => v.id)
        : [],
    );
    if (candidateIds.length === 0) return products;

    let withOwnPrice = new Set<string>();
    if (!selectedIsDefaultList) {
      const tenant = tenantId ? { tenantId } : {};
      const rows = await this.tenantPrisma.getClient().variantPrice.findMany({
        where: {
          ...tenant,
          variantId: { in: candidateIds },
          priceCents: { gt: 0 },
          priceList: { ...tenant, globalPriceList: { isDefault: true } },
        },
        select: { variantId: true },
      });
      withOwnPrice = new Set(rows.map((row) => row.variantId));
    }

    for (const p of products) {
      const price = inheritedPrice(p);
      if (price <= 0) continue;
      for (const v of p.variants) {
        if (canInherit(v) && !withOwnPrice.has(v.id)) {
          v.variantPrices = [{ priceCents: price }];
        }
      }
    }
    return products;
  }

  /** Shared include shape of the product list read (ProductWithIncludes). */
  private productListInclude(
    priceListWhere: Prisma.PriceListWhereInput,
    variantPriceWhere: Prisma.VariantPriceWhereInput,
  ) {
    return {
      category: { select: { id: true, name: true } },
      brand: { select: { name: true } },
      images: {
        where: { variantId: null },
        orderBy: [{ isMain: 'desc' }, { sortOrder: 'asc' }],
        take: 1,
        select: { url: true },
      },
      priceLists: {
        where: priceListWhere,
        select: { priceCents: true },
        take: 1,
      },
      variants: {
        where: { catalogPublishMode: { not: 'OFF' } },
        select: {
          id: true,
          name: true,
          option: true,
          value: true,
          quantity: true,
          minQuantity: true,
          // F1.WU5c2 — carried so the mapper can defensively filter OFF
          // variants for alternate/legacy callers.
          catalogPublishMode: true,
          // multi-axis-variants T3 (S6) — the chatbot lists `options`.
          optionValues: VARIANT_OPTION_VALUES_SELECT,
          variantPrices: {
            where: variantPriceWhere,
            select: { priceCents: true },
            take: 1,
          },
        },
      },
    } satisfies Prisma.ProductInclude;
  }

  /**
   * F1.WU5b — price filters for one execution. With a threaded resolved
   * tenant catalog-default ID only that list is selected; without one the
   * legacy global-default filter is preserved for pre-context callers.
   */
  private resolvePriceFilters(globalPriceListId?: string): {
    priceListWhere: Prisma.PriceListWhereInput;
    variantPriceWhere: Prisma.VariantPriceWhereInput;
  } {
    if (globalPriceListId) {
      return {
        priceListWhere: { globalPriceListId },
        variantPriceWhere: { priceList: { globalPriceListId } },
      };
    }

    return {
      priceListWhere: { globalPriceList: { isDefault: true } },
      variantPriceWhere: {
        priceList: { globalPriceList: { isDefault: true } },
      },
    };
  }

  private resolveOrderBy(
    sort: string,
  ): Prisma.ProductOrderByWithRelationInput[] {
    switch (sort) {
      case 'price_asc':
      case 'price_desc':
        // Price sort is done in application layer via sortByPriceIfNeeded()
        // because Prisma does not support orderBy on relation aggregate fields.
        // Use createdAt as stable DB-level ordering for deterministic pagination.
        return [{ createdAt: 'desc' }];
      case 'rating_desc':
      case 'relevance':
      case 'newest':
      default:
        return [{ createdAt: 'desc' }];
    }
  }

  /**
   * Post-sorts fetched products by their default price list priceCents.
   * Only applied for price_asc / price_desc sorts. Products without a price
   * list entry are placed last (asc) or first (desc).
   *
   * NOTE: This sorts within the current page only. For large catalogs with
   * thousands of products, accurate cross-page price sorting would require
   * raw SQL ORDER BY. Acceptable for v1 MVP with <10K products/tenant.
   */
  private sortByPriceIfNeeded(
    items: ProductWithIncludes[],
    sort: string,
  ): ProductWithIncludes[] {
    if (sort !== 'price_asc' && sort !== 'price_desc') return items;

    const getPrice = (p: ProductWithIncludes): number | null =>
      p.priceLists[0]?.priceCents ?? null;

    return [...items].sort((a, b) => {
      const priceA = getPrice(a);
      const priceB = getPrice(b);

      // Nulls last for asc, first for desc
      if (priceA == null && priceB == null) return 0;
      if (priceA == null) return sort === 'price_asc' ? 1 : -1;
      if (priceB == null) return sort === 'price_asc' ? -1 : 1;

      const diff = sort === 'price_asc' ? priceA - priceB : priceB - priceA;
      // Tiebreaker: name ascending
      if (diff === 0) return a.name.localeCompare(b.name);
      return diff;
    });
  }
}
