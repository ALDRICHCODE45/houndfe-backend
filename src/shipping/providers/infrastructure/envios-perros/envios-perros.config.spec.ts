/**
 * pos-orders-shipping / T1 (S2, contract §6.1) — Envíos Perros settings from
 * the environment only.
 */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import {
  ENVIOS_PERROS_DEFAULT_BASE_URL,
  ENVIOS_PERROS_LABEL_TIMEOUT_MS,
  ENVIOS_PERROS_QUOTE_TIMEOUT_MS,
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
      labelTimeoutMs: ENVIOS_PERROS_LABEL_TIMEOUT_MS,
      quoteTimeoutMs: ENVIOS_PERROS_QUOTE_TIMEOUT_MS,
    });
    expect(ENVIOS_PERROS_REQUEST_TIMEOUT_MS).toBe(10_000);
    expect(ENVIOS_PERROS_LABEL_TIMEOUT_MS).toBe(60_000);
    expect(ENVIOS_PERROS_QUOTE_TIMEOUT_MS).toBe(25_000);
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

  describe('ENVIOS_PERROS_LABEL_TIMEOUT_MS (incident 2026-12-02, Log L37)', () => {
    const labelTimeout = (value: string | undefined) =>
      readEnviosPerrosConfig(
        env({
          ENVIOS_PERROS_API_TOKEN: 'secret-token',
          ENVIOS_PERROS_LABEL_TIMEOUT_MS: value,
        }),
      )?.labelTimeoutMs;
    let warn: jest.SpyInstance;

    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    });
    afterEach(() => warn.mockRestore());

    it('defaults to 60 s when unset or blank, without warning', () => {
      expect(labelTimeout(undefined)).toBe(60_000);
      expect(labelTimeout('  ')).toBe(60_000);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each([
      ['5000', 5000],
      ['90000', 90_000],
      [' 180000 ', 180_000],
    ])('reads a valid value (%s)', (raw, expected) => {
      expect(labelTimeout(raw)).toBe(expected);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each(['4999', '180001', '0', '-60000', '60000.5', '60s', 'abc', '1e5'])(
      'falls back to 60 s with a warning on an invalid value (%s), never logging the token',
      (raw) => {
        expect(labelTimeout(raw)).toBe(60_000);
        expect(warn).toHaveBeenCalledTimes(1);
        const [[message]] = warn.mock.calls as [[string]];
        expect(message).toContain('ENVIOS_PERROS_LABEL_TIMEOUT_MS');
        expect(message).not.toContain('secret-token');
      },
    );

    it('keeps reads at 10 s whatever the label timeout is', () => {
      expect(
        readEnviosPerrosConfig(
          env({
            ENVIOS_PERROS_API_TOKEN: 'tok',
            ENVIOS_PERROS_LABEL_TIMEOUT_MS: '120000',
          }),
        ),
      ).toMatchObject({ requestTimeoutMs: 10_000, labelTimeoutMs: 120_000 });
    });
  });

  describe('ENVIOS_PERROS_QUOTE_TIMEOUT_MS (live 2026-12-02, Log L41)', () => {
    const quoteTimeout = (value: string | undefined) =>
      readEnviosPerrosConfig(
        env({
          ENVIOS_PERROS_API_TOKEN: 'secret-token',
          ENVIOS_PERROS_QUOTE_TIMEOUT_MS: value,
        }),
      )?.quoteTimeoutMs;
    let warn: jest.SpyInstance;

    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    });
    afterEach(() => warn.mockRestore());

    it('defaults to 25 s when unset or blank, without warning', () => {
      expect(quoteTimeout(undefined)).toBe(25_000);
      expect(quoteTimeout('  ')).toBe(25_000);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each([
      ['5000', 5000],
      ['30000', 30_000],
      [' 60000 ', 60_000],
    ])('reads a valid value (%s)', (raw, expected) => {
      expect(quoteTimeout(raw)).toBe(expected);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each(['4999', '60001', '0', '-25000', '25000.5', '25s', 'abc', '1e4'])(
      'falls back to 25 s with a key-only warning on an invalid value (%s)',
      (raw) => {
        expect(quoteTimeout(raw)).toBe(25_000);
        expect(warn).toHaveBeenCalledTimes(1);
        const [[message]] = warn.mock.calls as [[string]];
        expect(message).toContain('ENVIOS_PERROS_QUOTE_TIMEOUT_MS');
        expect(message).not.toContain('secret-token');
      },
    );

    it('keeps reads at 10 s and labels at their own bound', () => {
      expect(
        readEnviosPerrosConfig(
          env({
            ENVIOS_PERROS_API_TOKEN: 'tok',
            ENVIOS_PERROS_QUOTE_TIMEOUT_MS: '40000',
            ENVIOS_PERROS_LABEL_TIMEOUT_MS: '90000',
          }),
        ),
      ).toMatchObject({
        requestTimeoutMs: 10_000,
        quoteTimeoutMs: 40_000,
        labelTimeoutMs: 90_000,
      });
    });
  });
});
