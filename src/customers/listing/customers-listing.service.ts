import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  overdueCutoff,
} from './customer-sales-metrics.sql';
import {
  CUSTOMERS_LISTING_READER,
  CUSTOMER_LISTING_FILTER_KEYS,
  type CustomerListingFilters,
  type CustomersListingOptionsResponse,
  type CustomersListingReadInput,
  type CustomersListingReader,
  type CustomersListingResponse,
} from './customer-listing.types';
import type { CustomersListingOptionsQueryDto } from './customers-listing-options-query.dto';
import type { CustomersListingQueryDto } from './customers-listing-query.dto';
import { assertListingParamsPermitted } from './customers-listing.permissions';

/** Clock seam (`() => Date`); absent → system clock. Tests inject a fixed one. */
export const CUSTOMERS_LISTING_CLOCK = Symbol('CUSTOMERS_LISTING_CLOCK');

/** The slice of the CASL ability the listing needs (`request.ability`). */
export interface ListingAbility {
  can(action: string, subject: string): boolean;
}

/**
 * customers-listing / T1 — `GET /customers/listing`
 * (`docs/proposals/customers-list-contract.md` §2, §3, §10.1).
 */
@Injectable()
export class CustomersListingService {
  constructor(
    @Inject(CUSTOMERS_LISTING_READER)
    private readonly reader: CustomersListingReader,
    private readonly config: ConfigService,
    @Optional()
    @Inject(CUSTOMERS_LISTING_CLOCK)
    private readonly clock?: () => Date,
  ) {}

  async list(
    query: CustomersListingQueryDto,
    ability: ListingAbility,
  ): Promise<CustomersListingResponse> {
    // §10.1: read:Customer is the route guard; read:Sale decides the data.
    const canReadSale = ability.can('read', 'Sale');
    assertListingParamsPermitted(
      query as unknown as Record<string, unknown>,
      canReadSale,
    );

    // customer-credit / T1 (S3): the credit block (debt included) needs
    // read:Sale or read:CustomerCredit; the latter never unlocks the metrics.
    const canReadCredit = canReadSale || ability.can('read', 'CustomerCredit');

    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const input: CustomersListingReadInput = {
      filters: toFilters(query),
      sortBy: query.sortBy ?? 'createdAt',
      sortOrder: query.sortOrder ?? 'desc',
      page,
      limit,
      // §2.1: the cut-off is computed once per request, as GET /sales does.
      metrics: canReadSale
        ? {
            overdueBefore: overdueCutoff(this.now(), this.timeZone()),
            timeZone: this.timeZone(),
          }
        : null,
      ...(canReadCredit
        ? {
            credit: {
              overdueBefore: overdueCutoff(this.now(), this.timeZone()),
            },
          }
        : {}),
    };

    // §12.2: the page and the totals are two statements, run in parallel.
    const [data, filterSummary] = await Promise.all([
      this.reader.findPage(input),
      this.reader.summarize(input),
    ]);
    const total = filterSummary.count;
    return {
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
      filterSummary,
    };
  }

  /**
   * Contract §5 — distinct values with counts for a selector. `read:Customer`
   * (route guard) is enough: no sales data is read.
   */
  async options(
    query: CustomersListingOptionsQueryDto,
  ): Promise<CustomersListingOptionsResponse> {
    const q = typeof query.q === 'string' ? query.q.trim() : '';
    const data = await this.reader.listOptions({
      field: query.field,
      q: q === '' ? undefined : q,
      limit: query.limit ?? 50,
    });
    return { field: query.field, data };
  }

  private now(): Date {
    return this.clock ? this.clock() : new Date();
  }

  /** `PROMOTIONS_BUSINESS_TIMEZONE`, default Mexico City (as GET /sales). */
  private timeZone(): string {
    return (
      this.config.get<string>('PROMOTIONS_BUSINESS_TIMEZONE') ??
      DEFAULT_BUSINESS_TIMEZONE
    );
  }
}

/**
 * The defined §4 params of the query, typed for the reader. Empty CSV lists
 * (`?city=`) are no filter and are dropped.
 */
function toFilters(query: CustomersListingQueryDto): CustomerListingFilters {
  const source = query as unknown as Record<string, unknown>;
  const filters: Record<string, unknown> = {};
  for (const key of CUSTOMER_LISTING_FILTER_KEYS) {
    const value = source[key];
    if (value === undefined) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    filters[key] = value;
  }
  return filters as CustomerListingFilters;
}
