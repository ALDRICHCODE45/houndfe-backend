/**
 * pos-orders-shipping / T6 (S7; contract §11.1 Q7) — Envíos Perros behind
 * the bot's `ShippingCarrier` port: the cheapest-quote engine includes it
 * when connected (owner: «se usa la que sea más barata, punto»). Only the
 * option VALUES may change for the bot (carrier / service), never the shape.
 * Mocked rates client only: no network.
 */
import type { ConfigService } from '@nestjs/config';
import { EnviosPerrosClient } from '../../providers/infrastructure/envios-perros/envios-perros.client';
import { readEnviosPerrosConfig } from '../../providers/infrastructure/envios-perros/envios-perros.config';
import { quoteCheapest } from '../domain/carrier-quote.engine';
import { readShippingQuotesConfig } from '../shipping-quotes.config';
import type { CarrierQuoteRequest } from '../domain/shipping-carrier.port';
import { FakeShippingCarrier } from './fake-shipping-carrier';
import {
  ENVIOS_PERROS_CARRIER_NAME,
  EnviosPerrosShippingCarrier,
} from './envios-perros-shipping-carrier';

const STAGING = 'https://staging-app.enviosperros.com/api';
const PRODUCTION = 'https://app.enviosperros.com/api';
const DEV = { nodeEnv: 'development', allowProductionReads: null };

const REQUEST: CarrierQuoteRequest = {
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
    neighborhood: 'Una colonia que Sepomex escribe distinto',
  },
  parcel: { weightG: 2500, lengthCm: 30, widthCm: 20, heightCm: 15 },
};

const RATES = [
  {
    available: true,
    details: {
      courier: 'Estafeta',
      service: 'Económica',
      deliveryCommitment: '2 a 5 días hábiles',
      shippingTotal: 120.5,
      insuranceTotal: 0,
      total: 120.5,
      currency: 'MXN',
      pickup: false,
    },
  },
  {
    available: false,
    summary: 'DHL Express',
    comment: 'Tu cuenta no está verificada',
    details: null,
  },
  {
    available: true,
    details: {
      courier: 'DHL',
      service: 'Express',
      deliveryCommitment: '1 día hábil',
      shippingTotal: 250,
      total: 250,
      currency: 'MXN',
    },
  },
];

function carrier(
  rates: jest.Mock = jest.fn().mockResolvedValue(RATES),
  baseUrl = STAGING,
  guard: { nodeEnv: string | null; allowProductionReads: string | null } = DEV,
) {
  return {
    rates,
    carrier: new EnviosPerrosShippingCarrier({ rates }, baseUrl, guard),
  };
}

describe('EnviosPerrosShippingCarrier (bot, Q7)', () => {
  it('maps every available rate to the bot option shape; unavailable rates are skipped', async () => {
    const { carrier: ep, rates } = carrier();
    const signal = new AbortController().signal;
    const options = await ep.quote(REQUEST, signal);
    expect(ep.name).toBe(ENVIOS_PERROS_CARRIER_NAME);
    expect(options).toEqual([
      {
        carrier: 'EnviosPerros/Estafeta',
        service: 'Económica',
        totalCents: 12050,
        etaDays: 5,
        rateId: null,
        validUntil: null,
      },
      {
        carrier: 'EnviosPerros/DHL',
        service: 'Express',
        totalCents: 25000,
        etaDays: 1,
        rateId: null,
        validUntil: null,
      },
    ]);
    // Rates only (no colonia lookup: the bot never buys the label), no
    // declared value, bound to the engine signal.
    expect(rates).toHaveBeenCalledTimes(1);
    const [body, passed] = rates.mock.calls[0] as [
      Record<string, unknown>,
      AbortSignal,
    ];
    expect(passed).toBe(signal);
    expect(body).toEqual({
      package: { type: 'Box', depth: 30, width: 20, height: 15, weight: 2.5 },
      originZipCode: '06000',
      destinationZipCode: '44630',
      // EP audit: home delivery only (docs default = ocurre only).
      holdAtLocation: false,
    });
  });

  it('no available rate → [] (the engine keeps the other carriers)', async () => {
    const { carrier: ep } = carrier(jest.fn().mockResolvedValue([RATES[1]]));
    await expect(
      ep.quote(REQUEST, new AbortController().signal),
    ).resolves.toEqual([]);
  });

  it('production read guard: a production host from dev makes ZERO calls and fails (skipped by the engine)', async () => {
    const { carrier: ep, rates } = carrier(undefined, PRODUCTION);
    await expect(
      ep.quote(REQUEST, new AbortController().signal),
    ).rejects.toThrow();
    expect(rates).not.toHaveBeenCalled();
    // In production (or with the explicit flag) it quotes.
    const prod = carrier(undefined, PRODUCTION, {
      nodeEnv: 'production',
      allowProductionReads: null,
    });
    await expect(
      prod.carrier.quote(REQUEST, new AbortController().signal),
    ).resolves.toHaveLength(2);
  });

  it('the engine keeps the cheapest across carriers; a failing Envíos Perros never breaks the bot quote', async () => {
    const skydropxLike = new FakeShippingCarrier('skydropx', () =>
      Promise.resolve([
        {
          carrier: 'Skydropx/FedEx',
          service: 'Express',
          totalCents: 15000,
          etaDays: 2,
          rateId: 'rate-1',
          validUntil: null,
        },
      ]),
    );
    const cheaper = carrier();
    const best = await quoteCheapest([skydropxLike, cheaper.carrier], REQUEST, {
      timeoutMs: 1000,
      now: () => new Date(),
    });
    expect(best).toMatchObject({
      carrierName: ENVIOS_PERROS_CARRIER_NAME,
      option: { carrier: 'EnviosPerros/Estafeta', totalCents: 12050 },
    });

    const failing = carrier(
      jest.fn().mockRejectedValue(new Error('Envíos Perros 500')),
    );
    const fallback = await quoteCheapest(
      [skydropxLike, failing.carrier],
      REQUEST,
      { timeoutMs: 1000, now: () => new Date() },
    );
    expect(fallback).toMatchObject({
      carrierName: 'skydropx',
      option: { carrier: 'Skydropx/FedEx', totalCents: 15000 },
    });
  });
});

/**
 * Live 2026-12-02 (Log L41) — the EP client now gives `POST /v3/rates` its
 * own 25 s bound (ENVIOS_PERROS_QUOTE_TIMEOUT_MS) and the POS waits up to
 * POS_SHIPPING_PROVIDER_TIMEOUT_MS. The bot is unchanged: its engine bound
 * (SHIPPING_CARRIER_TIMEOUT_MS, default 15 s) still cuts and aborts EP.
 */
describe('EnviosPerrosShippingCarrier — the bot engine bound still wins', () => {
  const env = (values: Record<string, string | undefined>) =>
    ({ get: (key: string) => values[key] }) as unknown as ConfigService;

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('a slow POST /v3/rates is cut and aborted at the bot 15 s default, not at the 25 s client bound', async () => {
    const values = {
      ENVIOS_PERROS_API_TOKEN: 'tok',
      ENVIOS_PERROS_BASE_URL: STAGING,
    };
    const botConfig = readShippingQuotesConfig(env(values));
    expect(botConfig.carrierTimeoutMs).toBe(15_000);
    const epConfig = readEnviosPerrosConfig(env(values))!;
    expect(epConfig.quoteTimeoutMs).toBe(25_000);

    const fetchSignals: AbortSignal[] = [];
    const client = new EnviosPerrosClient({
      ...epConfig,
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          fetchSignals.push(init.signal!);
          init.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    });
    const ep = new EnviosPerrosShippingCarrier(client, STAGING, DEV);
    const other = new FakeShippingCarrier('skydropx', () =>
      Promise.resolve([
        {
          carrier: 'Skydropx/FedEx',
          service: 'Express',
          totalCents: 15000,
          etaDays: 2,
          rateId: 'rate-1',
          validUntil: null,
        },
      ]),
    );

    let settled = false;
    const pending = quoteCheapest([ep, other], REQUEST, {
      timeoutMs: botConfig.carrierTimeoutMs,
      now: () => new Date(),
    }).finally(() => {
      settled = true;
    });
    await jest.advanceTimersByTimeAsync(14_999);
    expect(settled).toBe(false);
    expect(fetchSignals[0].aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ carrierName: 'skydropx' });
    expect(fetchSignals).toHaveLength(1);
    expect(fetchSignals[0].aborted).toBe(true);
  });
});
