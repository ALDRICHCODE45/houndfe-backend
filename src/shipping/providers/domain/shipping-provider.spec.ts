/**
 * pos-orders-shipping / T1 (S2, contract §10.1) — environment derived from a
 * provider base URL.
 */
import { deriveProviderEnvironment } from './shipping-provider';

describe('deriveProviderEnvironment', () => {
  it.each([
    ['https://app.enviosperros.com/api', 'production'],
    ['https://app.enviosperros.com', 'production'],
    ['https://staging-app.enviosperros.com/api', 'staging'],
    ['https://STAGING-APP.enviosperros.com/api/', 'staging'],
    ['https://proxy.example.com/enviosperros', 'custom'],
    ['https://app.enviosperros.com.evil.example/api', 'custom'],
  ])('Envíos Perros %s → %s', (baseUrl, expected) => {
    expect(deriveProviderEnvironment('ENVIOS_PERROS', baseUrl)).toBe(expected);
  });

  it.each([
    ['https://api-pro.skydropx.com', 'production'],
    ['https://pro.skydropx.com/api/v1', 'production'],
    ['https://PRO.skydropx.com', 'production'],
    ['https://sb-pro.skydropx.com', 'staging'],
    ['https://skydropx.example.com', 'custom'],
    ['https://pro.skydropx.com.evil.example', 'custom'],
    ['https://sb.skydropx.com', 'custom'],
  ])('Skydropx %s → %s', (baseUrl, expected) => {
    expect(deriveProviderEnvironment('SKYDROPX', baseUrl)).toBe(expected);
  });

  it('is null when the provider is not configured', () => {
    expect(deriveProviderEnvironment('SKYDROPX', null)).toBeNull();
    expect(deriveProviderEnvironment('ENVIOS_PERROS', null)).toBeNull();
  });

  it('is custom for a value that is not a URL', () => {
    expect(deriveProviderEnvironment('ENVIOS_PERROS', 'not a url')).toBe(
      'custom',
    );
  });
});
