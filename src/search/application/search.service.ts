/**
 * global-search T2 — `GET /search` orchestration (S1–S4, S6–S8).
 *
 * - Scopes the caller cannot read are omitted (never an empty group, never a
 *   403): products→Product, customers→Customer, sales/orders→Sale,
 *   quotations→Quotation, shipments→Shipment.
 * - Every scope runs ONE ranked-hits statement (ids + rank + capped total)
 *   and ONE batched meta read for its page; scopes run in parallel.
 * - `exact` (S4): product/variant SKU or barcode (UPC-A ↔ EAN-13), a full
 *   `A-`/`C-` folio, a digits-only folio when exactly one sale/quotation has
 *   that running number, or a tracking number — in that priority, only from
 *   scopes the caller requested and may read, and only when unique.
 */
import { Injectable } from '@nestjs/common';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  buildSearchTerm,
  folioDigitsSuffix,
  fullFolio,
  normalizeQuery,
  type SearchTerm,
} from '../domain/search-text';
import {
  SCOPE_SUBJECT,
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
  SEARCH_SCOPES,
  toGroup,
  type SearchItem,
  type SearchResponse,
  type SearchScope,
  type ScopeResult,
} from '../domain/search.types';
import { CustomerSearchReader } from '../infrastructure/customer-search.reader';
import { ProductSearchReader } from '../infrastructure/product-search.reader';
import { QuotationSearchReader } from '../infrastructure/quotation-search.reader';
import {
  SaleSearchReader,
  saleKindOf,
} from '../infrastructure/sale-search.reader';
import { ShipmentSearchReader } from '../infrastructure/shipment-search.reader';

export interface SearchInput {
  q: string;
  scopes?: SearchScope[];
  limit?: number;
}

/** Requested scopes (default all, canonical order) the caller may read. */
export function allowedScopes(
  requested: SearchScope[] | undefined,
  ability: Pick<AppAbility, 'can'>,
): SearchScope[] {
  const wanted = new Set(
    requested && requested.length > 0 ? requested : SEARCH_SCOPES,
  );
  return SEARCH_SCOPES.filter(
    (scope) => wanted.has(scope) && ability.can('read', SCOPE_SUBJECT[scope]),
  );
}

type ExactResult = SearchResponse['exact'];

@Injectable()
export class SearchService {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly products: ProductSearchReader,
    private readonly customers: CustomerSearchReader,
    private readonly sales: SaleSearchReader,
    private readonly quotations: QuotationSearchReader,
    private readonly shipments: ShipmentSearchReader,
  ) {}

  async search(
    input: SearchInput,
    ability: AppAbility,
  ): Promise<SearchResponse> {
    const scopes = allowedScopes(input.scopes, ability);
    const limit = Math.min(
      Math.max(input.limit ?? SEARCH_LIMIT_DEFAULT, 1),
      SEARCH_LIMIT_MAX,
    );
    const raw = normalizeQuery(input.q);
    if (raw.length === 0 || scopes.length === 0) {
      return {
        groups: scopes.map((scope) => toGroup(scope, { total: 0, items: [] })),
        exact: null,
      };
    }
    const tenantId = this.requireTenantId();
    const term = buildSearchTerm(raw);
    const [results, exact] = await Promise.all([
      Promise.all(
        scopes.map((scope) =>
          this.runScope(scope, tenantId, term, limit, ability),
        ),
      ),
      this.resolveExact(tenantId, raw, scopes),
    ]);
    return {
      groups: scopes.map((scope, i) => toGroup(scope, results[i])),
      exact,
    };
  }

  private requireTenantId(): string {
    const tenantId = this.tenantPrisma.getTenantId();
    if (!tenantId) {
      throw new BusinessRuleViolationError(
        'TENANT_CONTEXT_REQUIRED',
        'TENANT_CONTEXT_REQUIRED',
      );
    }
    return tenantId;
  }

  private async runScope(
    scope: SearchScope,
    tenantId: string,
    term: SearchTerm,
    limit: number,
    ability: AppAbility,
  ): Promise<ScopeResult> {
    switch (scope) {
      case 'products': {
        const { hits, total } = await this.products.hits(tenantId, term, limit);
        return { total, items: await this.products.items(hits) };
      }
      case 'customers': {
        const canReadPhone = ability.can('read', 'CustomerPhone');
        const { hits, total } = await this.customers.hits(
          tenantId,
          term,
          limit,
          { canReadPhone },
        );
        return {
          total,
          items: await this.customers.items(hits, term, ability),
        };
      }
      case 'sales':
      case 'orders': {
        const { hits, total } = await this.sales.hits(
          tenantId,
          term,
          limit,
          scope,
        );
        return { total, items: await this.sales.items(hits) };
      }
      case 'quotations': {
        const { hits, total } = await this.quotations.hits(
          tenantId,
          term,
          limit,
        );
        return { total, items: await this.quotations.items(hits) };
      }
      case 'shipments': {
        const { hits, total } = await this.shipments.hits(
          tenantId,
          term,
          limit,
        );
        return { total, items: await this.shipments.items(hits) };
      }
    }
  }

  /**
   * S4 — the candidate lookups run in parallel (each an indexed probe of at
   * most 2 rows); the first unique one in priority order wins and only that
   * one is loaded as a full item.
   */
  private async resolveExact(
    tenantId: string,
    raw: string,
    scopes: SearchScope[],
  ): Promise<ExactResult> {
    const has = (scope: SearchScope) => scopes.includes(scope);
    const saleScopes = (['sales', 'orders'] as const).filter(has);
    const folio = fullFolio(raw);
    const suffix = folioDigitsSuffix(raw);
    const wantsSaleFolio = saleScopes.length > 0;

    const [
      product,
      saleFolio,
      quotationFolio,
      saleSuffix,
      quoteSuffix,
      tracking,
    ] = await Promise.all([
      has('products') ? this.products.exact(tenantId, raw) : null,
      wantsSaleFolio && folio?.prefix === 'A'
        ? this.sales.byFolio([folio.folio])
        : [],
      has('quotations') && folio?.prefix === 'C'
        ? this.quotations.byFolio(folio.folio)
        : [],
      wantsSaleFolio && suffix
        ? this.sales.byFolioSuffix(suffix, saleScopes)
        : [],
      has('quotations') && suffix ? this.quotations.byFolioSuffix(suffix) : [],
      has('shipments') || has('orders') ? this.shipments.byTracking(raw) : [],
    ]);

    if (product) {
      const [item] = await this.products.items([product]);
      if (item) return { scope: 'products', item };
    }

    const saleExact = async (
      rows: Array<{ id: string; deliveryMethod: string | null }>,
    ): Promise<ExactResult> => {
      if (rows.length !== 1) return null;
      const kind = saleKindOf(rows[0]);
      if (!has(kind)) return null;
      return this.firstItem(kind, this.sales.items([{ id: rows[0].id }]));
    };

    if (folio?.prefix === 'A') return saleExact(saleFolio);
    if (folio?.prefix === 'C') {
      return quotationFolio.length === 1
        ? this.firstItem(
            'quotations',
            this.quotations.items([{ id: quotationFolio[0].id }]),
          )
        : null;
    }

    if (suffix) {
      const sales = saleSuffix.filter((row) => has(saleKindOf(row)));
      if (sales.length + quoteSuffix.length === 1) {
        if (sales.length === 1) return saleExact(sales);
        return this.firstItem(
          'quotations',
          this.quotations.items([{ id: quoteSuffix[0].id }]),
        );
      }
    }

    if (tracking.length === 1) {
      if (has('shipments')) {
        return this.firstItem(
          'shipments',
          this.shipments.items([{ id: tracking[0].id }]),
        );
      }
      // `orders` only: the sale behind the shipment, when it is an order.
      const [sale] = await this.sales.items([{ id: tracking[0].saleId }]);
      if (
        sale &&
        sale.meta.status !== 'DRAFT' &&
        'deliveryMethod' in sale.meta &&
        sale.meta.deliveryMethod
      ) {
        return {
          scope: 'orders',
          item: {
            ...sale,
            match: { field: 'trackingNumber', value: raw.trim() },
          },
        };
      }
    }
    return null;
  }

  private async firstItem(
    scope: SearchScope,
    items: Promise<SearchItem[]>,
  ): Promise<ExactResult> {
    const [item] = await items;
    return item ? { scope, item } : null;
  }
}
