/**
 * pos-orders-shipping / T1 (S2, contract §10.1) — Skydropx PRO credits.
 * Documented as `GET /api/v1/finance/credits` →
 * `{ data: { balance, currency }, meta: { country_code } }` in the public
 * OpenAPI (`pro.skydropx.com/es-MX/api-docs.json`, read 2026-12-01).
 */
import { ShippingProviderError } from '../domain/shipping-provider';
import { SkydropxError } from '../../quotes/infrastructure/skydropx/skydropx-http.client';
import type { SkydropxRequester } from '../../quotes/infrastructure/skydropx/skydropx-http.client';
import {
  fetchSkydropxBalance,
  mapSkydropxCredits,
  SKYDROPX_CREDITS_PATH,
} from './skydropx-balance';

describe('fetchSkydropxBalance', () => {
  it('GETs the credits endpoint with the caller signal and timeout', async () => {
    const request = jest.fn().mockResolvedValue({
      status: 200,
      body: { data: { balance: 1500.5, currency: 'MXN' }, meta: {} },
    });
    const signal = new AbortController().signal;
    const balance = await fetchSkydropxBalance(
      { request } as SkydropxRequester,
      signal,
      5000,
    );
    expect(SKYDROPX_CREDITS_PATH).toBe('/api/v1/finance/credits');
    expect(request).toHaveBeenCalledWith(
      'GET',
      '/api/v1/finance/credits',
      undefined,
      signal,
      5000,
    );
    expect(balance).toEqual({ amountCents: 150050, currency: 'MXN' });
  });

  it.each([401, 403])(
    'maps a Skydropx %s to PROVIDER_AUTH_FAILED',
    async (status) => {
      const request = jest
        .fn()
        .mockRejectedValue(new SkydropxError('denied', status));
      const error = await fetchSkydropxBalance(
        { request } as SkydropxRequester,
        new AbortController().signal,
        5000,
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ShippingProviderError);
      expect((error as ShippingProviderError).code).toBe(
        'PROVIDER_AUTH_FAILED',
      );
    },
  );

  it('maps any other failure to PROVIDER_ERROR', async () => {
    const request = jest.fn().mockRejectedValue(new SkydropxError('boom', 500));
    await expect(
      fetchSkydropxBalance(
        { request } as SkydropxRequester,
        new AbortController().signal,
        5000,
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  });
});

describe('mapSkydropxCredits', () => {
  it('defaults the currency to MXN', () => {
    expect(mapSkydropxCredits({ data: { balance: 10 } })).toEqual({
      amountCents: 1000,
      currency: 'MXN',
    });
  });

  it.each([null, {}, { data: {} }, { data: { balance: 'x' } }])(
    'rejects %j as PROVIDER_ERROR',
    (body) => {
      expect(() => mapSkydropxCredits(body)).toThrow(ShippingProviderError);
    },
  );
});
