/**
 * pos-orders-shipping / T4 (S5, Log L44) — Carta Porte selectors
 * (`GET /shipping/carta-porte/{product-codes,packagings,unit-codes}`).
 * The catalog source is a fake: no provider is ever called.
 */
import type { HttpException } from '@nestjs/common';
import { ShippingProviderError } from '../../providers/domain/shipping-provider';
import {
  CARTA_PORTE_PRODUCT_CODES_LIMIT,
  CartaPorteCatalogService,
  type CartaPorteCatalogSource,
} from './carta-porte-catalog.service';

const SANDBOX = 'https://sb-pro.skydropx.com';
const PRODUCTION = 'https://api-pro.skydropx.com';
const DAY_MS = 24 * 60 * 60 * 1000;

function fakeSource() {
  return {
    productCodes: jest.fn<
      ReturnType<CartaPorteCatalogSource['productCodes']>,
      Parameters<CartaPorteCatalogSource['productCodes']>
    >(),
    packagings: jest.fn<
      ReturnType<CartaPorteCatalogSource['packagings']>,
      Parameters<CartaPorteCatalogSource['packagings']>
    >(),
  };
}

function service(
  source: CartaPorteCatalogSource | null,
  extra: {
    baseUrl?: string | null;
    nodeEnv?: string;
    allowProductionReads?: string | null;
    now?: () => number;
    maxCachedQueries?: number;
  } = {},
) {
  return new CartaPorteCatalogService(source, {
    baseUrl: extra.baseUrl === undefined ? SANDBOX : extra.baseUrl,
    nodeEnv: extra.nodeEnv ?? 'test',
    allowProductionReads: extra.allowProductionReads ?? null,
    now: extra.now,
    maxCachedQueries: extra.maxCachedQueries,
  });
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('expected a failure');
    },
    (e: unknown) => e as HttpException,
  );
const body = (error: HttpException) =>
  error.getResponse() as Record<string, unknown>;

describe('CartaPorteCatalogService', () => {
  describe('productCodes', () => {
    it('8 digits → exact consignment_note lookup', async () => {
      const source = fakeSource();
      source.productCodes.mockResolvedValue([
        { code: '10121800', description: 'Alimento para perros y gatos' },
      ]);
      expect(await service(source).productCodes(' 10121800 ')).toEqual({
        items: [
          { code: '10121800', description: 'Alimento para perros y gatos' },
        ],
        source: 'SKYDROPX',
      });
      expect(source.productCodes).toHaveBeenCalledWith(
        { consignmentNote: '10121800' },
        CARTA_PORTE_PRODUCT_CODES_LIMIT,
      );
    });

    it('anything else → description search (whitespace collapsed); 7 digits too', async () => {
      const source = fakeSource();
      source.productCodes.mockResolvedValue([]);
      const s = service(source);
      await s.productCodes('  comida   seca ');
      await s.productCodes('1012180');
      expect(source.productCodes.mock.calls).toEqual([
        [{ description: 'comida seca' }, 30],
        [{ description: '1012180' }, 30],
      ]);
    });

    it('caps the answer at 30 items', async () => {
      const source = fakeSource();
      source.productCodes.mockResolvedValue(
        Array.from({ length: 45 }, (_, i) => ({
          code: String(10000000 + i),
          description: `d${i}`,
        })),
      );
      const { items } = await service(source).productCodes('perro');
      expect(CARTA_PORTE_PRODUCT_CODES_LIMIT).toBe(30);
      expect(items).toHaveLength(30);
    });

    it('caches per query (case-insensitive) for 24 h', async () => {
      let now = 1_000;
      const source = fakeSource();
      source.productCodes.mockResolvedValue([
        { code: '10121801', description: 'Comida seca para perros' },
      ]);
      const s = service(source, { now: () => now });
      await s.productCodes('Perro');
      await s.productCodes('perro');
      now += DAY_MS - 1;
      await s.productCodes('PERRO ');
      expect(source.productCodes).toHaveBeenCalledTimes(1);
      now += 2;
      await s.productCodes('perro');
      expect(source.productCodes).toHaveBeenCalledTimes(2);
    });

    it('the cache is a bounded LRU', async () => {
      const source = fakeSource();
      source.productCodes.mockResolvedValue([]);
      const s = service(source, { maxCachedQueries: 2 });
      await s.productCodes('aa');
      await s.productCodes('bb');
      await s.productCodes('aa'); // hit → most recent
      await s.productCodes('cc'); // evicts bb
      expect(source.productCodes).toHaveBeenCalledTimes(3);
      await s.productCodes('aa');
      expect(source.productCodes).toHaveBeenCalledTimes(3);
      await s.productCodes('bb');
      expect(source.productCodes).toHaveBeenCalledTimes(4);
    });

    it('concurrent identical queries share one provider call', async () => {
      const source = fakeSource();
      let release!: () => void;
      source.productCodes.mockReturnValue(
        new Promise((resolve) => {
          release = () => resolve([{ code: '10121800', description: 'x' }]);
        }),
      );
      const s = service(source);
      const both = Promise.all([
        s.productCodes('perro'),
        s.productCodes('perro'),
      ]);
      release();
      const [a, b] = await both;
      expect(a).toEqual(b);
      expect(source.productCodes).toHaveBeenCalledTimes(1);
    });

    it.each([undefined, '', ' ', 'a', ' a ', ['perro'], 12])(
      '400 QUERY_TOO_SHORT for %p (provider never called)',
      async (q) => {
        const source = fakeSource();
        const error = await failure(service(source).productCodes(q));
        expect(error.getStatus()).toBe(400);
        expect(body(error)).toMatchObject({
          statusCode: 400,
          code: 'QUERY_TOO_SHORT',
          error: 'QUERY_TOO_SHORT',
        });
        expect(source.productCodes).not.toHaveBeenCalled();
      },
    );

    it('503 CARTA_PORTE_CATALOG_UNAVAILABLE PROVIDER_NOT_CONNECTED without Skydropx', async () => {
      for (const s of [
        service(null, { baseUrl: null }),
        service(fakeSource(), { baseUrl: null }),
      ]) {
        const error = await failure(s.productCodes('perro'));
        expect(error.getStatus()).toBe(503);
        expect(body(error)).toMatchObject({
          code: 'CARTA_PORTE_CATALOG_UNAVAILABLE',
          details: { provider: 'SKYDROPX', reason: 'PROVIDER_NOT_CONNECTED' },
        });
      }
    });

    it('honors the production read guard (contract §11.6)', async () => {
      const source = fakeSource();
      source.productCodes.mockResolvedValue([]);
      const error = await failure(
        service(source, { baseUrl: PRODUCTION }).productCodes('perro'),
      );
      expect(error.getStatus()).toBe(503);
      expect(body(error)).toMatchObject({
        code: 'CARTA_PORTE_CATALOG_UNAVAILABLE',
        details: { reason: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION' },
      });
      expect(source.productCodes).not.toHaveBeenCalled();
      await service(source, {
        baseUrl: PRODUCTION,
        allowProductionReads: 'true',
      }).productCodes('perro');
      await service(source, {
        baseUrl: PRODUCTION,
        nodeEnv: 'production',
      }).productCodes('perro');
      expect(source.productCodes).toHaveBeenCalledTimes(2);
    });

    it.each([
      [new ShippingProviderError('PROVIDER_TIMEOUT', 'x'), 'PROVIDER_TIMEOUT'],
      [
        new ShippingProviderError('PROVIDER_AUTH_FAILED', 'x', 401),
        'PROVIDER_AUTH_FAILED',
      ],
      [new Error('boom'), 'PROVIDER_ERROR'],
    ])(
      'provider failure %p → 503 with reason %s, never cached',
      async (thrown, reason) => {
        const source = fakeSource();
        source.productCodes.mockRejectedValueOnce(thrown);
        source.productCodes.mockResolvedValueOnce([]);
        const s = service(source);
        const error = await failure(s.productCodes('perro'));
        expect(error.getStatus()).toBe(503);
        expect(body(error)).toMatchObject({
          code: 'CARTA_PORTE_CATALOG_UNAVAILABLE',
          details: { provider: 'SKYDROPX', reason },
        });
        expect(JSON.stringify(body(error))).not.toContain('boom');
        expect(await s.productCodes('perro')).toEqual({
          items: [],
          source: 'SKYDROPX',
        });
      },
    );
  });

  describe('packagings', () => {
    it('answers the full catalog and caches it for 24 h', async () => {
      let now = 0;
      const source = fakeSource();
      source.packagings.mockResolvedValue([
        { code: '4G', name: 'Caja de cartón' },
        { code: '5H4', name: 'Bolsa de película de plástico' },
      ]);
      const s = service(source, { now: () => now });
      expect(await s.packagings()).toEqual({
        items: [
          { code: '4G', name: 'Caja de cartón' },
          { code: '5H4', name: 'Bolsa de película de plástico' },
        ],
        source: 'SKYDROPX',
      });
      now += DAY_MS - 1;
      await s.packagings();
      expect(source.packagings).toHaveBeenCalledTimes(1);
      now += 2;
      await s.packagings();
      expect(source.packagings).toHaveBeenCalledTimes(2);
    });

    it('not connected / guard / provider failure → 503 with reason (failure not cached)', async () => {
      expect(
        body(await failure(service(null, { baseUrl: null }).packagings())),
      ).toMatchObject({
        code: 'CARTA_PORTE_CATALOG_UNAVAILABLE',
        details: { reason: 'PROVIDER_NOT_CONNECTED' },
      });
      const source = fakeSource();
      expect(
        body(
          await failure(service(source, { baseUrl: PRODUCTION }).packagings()),
        ),
      ).toMatchObject({
        details: { reason: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION' },
      });
      expect(source.packagings).not.toHaveBeenCalled();

      source.packagings.mockRejectedValueOnce(
        new ShippingProviderError('PROVIDER_ERROR', 'x', 502),
      );
      source.packagings.mockResolvedValueOnce([
        { code: '4G', name: 'Caja de cartón' },
      ]);
      const s = service(source);
      const error = await failure(s.packagings());
      expect(error.getStatus()).toBe(503);
      expect(body(error)).toMatchObject({
        details: { reason: 'PROVIDER_ERROR' },
      });
      expect((await s.packagings()).items).toHaveLength(1);
    });
  });

  describe('unitCodes', () => {
    it('is a static SAT c_ClaveUnidad list, available without Skydropx', () => {
      const { items, source } = service(null, { baseUrl: null }).unitCodes();
      expect(source).toBe('SAT');
      const byCode = Object.fromEntries(items.map((i) => [i.code, i.name]));
      expect(byCode).toMatchObject({
        H87: 'Pieza',
        XBX: 'Caja',
        KGM: 'Kilogramo',
        XPK: 'Paquete',
        XUN: 'Unidad',
      });
      expect(new Set(items.map((i) => i.code)).size).toBe(items.length);
      for (const { code } of items) expect(code).toMatch(/^[A-Z0-9]{1,3}$/);
      expect(items[0].code).toBe('H87');
    });
  });
});
