/**
 * pos-orders-shipping / T2 (S3, S3b, S10) — provider fan-out of the POS quote.
 */
import { ShippingProviderError } from '../../providers/domain/shipping-provider';
import {
  ProviderQuoteUnavailableError,
  type ProviderQuoteRequest,
  type ProviderRate,
  type ShippingLabelProvider,
} from '../domain/shipping-label-provider.port';
import { QuoteAbortedError, quoteAllProviders } from './quote-all-providers';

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
  declaredValueCents: null,
};

const RATE: ProviderRate = {
  carrier: 'DHL',
  service: 'Express',
  etaDays: 1,
  costCents: 10000,
  insuranceCostCents: null,
  validUntil: null,
  pickupAvailable: true,
  pickupRequiredAtPurchase: false,
  providerRef: {},
};

function provider(
  code: 'SKYDROPX' | 'ENVIOS_PERROS',
  quoteAll: ShippingLabelProvider['quoteAll'],
  baseUrl = code === 'SKYDROPX'
    ? 'https://sb-pro.skydropx.com'
    : 'https://staging-app.enviosperros.com/api',
): ShippingLabelProvider {
  return { provider: code, baseUrl, quoteAll };
}

const options = (
  extra: Partial<Parameters<typeof quoteAllProviders>[2]> = {},
) => ({
  timeoutMs: 1000,
  nodeEnv: 'test',
  allowProductionReads: null,
  ...extra,
});

describe('quoteAllProviders', () => {
  it('collects every rate and lists a missing provider as not connected', async () => {
    const result = await quoteAllProviders(
      [provider('ENVIOS_PERROS', () => Promise.resolve([RATE, RATE]))],
      REQUEST,
      options(),
    );
    expect(result.rates).toHaveLength(2);
    expect(result.rates[0].provider).toBe('ENVIOS_PERROS');
    expect(result.unavailable).toEqual([
      { provider: 'SKYDROPX', reason: 'PROVIDER_NOT_CONNECTED' },
    ]);
  });

  it('a failing provider does not fail the others (partial failure)', async () => {
    const result = await quoteAllProviders(
      [
        provider('SKYDROPX', () => Promise.reject(new Error('boom'))),
        provider('ENVIOS_PERROS', () =>
          Promise.reject(
            new ShippingProviderError('PROVIDER_TIMEOUT', 'timed out'),
          ),
        ),
      ],
      REQUEST,
      options(),
    );
    expect(result.rates).toEqual([]);
    expect(result.unavailable).toEqual([
      { provider: 'SKYDROPX', reason: 'PROVIDER_ERROR' },
      { provider: 'ENVIOS_PERROS', reason: 'PROVIDER_TIMEOUT' },
    ]);
  });

  it('EP audit: a provider refusal with its own text keeps it (PROVIDER_ERROR details.message, status)', async () => {
    const result = await quoteAllProviders(
      [
        provider('SKYDROPX', () => Promise.resolve([RATE])),
        provider('ENVIOS_PERROS', () =>
          Promise.reject(
            new ShippingProviderError(
              'PROVIDER_ERROR',
              'Envíos Perros POST /v3/rates answered 422',
              422,
              'El campo peso del paquete debe ser de al menos 1.',
            ),
          ),
        ),
      ],
      REQUEST,
      options(),
    );
    expect(result.unavailable).toEqual([
      {
        provider: 'ENVIOS_PERROS',
        reason: 'PROVIDER_ERROR',
        details: {
          status: 422,
          message: 'El campo peso del paquete debe ser de al menos 1.',
        },
      },
    ]);
  });

  it('reports NEIGHBORHOOD_NOT_RECOGNIZED with its suggestions', async () => {
    const result = await quoteAllProviders(
      [
        provider('SKYDROPX', () => Promise.resolve([RATE])),
        provider('ENVIOS_PERROS', () =>
          Promise.reject(
            new ProviderQuoteUnavailableError('NEIGHBORHOOD_NOT_RECOGNIZED', {
              neighborhood: 'Providencia',
              suggestions: ['Providencia 1a Secc'],
            }),
          ),
        ),
      ],
      REQUEST,
      options(),
    );
    expect(result.rates).toHaveLength(1);
    expect(result.unavailable).toEqual([
      {
        provider: 'ENVIOS_PERROS',
        reason: 'NEIGHBORHOOD_NOT_RECOGNIZED',
        neighborhood: 'Providencia',
        suggestions: ['Providencia 1a Secc'],
      },
    ]);
  });

  describe('NO_RATES (live 2026-12-01: Envíos Perros 200 with every rate unavailable)', () => {
    it('a provider answering zero options is listed as NO_RATES with no rejections', async () => {
      const result = await quoteAllProviders(
        [
          provider('SKYDROPX', () => Promise.resolve([])),
          provider('ENVIOS_PERROS', () => Promise.resolve([RATE])),
        ],
        REQUEST,
        options(),
      );
      expect(result.rates).toHaveLength(1);
      expect(result.unavailable).toEqual([
        {
          provider: 'SKYDROPX',
          reason: 'NO_RATES',
          details: { rejections: [] },
        },
      ]);
    });

    it('passes the provider rejections through, deduplicated and bounded to 10', async () => {
      const many = Array.from({ length: 12 }, (_v, i) => ({
        service: `S${i}`,
        message: 'm',
      }));
      const result = await quoteAllProviders(
        [
          provider('SKYDROPX', () => Promise.resolve([RATE])),
          provider('ENVIOS_PERROS', () =>
            Promise.reject(
              new ProviderQuoteUnavailableError('NO_RATES', {
                rejections: [
                  { service: 'DHL Express', message: null },
                  { service: 'DHL Express', message: null },
                  ...many,
                ],
              }),
            ),
          ),
        ],
        REQUEST,
        options(),
      );
      expect(result.unavailable).toEqual([
        {
          provider: 'ENVIOS_PERROS',
          reason: 'NO_RATES',
          details: {
            rejections: [
              { service: 'DHL Express', message: null },
              ...many.slice(0, 9),
            ],
          },
        },
      ]);
    });
  });

  it('aborts a provider at the timeout and reports PROVIDER_TIMEOUT', async () => {
    let seen: AbortSignal | undefined;
    const result = await quoteAllProviders(
      [
        provider(
          'SKYDROPX',
          (_request, signal) =>
            new Promise<ProviderRate[]>(() => {
              seen = signal;
            }),
        ),
      ],
      REQUEST,
      options({ timeoutMs: 20 }),
    );
    expect(result.unavailable[0]).toEqual({
      provider: 'SKYDROPX',
      reason: 'PROVIDER_TIMEOUT',
    });
    expect(seen?.aborted).toBe(true);
  });

  describe('production read guard (contract §11.6, S10)', () => {
    const production = () => {
      const quoteAll = jest.fn().mockResolvedValue([RATE]);
      return {
        quoteAll,
        providers: [
          provider('SKYDROPX', quoteAll, 'https://api-pro.skydropx.com'),
        ],
      };
    };

    it('skips a production provider in a non-production process', async () => {
      const { quoteAll, providers } = production();
      const result = await quoteAllProviders(providers, REQUEST, options());
      expect(quoteAll).not.toHaveBeenCalled();
      expect(result.unavailable[0]).toEqual({
        provider: 'SKYDROPX',
        reason: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION',
      });
    });

    it('allows it with SHIPPING_ALLOW_PRODUCTION_READS=true or in production', async () => {
      const a = production();
      await quoteAllProviders(
        a.providers,
        REQUEST,
        options({ allowProductionReads: 'true' }),
      );
      expect(a.quoteAll).toHaveBeenCalled();
      const b = production();
      await quoteAllProviders(
        b.providers,
        REQUEST,
        options({ nodeEnv: 'production' }),
      );
      expect(b.quoteAll).toHaveBeenCalled();
    });

    it('treats a custom host as production', async () => {
      const quoteAll = jest.fn().mockResolvedValue([RATE]);
      await quoteAllProviders(
        [provider('ENVIOS_PERROS', quoteAll, 'https://example.test/api')],
        REQUEST,
        options(),
      );
      expect(quoteAll).not.toHaveBeenCalled();
    });
  });

  describe('client abort (S3b)', () => {
    it('propagates the abort to every provider and rejects', async () => {
      const controller = new AbortController();
      const signals: AbortSignal[] = [];
      const pending = quoteAllProviders(
        [
          provider(
            'SKYDROPX',
            (_r, signal) =>
              new Promise<ProviderRate[]>((_resolve, reject) => {
                signals.push(signal);
                signal.addEventListener('abort', () =>
                  reject(new Error('aborted')),
                );
              }),
          ),
          provider(
            'ENVIOS_PERROS',
            (_r, signal) =>
              new Promise<ProviderRate[]>((_resolve, reject) => {
                signals.push(signal);
                signal.addEventListener('abort', () =>
                  reject(new Error('aborted')),
                );
              }),
          ),
        ],
        REQUEST,
        options({ signal: controller.signal, timeoutMs: 10_000 }),
      );
      await Promise.resolve();
      controller.abort();
      await expect(pending).rejects.toBeInstanceOf(QuoteAbortedError);
      expect(signals).toHaveLength(2);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
    });

    it('does not call any provider when already aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      const quoteAll = jest.fn();
      await expect(
        quoteAllProviders(
          [provider('SKYDROPX', quoteAll)],
          REQUEST,
          options({ signal: controller.signal }),
        ),
      ).rejects.toBeInstanceOf(QuoteAbortedError);
      expect(quoteAll).not.toHaveBeenCalled();
    });
  });
});
