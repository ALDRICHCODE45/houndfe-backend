/**
 * pos-orders-shipping / T2 (S3, S3b) — Skydropx behind the POS label
 * provider port: every priced rate (not only the cheapest), and a client
 * abort stops the quotation polling (no orphan requests eating the 2 req/s
 * account limit). Fake requester only: Skydropx is never called.
 */
import type {
  SkydropxRequester,
  SkydropxResponse,
} from '../../quotes/infrastructure/skydropx/skydropx-http.client';
import type { ProviderQuoteRequest } from '../domain/shipping-label-provider.port';
import { SkydropxLabelProvider } from './skydropx-label-provider';

const REQUEST: ProviderQuoteRequest = {
  tenantId: 't1',
  origin: {
    postalCode: '06000',
    state: 'CDMX',
    municipality: 'Cuauhtémoc',
    neighborhood: 'Centro',
    addressLine1: 'Juárez 1',
    addressLine2: null,
    contactPhone: '5512345678',
  },
  destination: {
    postalCode: '44630',
    state: 'Jalisco',
    municipality: 'Guadalajara',
    neighborhood: 'Providencia',
  },
  parcel: { weightG: 1000, lengthCm: 10, widthCm: 10, heightCm: 10 },
  declaredValueCents: 150000,
};

const rate = (
  id: string | null,
  provider: string,
  total: string,
  days = 2,
) => ({
  id,
  success: true,
  status: 'price_found_internal',
  provider_name: provider.toLowerCase(),
  provider_display_name: provider,
  provider_service_name: 'Express',
  currency_code: 'MXN',
  total,
  days,
});

class FakeRequester implements SkydropxRequester {
  calls: Array<{ method: string; path: string; body: unknown }> = [];

  constructor(
    private readonly answer: (call: number) => SkydropxResponse | null,
  ) {}

  request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<SkydropxResponse> {
    this.calls.push({ method, path, body });
    if (signal?.aborted) return Promise.reject(new Error('aborted'));
    const response = this.answer(this.calls.length);
    return response
      ? Promise.resolve(response)
      : Promise.reject(new Error('unexpected call'));
  }
}

describe('SkydropxLabelProvider.quoteAll', () => {
  it('returns every priced rate with its rate id, carrier without prefix', async () => {
    const http = new FakeRequester(() => ({
      status: 201,
      body: {
        id: 'q1',
        is_completed: true,
        rates: [
          rate('r1', 'FedEx', '200.00', 1),
          rate('r2', 'Estafeta', '150.50', 3),
          rate(null, 'DHL', '99.00'),
        ],
      },
    }));
    const provider = new SkydropxLabelProvider(
      http,
      { pollIntervalMs: 500, deadlineMs: 5000 },
      'https://sb-pro.skydropx.com',
    );
    const rates = await provider.quoteAll(
      REQUEST,
      new AbortController().signal,
    );
    expect(rates).toEqual([
      expect.objectContaining({
        carrier: 'FedEx',
        service: 'Express',
        etaDays: 1,
        costCents: 20000,
        insuranceCostCents: null,
        pickupAvailable: true,
        pickupRequiredAtPurchase: false,
        providerRef: { rateId: 'r1', quotationId: 'q1' },
      }),
      expect.objectContaining({ carrier: 'Estafeta', costCents: 15050 }),
    ]);
    expect(rates[0].validUntil).toBeInstanceOf(Date);
    expect(http.calls[0]).toMatchObject({
      method: 'POST',
      path: '/api/v1/quotations',
    });
  });

  it('stops polling as soon as the client aborts (S3b)', async () => {
    const http = new FakeRequester((call) => ({
      status: call === 1 ? 201 : 200,
      body: { id: 'q1', is_completed: false, rates: [] },
    }));
    const provider = new SkydropxLabelProvider(
      http,
      { pollIntervalMs: 10, deadlineMs: 60_000 },
      'https://sb-pro.skydropx.com',
    );
    const controller = new AbortController();
    const pending = provider.quoteAll(REQUEST, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 45));
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    const callsAtAbort = http.calls.length;
    expect(callsAtAbort).toBeGreaterThanOrEqual(2);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(http.calls.length).toBe(callsAtAbort);
  });
});
