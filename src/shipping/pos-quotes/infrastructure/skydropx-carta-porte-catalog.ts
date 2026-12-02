/**
 * pos-orders-shipping / T4 (S5, Log L44) — Skydropx Carta Porte catalogs.
 *
 * Verified live against the sandbox (2026-12-02):
 *
 *   GET /api/v1/shipments/consignment_notes?page=&per_page=&consignment_note=&description=
 *     → { data: [{ consignment_note: "10121800",
 *                  description: "Alimento para perros y gatos" }],
 *         meta: { current_page, next_page, prev_page, total_pages, total_count } }
 *   GET /api/v1/shipments/packagings?page=&per_page=&code=&name=
 *     → { data: [{ code: "4G", name: "Caja de cartón" }], meta }
 *
 * `search` is ignored by both: the filters are `consignment_note` /
 * `description` and `code` / `name`. The product codes are SAT
 * c_ClaveProdServCP (also valid as Envíos Perros `satProductCode`).
 *
 * ASSUMPTION (not documented): the largest accepted `per_page`. 100 is
 * asked; `meta.next_page` is followed anyway, bounded by
 * `MAX_PACKAGING_PAGES` so a provider that never ends cannot loop.
 *
 * Errors are `ShippingProviderError`s without response bodies.
 */
import { Logger } from '@nestjs/common';
import {
  SkydropxError,
  type SkydropxRequester,
} from '../../quotes/infrastructure/skydropx/skydropx-http.client';
import { ShippingProviderError } from '../../providers/domain/shipping-provider';

export const SKYDROPX_CONSIGNMENT_NOTES_PATH =
  '/api/v1/shipments/consignment_notes';
export const SKYDROPX_PACKAGINGS_PATH = '/api/v1/shipments/packagings';
export const SKYDROPX_PACKAGINGS_PER_PAGE = 100;
const MAX_PACKAGING_PAGES = 20;

export interface CartaPorteProductCode {
  code: string;
  description: string;
}

export interface CartaPortePackaging {
  code: string;
  name: string;
}

/** Exactly one filter. */
export type ProductCodeQuery =
  | { consignmentNote: string; description?: never }
  | { description: string; consignmentNote?: never };

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

function page(body: unknown): {
  rows: Record<string, unknown>[];
  nextPage: number | null;
} {
  const record =
    typeof body === 'object' && body !== null
      ? (body as { data?: unknown; meta?: unknown })
      : {};
  if (!Array.isArray(record.data)) {
    throw new ShippingProviderError(
      'PROVIDER_ERROR',
      'Skydropx catalog answer has no data list',
      200,
    );
  }
  const meta =
    typeof record.meta === 'object' && record.meta !== null
      ? (record.meta as { next_page?: unknown })
      : {};
  const next = meta.next_page;
  return {
    rows: record.data.filter(
      (row): row is Record<string, unknown> =>
        typeof row === 'object' && row !== null,
    ),
    nextPage:
      typeof next === 'number' && Number.isSafeInteger(next) && next > 0
        ? next
        : null,
  };
}

function normalizeError(error: unknown, what: string): ShippingProviderError {
  if (error instanceof ShippingProviderError) return error;
  if (error instanceof SkydropxError) {
    if (error.status === 401 || error.status === 403) {
      return new ShippingProviderError(
        'PROVIDER_AUTH_FAILED',
        `Skydropx ${what} answered ${error.status}`,
        error.status,
      );
    }
    if (error.status === null && /deadline/i.test(error.message)) {
      return new ShippingProviderError(
        'PROVIDER_TIMEOUT',
        `Skydropx ${what} timed out`,
      );
    }
    return new ShippingProviderError(
      'PROVIDER_ERROR',
      `Skydropx ${what} failed`,
      error.status,
    );
  }
  if (
    error instanceof Error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  ) {
    return new ShippingProviderError(
      'PROVIDER_TIMEOUT',
      `Skydropx ${what} timed out`,
    );
  }
  return new ShippingProviderError('PROVIDER_ERROR', `Skydropx ${what} failed`);
}

export class SkydropxCartaPorteCatalog {
  private readonly logger = new Logger(SkydropxCartaPorteCatalog.name);

  constructor(
    private readonly http: SkydropxRequester,
    /** Bound of each catalog request. */
    private readonly timeoutMs: number,
  ) {}

  async productCodes(
    query: ProductCodeQuery,
    limit: number,
  ): Promise<CartaPorteProductCode[]> {
    const params = new URLSearchParams();
    if (query.consignmentNote !== undefined) {
      params.set('consignment_note', query.consignmentNote);
    } else {
      params.set('description', query.description);
    }
    params.set('page', '1');
    params.set('per_page', String(limit));
    const { rows } = await this.get(
      `${SKYDROPX_CONSIGNMENT_NOTES_PATH}?${params.toString()}`,
      'consignment notes',
    );
    const items: CartaPorteProductCode[] = [];
    for (const row of rows) {
      const code = text(row.consignment_note);
      const description = text(row.description);
      if (code && description) items.push({ code, description });
      if (items.length >= limit) break;
    }
    return items;
  }

  async packagings(): Promise<CartaPortePackaging[]> {
    const byCode = new Map<string, CartaPortePackaging>();
    let next: number | null = 1;
    let fetched = 0;
    while (next !== null && fetched < MAX_PACKAGING_PAGES) {
      const params = new URLSearchParams({
        page: String(next),
        per_page: String(SKYDROPX_PACKAGINGS_PER_PAGE),
      });
      const { rows, nextPage } = await this.get(
        `${SKYDROPX_PACKAGINGS_PATH}?${params.toString()}`,
        'packagings',
      );
      fetched += 1;
      for (const row of rows) {
        const code = text(row.code);
        const name = text(row.name);
        if (code && name && !byCode.has(code)) byCode.set(code, { code, name });
      }
      next = nextPage !== null && nextPage > next ? nextPage : null;
    }
    if (next !== null) {
      this.logger.warn(
        `Skydropx packagings stopped after ${MAX_PACKAGING_PAGES} pages`,
      );
    }
    return [...byCode.values()];
  }

  private async get(path: string, what: string) {
    let body: unknown;
    try {
      ({ body } = await this.http.request(
        'GET',
        path,
        undefined,
        undefined,
        this.timeoutMs,
      ));
    } catch (error) {
      throw normalizeError(error, what);
    }
    return page(body);
  }
}
