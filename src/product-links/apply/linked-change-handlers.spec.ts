/**
 * linked-products / T5 (S12, doc 75 §5.1, §5.3) — what each key reads from a
 * branch's snapshot, what the source must have to be copied, and which write
 * of the normal edit routes it becomes in the target (the SOURCE's value).
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { parseChangeKeys } from './linked-change-keys';
import { fieldView, linkedToken } from './linked-change-view';
import {
  KEY_1,
  KEY_2,
  LIST_DEFAULT,
  LIST_MAYOREO,
  snapshot,
  variant,
} from './test-support/snapshot-fixture';

const one = (key: string) => parseChangeKeys([key])[0];

const withVariants = (tenantId: string) =>
  snapshot(
    tenantId,
    `p-${tenantId}`,
    { hasVariants: true },
    {
      hasVariants: true,
      variants: [
        variant(
          `v1-${tenantId}`,
          KEY_1,
          { sku: 'RES-1', priceCents: 900, purchaseCost: 300 },
          { [LIST_MAYOREO]: { priceCents: 800, tiers: [] } },
        ),
        variant(`vx-${tenantId}`, null, { name: 'Sin vínculo' }),
      ],
    },
  );

describe('linked change handlers (linked-products T5, S12)', () => {
  describe('read', () => {
    it('reads product fields, price lists and linked variants; an unlinked variant is missing', () => {
      const s = withVariants('norte');
      s.priceLists[LIST_MAYOREO] = {
        priceCents: 9000,
        tiers: [{ minQuantity: 10, priceCents: 8500 }],
      };
      const read = (key: string) => {
        const c = one(key);
        return c.handler.read(s, c);
      };
      expect(read('name')).toEqual({ found: true, value: 'Croquetas 2kg' });
      expect(read(`priceList:${LIST_MAYOREO}`)).toEqual({
        found: true,
        value: {
          priceCents: 9000,
          tiers: [{ minQuantity: 10, priceCents: 8500 }],
        },
      });
      expect(read(`priceList:${KEY_2}`)).toEqual({ found: true, value: null });
      expect(read(`variant:${KEY_1}:sku`)).toEqual({
        found: true,
        value: 'RES-1',
      });
      expect(read(`variant:${KEY_1}:price:${LIST_MAYOREO}`)).toEqual({
        found: true,
        value: { priceCents: 800, tiers: [] },
      });
      expect(read(`variant:${KEY_1}:price:${LIST_DEFAULT}`)).toEqual({
        found: true,
        value: null,
      });
      expect(read(`variant:${KEY_2}:sku`)).toEqual({ found: false });
      expect(read(`variant:${KEY_2}:price:${LIST_MAYOREO}`)).toEqual({
        found: false,
      });
    });
  });

  describe('sourceProblem', () => {
    it('refuses a price list or a variant the source does not have', () => {
      const s = withVariants('centro');
      const problem = (key: string) => {
        const c = one(key);
        return c.handler.sourceProblem(s, c);
      };
      expect(problem('name')).toBeNull();
      expect(problem(`priceList:${LIST_DEFAULT}`)).toBeNull();
      expect(problem(`priceList:${LIST_MAYOREO}`)).toMatch(/no price list/);
      expect(problem(`variant:${KEY_1}:name`)).toBeNull();
      expect(problem(`variant:${KEY_2}:name`)).toMatch(/no variant/);
      expect(problem(`variant:${KEY_2}:price:${LIST_DEFAULT}`)).toMatch(
        /no variant/,
      );
    });
  });

  describe('write', () => {
    const target = withVariants('norte');

    it('turns product fields into the PATCH /products/:id body', () => {
      const write = (key: string, value: unknown) => {
        const c = one(key);
        return c.handler.write(c, value, target);
      };
      expect(write('name', 'Croquetas')).toEqual([
        { op: 'updateProduct', dto: { name: 'Croquetas' } },
      ]);
      expect(
        write('purchaseCost', { mode: 'GROSS', netCents: 1, grossCents: 116 }),
      ).toEqual([
        {
          op: 'updateProduct',
          dto: { purchaseCost: { mode: 'GROSS', valueCents: 116 } },
        },
      ]);
      // PATCH ignores a null sku / barcode: an empty string clears it.
      expect(write('sku', null)).toEqual([
        { op: 'updateProduct', dto: { sku: '' } },
      ]);
      expect(write('barcode', null)).toEqual([
        { op: 'updateProduct', dto: { barcode: '' } },
      ]);
      expect(write('supportedCatalogPriceListIds', [LIST_DEFAULT])).toEqual([
        {
          op: 'updateProduct',
          dto: { supportedCatalogPriceListIds: [LIST_DEFAULT] },
        },
      ]);
    });

    it('writes a price list (price + tiers) on the target row of that list', () => {
      const c = one(`priceList:${LIST_DEFAULT}`);
      expect(
        c.handler.write(
          c,
          { priceCents: 9900, tiers: [{ minQuantity: 5, priceCents: 9000 }] },
          target,
        ),
      ).toEqual([
        {
          op: 'updatePriceList',
          priceListRowId: 'pl-default-norte',
          dto: {
            priceCents: 9900,
            tierPrices: [{ minQuantity: 5, priceCents: 9000 }],
          },
        },
      ]);
    });

    it('refuses a price list the target product does not have', () => {
      const c = one(`priceList:${LIST_MAYOREO}`);
      expect(() =>
        c.handler.write(c, { priceCents: 1, tiers: [] }, target),
      ).toThrow(InvalidArgumentError);
    });

    it('writes variant fields on the linked variant of the target', () => {
      const write = (key: string, value: unknown) => {
        const c = one(key);
        return c.handler.write(c, value, target);
      };
      expect(write(`variant:${KEY_1}:sku`, null)).toEqual([
        { op: 'updateVariant', variantId: 'v1-norte', dto: { sku: null } },
      ]);
      expect(write(`variant:${KEY_1}:purchaseCost`, 450)).toEqual([
        {
          op: 'updateVariant',
          variantId: 'v1-norte',
          dto: { purchaseNetCostCents: 450 },
        },
      ]);
      expect(write(`variant:${KEY_1}:priceCents`, 950)).toEqual([
        {
          op: 'upsertVariantPrice',
          variantId: 'v1-norte',
          priceListRowId: 'pl-default-norte',
          dto: { priceCents: 950 },
        },
      ]);
      expect(write(`variant:${KEY_1}:priceCents`, null)).toEqual([
        {
          op: 'removeVariantPrice',
          variantId: 'v1-norte',
          priceListRowId: 'pl-default-norte',
        },
      ]);
      expect(
        write(`variant:${KEY_1}:price:${LIST_DEFAULT}`, {
          priceCents: 970,
          tiers: [{ minQuantity: 3, priceCents: 960 }],
        }),
      ).toEqual([
        {
          op: 'upsertVariantPrice',
          variantId: 'v1-norte',
          priceListRowId: 'pl-default-norte',
          dto: {
            priceCents: 970,
            tierPrices: [{ minQuantity: 3, priceCents: 960 }],
          },
        },
      ]);
    });
  });

  describe('fieldView and token', () => {
    it('shows value, missing, or redacted cost', () => {
      const s = withVariants('norte');
      const view = (key: string, canReadCost: boolean) =>
        fieldView(one(key), s, canReadCost);
      expect(view('name', false)).toEqual({ value: 'Croquetas 2kg' });
      expect(view('purchaseCost', false)).toEqual({ redacted: true });
      expect(view('purchaseCost', true)).toEqual({
        value: { mode: 'NET', netCents: 5000, grossCents: 5800 },
      });
      expect(view(`variant:${KEY_1}:purchaseCost`, false)).toEqual({
        redacted: true,
      });
      expect(view(`variant:${KEY_2}:purchaseCost`, false)).toEqual({
        missing: true,
      });
    });

    it('is stable for the same values in any key order and changes with any value', () => {
      const s = withVariants('norte');
      const views = (keys: string[], snap = s) =>
        Object.fromEntries(
          parseChangeKeys(keys).map((c) => [c.key, fieldView(c, snap, true)]),
        );
      const a = linkedToken('norte', 'p-norte', views(['name', 'priceCents']));
      const b = linkedToken('norte', 'p-norte', views(['priceCents', 'name']));
      expect(a).toBe(b);
      expect(typeof a).toBe('string');
      expect(a.length).toBeGreaterThan(10);

      const changed = withVariants('norte');
      changed.fields.priceCents = 12000;
      expect(
        linkedToken('norte', 'p-norte', views(['name', 'priceCents'], changed)),
      ).not.toBe(a);
      expect(
        linkedToken('sur', 'p-norte', views(['name', 'priceCents'])),
      ).not.toBe(a);
    });
  });
});
