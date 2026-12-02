/**
 * pos-orders-shipping / T1 (S2, contract §6.1) — Envíos Perros settings from
 * the environment only.
 */
import type { ConfigService } from '@nestjs/config';
import {
  ENVIOS_PERROS_DEFAULT_BASE_URL,
  ENVIOS_PERROS_REQUEST_TIMEOUT_MS,
  readEnviosPerrosConfig,
} from './envios-perros.config';

const env = (values: Record<string, string | undefined>) =>
  ({ get: (key: string) => values[key] }) as unknown as ConfigService;

describe('readEnviosPerrosConfig', () => {
  it('is not configured without ENVIOS_PERROS_API_TOKEN', () => {
    expect(readEnviosPerrosConfig(env({}))).toBeNull();
    expect(
      readEnviosPerrosConfig(env({ ENVIOS_PERROS_API_TOKEN: '   ' })),
    ).toBeNull();
    expect(
      readEnviosPerrosConfig(
        env({ ENVIOS_PERROS_BASE_URL: 'https://app.enviosperros.com/api' }),
      ),
    ).toBeNull();
  });

  it('defaults to the production API base without the /v3 suffix', () => {
    expect(
      readEnviosPerrosConfig(env({ ENVIOS_PERROS_API_TOKEN: ' tok ' })),
    ).toEqual({
      apiToken: 'tok',
      baseUrl: 'https://app.enviosperros.com/api',
      requestTimeoutMs: ENVIOS_PERROS_REQUEST_TIMEOUT_MS,
    });
    expect(ENVIOS_PERROS_DEFAULT_BASE_URL).toBe(
      'https://app.enviosperros.com/api',
    );
  });

  it('reads an https base URL and drops trailing slashes and a /v3 suffix', () => {
    const read = (url: string) =>
      readEnviosPerrosConfig(
        env({ ENVIOS_PERROS_API_TOKEN: 'tok', ENVIOS_PERROS_BASE_URL: url }),
      )?.baseUrl;
    expect(read('https://staging-app.enviosperros.com/api')).toBe(
      'https://staging-app.enviosperros.com/api',
    );
    expect(read('https://staging-app.enviosperros.com/api/')).toBe(
      'https://staging-app.enviosperros.com/api',
    );
    expect(read('https://staging-app.enviosperros.com/api/v3/')).toBe(
      'https://staging-app.enviosperros.com/api',
    );
  });

  it('treats a blank base URL as the default', () => {
    expect(
      readEnviosPerrosConfig(
        env({ ENVIOS_PERROS_API_TOKEN: 'tok', ENVIOS_PERROS_BASE_URL: ' ' }),
      )?.baseUrl,
    ).toBe(ENVIOS_PERROS_DEFAULT_BASE_URL);
  });

  it.each([
    'http://app.enviosperros.com/api',
    'ftp://app.enviosperros.com/api',
    'app.enviosperros.com/api',
  ])(
    'stays not configured with a non-https base URL (%s): the token is never sent there',
    (url) => {
      expect(
        readEnviosPerrosConfig(
          env({ ENVIOS_PERROS_API_TOKEN: 'tok', ENVIOS_PERROS_BASE_URL: url }),
        ),
      ).toBeNull();
    },
  );
});
