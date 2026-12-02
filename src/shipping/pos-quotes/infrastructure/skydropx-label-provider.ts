/**
 * pos-orders-shipping / T2 (S3, S3b, contract §2.2, §6) — Skydropx behind
 * the POS `ShippingLabelProvider` port (quote only for now).
 *
 * Reuses the bot adapter's quotation flow as is (`POST /api/v1/quotations`,
 * poll `GET /api/v1/quotations/:id` until complete, the same rate mapping and
 * the same HTTP client with its token cache and 2 req/s limiter) but keeps
 * EVERY priced rate instead of the cheapest (owner D1). The polling stops as
 * soon as the signal aborts (client disconnect, S3b).
 *
 * ASSUMPTIONS (to confirm in sandbox): the PRO quotation answer documents no
 * per-rate insurance price — protection is a post-purchase call
 * (`POST /api/v1/shipments/{id}/protect`) — so `insuranceCostCents` is null
 * and the declared value is not sent; pickup is assumed available for every
 * rate (Skydropx `POST /api/v1/pickups`), with no documented windows; a rate
 * without id cannot be bought later and is dropped.
 */
import type {
  ProviderQuoteRequest,
  ProviderRate,
  ShippingLabelProvider,
} from '../domain/shipping-label-provider.port';
import {
  type SkydropxClock,
  type SkydropxRequester,
  type SkydropxResponse,
  systemClock,
} from '../../quotes/infrastructure/skydropx/skydropx-http.client';
import {
  SkydropxShippingCarrier,
  type SkydropxQuoteSettings,
} from '../../quotes/infrastructure/skydropx/skydropx-shipping-carrier';

const PREFIX = 'Skydropx/';
const QUOTATIONS_PATH = '/api/v1/quotations';

/** Passes every call through and remembers the created quotation id. */
class QuotationIdRecorder implements SkydropxRequester {
  quotationId: string | null = null;

  constructor(private readonly http: SkydropxRequester) {}

  async request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<SkydropxResponse> {
    const response = await this.http.request(
      method,
      path,
      body,
      signal,
      timeoutMs,
    );
    if (method === 'POST' && path === QUOTATIONS_PATH) {
      const id = (response.body as { id?: unknown } | null)?.id;
      this.quotationId = typeof id === 'string' ? id : null;
    }
    return response;
  }
}

export class SkydropxLabelProvider implements ShippingLabelProvider {
  readonly provider = 'SKYDROPX' as const;

  constructor(
    private readonly http: SkydropxRequester,
    private readonly settings: SkydropxQuoteSettings,
    readonly baseUrl: string,
    private readonly clock: SkydropxClock = systemClock,
  ) {}

  async quoteAll(
    request: ProviderQuoteRequest,
    signal: AbortSignal,
  ): Promise<ProviderRate[]> {
    // One recorder per quote: concurrent quotes never share the id.
    const recorder = new QuotationIdRecorder(this.http);
    const carrier = new SkydropxShippingCarrier(
      recorder,
      this.settings,
      this.clock,
    );
    const options = await carrier.quote(
      {
        tenantId: request.tenantId,
        origin: request.origin,
        destination: request.destination,
        parcel: request.parcel,
      },
      signal,
    );
    return options.flatMap((option) =>
      option.rateId
        ? [
            {
              carrier: option.carrier.startsWith(PREFIX)
                ? option.carrier.slice(PREFIX.length)
                : option.carrier,
              service: option.service,
              etaDays: option.etaDays,
              costCents: option.totalCents,
              insuranceCostCents: null,
              validUntil: option.validUntil,
              pickupAvailable: true,
              pickupRequiredAtPurchase: false,
              providerRef: {
                rateId: option.rateId,
                quotationId: recorder.quotationId,
              },
            },
          ]
        : [],
    );
  }
}
