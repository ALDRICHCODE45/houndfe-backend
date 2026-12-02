/**
 * pos-orders-shipping / T1 (S2) — Envíos Perros v3 HTTP client with a mocked
 * fetch: Bearer + JSON headers, request timeout, typed errors and the
 * locations / balance mappings (public docs, read 2026-12-01).
 */
import { ShippingProviderError } from '../../domain/shipping-provider';
import {
  EnviosPerrosAuthError,
  EnviosPerrosClient,
  EnviosPerrosError,
  boundEnviosPerrosText,
  enviosPerrosErrorText,
  mapEnviosPerrosBalance,
  mapEnviosPerrosLocations,
} from './envios-perros.client';

type Call = { url: string; init: RequestInit };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function client(
  respond: (call: Call) => Response | Promise<Response>,
  calls: Call[] = [],
  timeoutSignal?: (ms: number) => AbortSignal,
) {
  return new EnviosPerrosClient({
    baseUrl: 'https://staging-app.enviosperros.com/api',
    apiToken: 'secret-token',
    requestTimeoutMs: 7000,
    fetch: (url, init) => {
      const call = { url, init };
      calls.push(call);
      return Promise.resolve(respond(call));
    },
    timeoutSignal,
  });
}

const LOCATIONS = [
  {
    zipCode: '44630',
    neighborhood: 'Providencia 1a Secc',
    city: 'Guadalajara',
    state: 'Jalisco',
  },
  {
    zipCode: '44630',
    neighborhood: 'Providencia 2a Secc',
    city: 'Guadalajara',
    state: 'Jalisco',
  },
];

describe('EnviosPerrosClient', () => {
  it('GETs /v3/locations with the zip code, Bearer token and JSON headers', async () => {
    const calls: Call[] = [];
    const result = await client(
      () => jsonResponse(200, LOCATIONS),
      calls,
    ).locations('44630');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      'https://staging-app.enviosperros.com/api/v3/locations?zipCode=44630',
    );
    expect(calls[0].init.method).toBe('GET');
    expect(calls[0].init.headers).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: 'Bearer secret-token',
    });
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    expect(result).toEqual([
      {
        zipCode: '44630',
        neighborhood: 'Providencia 1a Secc',
        municipality: 'Guadalajara',
        state: 'Jalisco',
      },
      {
        zipCode: '44630',
        neighborhood: 'Providencia 2a Secc',
        municipality: 'Guadalajara',
        state: 'Jalisco',
      },
    ]);
  });

  it('GETs /v3/balance and converts pesos to cents without exposing the CLABE', async () => {
    const calls: Call[] = [];
    const balance = await client(
      () => jsonResponse(200, { balance: 1250.5, clabe: '123456789012345678' }),
      calls,
    ).balance();
    expect(calls[0].url).toBe(
      'https://staging-app.enviosperros.com/api/v3/balance',
    );
    expect(balance).toEqual({ amountCents: 125050, currency: 'MXN' });
  });

  it('bounds every call with requestTimeoutMs', async () => {
    const asked: number[] = [];
    await client(
      () => jsonResponse(200, []),
      [],
      (ms) => {
        asked.push(ms);
        return new AbortController().signal;
      },
    ).locations('44630');
    expect(asked).toEqual([7000]);
  });

  it.each([401, 403])(
    'answers %s as EnviosPerrosAuthError (PROVIDER_AUTH_FAILED)',
    async (status) => {
      const error = await client(() =>
        jsonResponse(status, { message: 'Unauthenticated.' }),
      )
        .balance()
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(EnviosPerrosAuthError);
      expect(error).toBeInstanceOf(ShippingProviderError);
      expect((error as EnviosPerrosAuthError).code).toBe(
        'PROVIDER_AUTH_FAILED',
      );
      expect((error as EnviosPerrosAuthError).status).toBe(status);
    },
  );

  it('answers a 5xx as EnviosPerrosError (PROVIDER_ERROR) without the body or token', async () => {
    const error = await client(() =>
      jsonResponse(500, { message: 'secret-token boom' }),
    )
      .locations('44630')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EnviosPerrosError);
    expect(error).not.toBeInstanceOf(EnviosPerrosAuthError);
    expect((error as EnviosPerrosError).code).toBe('PROVIDER_ERROR');
    expect((error as EnviosPerrosError).status).toBe(500);
    expect((error as Error).message).not.toContain('secret-token');
  });

  it.each([404, 422])(
    'treats %s on locations as an unknown zip code (empty list)',
    async (status) => {
      await expect(
        client(() => jsonResponse(status, { message: 'x' })).locations('99999'),
      ).resolves.toEqual([]);
    },
  );

  it('answers a 422 on balance as a provider error', async () => {
    await expect(
      client(() => jsonResponse(422, { message: 'x' })).balance(),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR', status: 422 });
  });

  it('answers malformed JSON on success as a provider error', async () => {
    await expect(
      client(() => new Response('<html>', { status: 200 })).balance(),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR', status: 200 });
  });

  it('answers a request timeout as PROVIDER_TIMEOUT', async () => {
    const timeout = new AbortController();
    const error = await client(
      ({ init }) =>
        new Promise<Response>((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('timed out', 'TimeoutError')),
          );
          timeout.abort();
        }),
      [],
      () => timeout.signal,
    )
      .locations('44630')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EnviosPerrosError);
    expect((error as EnviosPerrosError).code).toBe('PROVIDER_TIMEOUT');
  });

  it('answers a network failure as PROVIDER_ERROR', async () => {
    await expect(
      client(() => Promise.reject(new TypeError('fetch failed'))).balance(),
    ).rejects.toMatchObject({ code: 'PROVIDER_ERROR', status: null });
  });

  it('honours a caller abort signal', async () => {
    const caller = new AbortController();
    const calls: Call[] = [];
    const pending = client(
      ({ init }) =>
        new Promise<Response>((_, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
      calls,
    ).balance(caller.signal);
    caller.abort();
    await expect(pending).rejects.toBeInstanceOf(EnviosPerrosError);
  });
});

describe('mapEnviosPerrosLocations', () => {
  it('keeps only rows of the exact zip code (the API matches by prefix)', () => {
    expect(
      mapEnviosPerrosLocations(
        [
          ...LOCATIONS,
          { zipCode: '44639', neighborhood: 'Otra', city: 'X', state: 'Y' },
        ],
        '44630',
      ).map((l) => l.neighborhood),
    ).toEqual(['Providencia 1a Secc', 'Providencia 2a Secc']);
  });

  it('skips rows without a neighborhood and trims texts', () => {
    expect(
      mapEnviosPerrosLocations(
        [
          {
            zipCode: '44630',
            neighborhood: '  Centro ',
            city: ' GDL ',
            state: 'Jal',
          },
          { zipCode: '44630', neighborhood: '', city: 'GDL', state: 'Jal' },
          { zipCode: '44630', city: 'GDL', state: 'Jal' },
          null,
        ],
        '44630',
      ),
    ).toEqual([
      {
        zipCode: '44630',
        neighborhood: 'Centro',
        municipality: 'GDL',
        state: 'Jal',
      },
    ]);
  });

  it('rejects a body that is not an array', () => {
    expect(() => mapEnviosPerrosLocations({ data: [] }, '44630')).toThrow(
      EnviosPerrosError,
    );
  });
});

describe('mapEnviosPerrosBalance', () => {
  it.each([
    [{ balance: 0 }, 0],
    [{ balance: -12.34 }, -1234],
    [{ balance: 150.505 }, 15051],
    [{ balance: '99.9' }, 9990],
  ])('maps %j to %d cents', (body, cents) => {
    expect(mapEnviosPerrosBalance(body)).toEqual({
      amountCents: cents,
      currency: 'MXN',
    });
  });

  it.each([null, {}, { balance: 'abc' }, { balance: null }])(
    'rejects %j',
    (body) => {
      expect(() => mapEnviosPerrosBalance(body)).toThrow(EnviosPerrosError);
    },
  );
});

describe('EnviosPerrosClient — POS quote endpoints (pos-orders-shipping / T2)', () => {
  it('POSTs /v3/rates with the JSON body and returns the raw answer', async () => {
    const calls: Call[] = [];
    const answer = [{ summary: 'DHL Express', available: true, details: {} }];
    const body = {
      package: { type: 'Box', depth: 30, width: 20, height: 15, weight: 2.5 },
      originZipCode: '06000',
      destinationZipCode: '44630',
    };
    const result = await client(() => jsonResponse(200, answer), calls).rates(
      body,
    );
    expect(result).toEqual(answer);
    expect(calls[0].url).toBe(
      'https://staging-app.enviosperros.com/api/v3/rates',
    );
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(calls[0].init.body as string)).toEqual(body);
    expect(calls[0].init.headers).toMatchObject({
      Authorization: 'Bearer secret-token',
      'Content-Type': 'application/json',
    });
  });

  it('a 422 on /v3/rates is a provider error without the body', async () => {
    const error = await client(() =>
      jsonResponse(422, { message: 'El campo origin zip code es inválido' }),
    )
      .rates({})
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EnviosPerrosError);
    expect((error as Error).message).not.toContain('inválido');
  });

  it('GETs /v3/insurance/commodities and maps { data: [...] }', async () => {
    const calls: Call[] = [];
    const result = await client(
      () =>
        jsonResponse(200, {
          data: [
            {
              id: 1631,
              description: 'MEDICAMENTOS DE PATENTE',
              category: 'FARMACÉUTICA',
            },
            { id: 'bad', description: 'x' },
            { id: 1624, description: '  ', category: 'X' },
          ],
        }),
      calls,
    ).insuranceCommodities();
    expect(calls[0].url).toBe(
      'https://staging-app.enviosperros.com/api/v3/insurance/commodities',
    );
    expect(result).toEqual([
      {
        id: 1631,
        description: 'MEDICAMENTOS DE PATENTE',
        category: 'FARMACÉUTICA',
      },
    ]);
  });

  it('passes the caller abort signal to fetch', async () => {
    const controller = new AbortController();
    const calls: Call[] = [];
    const pending = client(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          call.init.signal!.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
      calls,
    ).rates({}, controller.signal);
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(EnviosPerrosError);
    expect(calls[0].init.signal!.aborted).toBe(true);
  });
});

describe('provider text cap (verify 9dcd10f6 / D3)', () => {
  it('caps at 300 code points, never splitting an emoji at the boundary', () => {
    const text = `${'a'.repeat(299)}🐶tail`;
    const capped = boundEnviosPerrosText(`  ${text}  `)!;
    expect(Array.from(capped)).toHaveLength(300);
    expect(capped.endsWith('🐶')).toBe(true);
    expect(capped).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(enviosPerrosErrorText(JSON.stringify({ message: text }))).toBe(
      capped,
    );
  });

  it('blank after trim → null', () => {
    expect(boundEnviosPerrosText('   ')).toBeNull();
  });
});

/**
 * Live incident 2026-12-02 (Log L37) — `POST /v3/labels` quotes, charges and
 * generates with the carrier in one call; the 10 s read timeout cut it while
 * EP still created and charged the label. Money-moving calls get their own,
 * longer bound (`labelTimeoutMs`); reads keep `requestTimeoutMs`.
 */
describe('EnviosPerrosClient timeouts per call kind', () => {
  function timed(labelTimeoutMs?: number, quoteTimeoutMs?: number) {
    const asked: Array<{ path: string; ms: number }> = [];
    let lastPath = '';
    const instance = new EnviosPerrosClient({
      baseUrl: 'https://staging-app.enviosperros.com/api',
      apiToken: 'secret-token',
      requestTimeoutMs: 10_000,
      ...(labelTimeoutMs === undefined ? {} : { labelTimeoutMs }),
      ...(quoteTimeoutMs === undefined ? {} : { quoteTimeoutMs }),
      fetch: (url) => {
        lastPath = new URL(url).pathname;
        asked[asked.length - 1].path = lastPath;
        return Promise.resolve(
          jsonResponse(200, url.endsWith('/balance') ? { balance: 1 } : []),
        );
      },
      timeoutSignal: (ms) => {
        asked.push({ path: '', ms });
        return new AbortController().signal;
      },
    });
    return { instance, asked };
  }

  it('createLabel, cancelLabels and requestPickup use labelTimeoutMs', async () => {
    const { instance, asked } = timed(60_000);
    await instance.createLabel({});
    await instance.cancelLabels(['TN1']);
    await instance.requestPickup('TN1', { pickupAt: '2026-12-03' });
    expect(asked).toEqual([
      { path: '/api/v3/labels', ms: 60_000 },
      { path: '/api/v3/labels', ms: 60_000 },
      { path: '/api/v3/labels/TN1/pickup', ms: 60_000 },
    ]);
  });

  it('other reads keep requestTimeoutMs (10 s)', async () => {
    const { instance, asked } = timed(60_000, 25_000);
    await instance.insuranceCommodities().catch(() => undefined);
    await instance.balance();
    await instance.locations('44630');
    await instance.tracking('TN1');
    await instance.downloadLabel('TN1', 'thermal');
    await instance.downloadPolicy('TN1');
    expect(asked.map((a) => a.ms)).toEqual([
      10_000, 10_000, 10_000, 10_000, 10_000, 10_000,
    ]);
  });

  it('POST /v3/rates uses quoteTimeoutMs (live 2026-12-02, Log L41: ~7–7.6 s)', async () => {
    const { instance, asked } = timed(60_000, 25_000);
    await instance.rates({});
    await instance.locations('44630');
    await instance.balance();
    expect(asked).toEqual([
      { path: '/api/v3/rates', ms: 25_000 },
      { path: '/api/v3/locations', ms: 10_000 },
      { path: '/api/v3/balance', ms: 10_000 },
    ]);
  });

  it('defaults quoteTimeoutMs to 25 s when not given', async () => {
    const { instance, asked } = timed();
    await instance.rates({});
    expect(asked.map((a) => a.ms)).toEqual([25_000]);
  });

  it('defaults labelTimeoutMs to 60 s when not given', async () => {
    const { instance, asked } = timed();
    await instance.createLabel({});
    expect(asked.map((a) => a.ms)).toEqual([60_000]);
  });

  it('a label call outlasting the read timeout is not cut at 10 s (fake timers)', async () => {
    jest.useFakeTimers();
    try {
      const instance = new EnviosPerrosClient({
        baseUrl: 'https://staging-app.enviosperros.com/api',
        apiToken: 'secret-token',
        requestTimeoutMs: 10_000,
        labelTimeoutMs: 60_000,
        timeoutSignal: (ms) => {
          const controller = new AbortController();
          setTimeout(() => controller.abort(), ms);
          return controller.signal;
        },
        fetch: (_url, init) =>
          new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(
              () => resolve(jsonResponse(200, { trackingNumber: 'TN1' })),
              25_000,
            );
            init.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new Error('aborted'));
            });
          }),
      });
      const label = instance.createLabel({});
      await jest.advanceTimersByTimeAsync(25_000);
      await expect(label).resolves.toEqual({
        status: 200,
        body: { trackingNumber: 'TN1' },
      });

      const read = instance.balance().catch((e: unknown) => e);
      await jest.advanceTimersByTimeAsync(10_000);
      const error = await read;
      expect(error).toBeInstanceOf(EnviosPerrosError);
      expect((error as EnviosPerrosError).code).toBe('PROVIDER_TIMEOUT');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('EnviosPerrosClient rates timeout (live 2026-12-02, Log L41)', () => {
  function slow(answerAfterMs: number) {
    return new EnviosPerrosClient({
      baseUrl: 'https://staging-app.enviosperros.com/api',
      apiToken: 'secret-token',
      requestTimeoutMs: 10_000,
      quoteTimeoutMs: 25_000,
      timeoutSignal: (ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
      },
      fetch: (_url, init) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(
            () => resolve(jsonResponse(200, [])),
            answerAfterMs,
          );
          init.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          });
        }),
    });
  }

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('a 12 s POST /v3/rates is no longer cut at the 10 s read bound', async () => {
    const rates = slow(12_000).rates({});
    await jest.advanceTimersByTimeAsync(12_000);
    await expect(rates).resolves.toEqual([]);
  });

  it('POST /v3/rates still times out at quoteTimeoutMs as PROVIDER_TIMEOUT', async () => {
    const rates = slow(60_000)
      .rates({})
      .catch((e: unknown) => e);
    await jest.advanceTimersByTimeAsync(25_000);
    const error = await rates;
    expect(error).toBeInstanceOf(EnviosPerrosError);
    expect((error as EnviosPerrosError).code).toBe('PROVIDER_TIMEOUT');
  });

  it('a caller abort cancels a slow POST /v3/rates immediately', async () => {
    const caller = new AbortController();
    const rates = slow(60_000)
      .rates({}, caller.signal)
      .catch((e: unknown) => e);
    await jest.advanceTimersByTimeAsync(1_000);
    caller.abort();
    const error = await rates;
    expect(error).toBeInstanceOf(EnviosPerrosError);
    expect((error as EnviosPerrosError).code).not.toBe('PROVIDER_TIMEOUT');
  });
});
