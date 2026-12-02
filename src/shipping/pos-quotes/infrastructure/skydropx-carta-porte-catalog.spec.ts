/**
 * pos-orders-shipping / T4 (S5, Log L44) — Skydropx Carta Porte catalogs
 * (`GET /api/v1/shipments/consignment_notes`, `GET /api/v1/shipments/packagings`)
 * against a fake requester: no provider is ever called.
 */
import {
  SkydropxError,
  type SkydropxRequester,
  type SkydropxResponse,
} from '../../quotes/infrastructure/skydropx/skydropx-http.client';
import { ShippingProviderError } from '../../providers/domain/shipping-provider';
import {
  SKYDROPX_PACKAGINGS_PER_PAGE,
  SkydropxCartaPorteCatalog,
} from './skydropx-carta-porte-catalog';

class FakeRequester implements SkydropxRequester {
  readonly calls: Array<{ method: string; path: string; timeoutMs?: number }> =
    [];
  constructor(
    private readonly answer: (path: string) => SkydropxResponse | Error,
  ) {}

  request(
    method: 'GET' | 'POST',
    path: string,
    _body?: unknown,
    _signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<SkydropxResponse> {
    this.calls.push({ method, path, timeoutMs });
    const outcome = this.answer(path);
    return outcome instanceof Error
      ? Promise.reject(outcome)
      : Promise.resolve(outcome);
  }
}

const meta = (current: number, next: number | null, totalPages = 1) => ({
  current_page: current,
  next_page: next,
  prev_page: current > 1 ? current - 1 : null,
  total_pages: totalPages,
  total_count: 0,
});

const query = (path: string) =>
  Object.fromEntries(new URL(`https://x${path}`).searchParams.entries());

describe('SkydropxCartaPorteCatalog', () => {
  describe('productCodes', () => {
    it('looks an exact code up by consignment_note and maps the rows', async () => {
      const http = new FakeRequester(() => ({
        status: 200,
        body: {
          data: [
            {
              consignment_note: '10121800',
              description: 'Alimento para perros y gatos',
            },
          ],
          meta: meta(1, null),
        },
      }));
      const catalog = new SkydropxCartaPorteCatalog(http, 4000);
      expect(
        await catalog.productCodes({ consignmentNote: '10121800' }, 30),
      ).toEqual([
        { code: '10121800', description: 'Alimento para perros y gatos' },
      ]);
      expect(http.calls).toHaveLength(1);
      const [call] = http.calls;
      expect(call.method).toBe('GET');
      expect(call.path.startsWith('/api/v1/shipments/consignment_notes?')).toBe(
        true,
      );
      expect(query(call.path)).toEqual({
        consignment_note: '10121800',
        page: '1',
        per_page: '30',
      });
      expect(call.timeoutMs).toBe(4000);
    });

    it('searches by description, skips malformed rows and caps the answer', async () => {
      const rows = Array.from({ length: 40 }, (_, i) => ({
        consignment_note: String(10121800 + i),
        description: `Comida ${i}`,
      }));
      const http = new FakeRequester(() => ({
        status: 200,
        body: {
          data: [
            { consignment_note: 123, description: 'bad' },
            { consignment_note: '10101502', description: '' },
            ...rows,
          ],
          meta: meta(1, 2, 2),
        },
      }));
      const catalog = new SkydropxCartaPorteCatalog(http, 4000);
      const items = await catalog.productCodes({ description: 'perro' }, 30);
      expect(items).toHaveLength(30);
      expect(items[0]).toEqual({ code: '10121800', description: 'Comida 0' });
      expect(query(http.calls[0].path)).toEqual({
        description: 'perro',
        page: '1',
        per_page: '30',
      });
    });

    it('a malformed answer is a PROVIDER_ERROR', async () => {
      const http = new FakeRequester(() => ({ status: 200, body: { x: 1 } }));
      const error = await new SkydropxCartaPorteCatalog(http, 4000)
        .productCodes({ description: 'perro' }, 30)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ShippingProviderError);
      expect((error as ShippingProviderError).code).toBe('PROVIDER_ERROR');
    });

    it.each([
      [new SkydropxError('answered 401', 401), 'PROVIDER_AUTH_FAILED'],
      [new SkydropxError('answered 403', 403), 'PROVIDER_AUTH_FAILED'],
      [new SkydropxError('answered 500', 500), 'PROVIDER_ERROR'],
      [new SkydropxError('deadline reached', null), 'PROVIDER_TIMEOUT'],
      [
        Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
        'PROVIDER_TIMEOUT',
      ],
      [new TypeError('fetch failed'), 'PROVIDER_ERROR'],
    ])('normalizes %p to %s', async (thrown, code) => {
      const http = new FakeRequester(() => thrown);
      const error = await new SkydropxCartaPorteCatalog(http, 4000)
        .productCodes({ description: 'perro' }, 30)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ShippingProviderError);
      expect((error as ShippingProviderError).code).toBe(code);
      // Never the raw provider text.
      expect((error as Error).message).not.toContain('fetch failed');
    });
  });

  describe('packagings', () => {
    it('follows meta.next_page with the largest page size and dedupes codes', async () => {
      const pages: Record<string, unknown> = {
        '1': {
          data: [
            { code: '4G', name: 'Caja de cartón' },
            { code: '1A1', name: 'Bidón de acero' },
          ],
          meta: meta(1, 2, 2),
        },
        '2': {
          data: [
            { code: '4G', name: 'Caja de cartón' },
            { code: '5H4', name: 'Bolsa de película de plástico' },
            { code: '', name: 'sin código' },
          ],
          meta: meta(2, null, 2),
        },
      };
      const http = new FakeRequester((path) => ({
        status: 200,
        body: pages[query(path).page],
      }));
      const items = await new SkydropxCartaPorteCatalog(
        http,
        4000,
      ).packagings();
      expect(items).toEqual([
        { code: '4G', name: 'Caja de cartón' },
        { code: '1A1', name: 'Bidón de acero' },
        { code: '5H4', name: 'Bolsa de película de plástico' },
      ]);
      expect(http.calls.map((c) => query(c.path))).toEqual([
        { page: '1', per_page: String(SKYDROPX_PACKAGINGS_PER_PAGE) },
        { page: '2', per_page: String(SKYDROPX_PACKAGINGS_PER_PAGE) },
      ]);
      expect(
        http.calls.every((c) =>
          c.path.startsWith('/api/v1/shipments/packagings?'),
        ),
      ).toBe(true);
    });

    it('stops at the page bound even when next_page never ends', async () => {
      let page = 0;
      const http = new FakeRequester(() => {
        page += 1;
        return {
          status: 200,
          body: {
            data: [{ code: `C${page}`, name: `n${page}` }],
            meta: meta(page, page + 1, 999),
          },
        };
      });
      const items = await new SkydropxCartaPorteCatalog(
        http,
        4000,
      ).packagings();
      expect(http.calls.length).toBeLessThanOrEqual(20);
      expect(items).toHaveLength(http.calls.length);
    });

    it('a failed page fails the whole catalog (never a partial list)', async () => {
      const http = new FakeRequester((path) =>
        query(path).page === '1'
          ? {
              status: 200,
              body: {
                data: [{ code: '4G', name: 'Caja de cartón' }],
                meta: meta(1, 2, 2),
              },
            }
          : new SkydropxError('answered 502', 502),
      );
      const error = await new SkydropxCartaPorteCatalog(http, 4000)
        .packagings()
        .catch((e: unknown) => e);
      expect((error as ShippingProviderError).code).toBe('PROVIDER_ERROR');
    });
  });
});
