/**
 * linked-products / T3 (S1, S2, S3, S10) — pure rules of a copy: request-level
 * 400s, the CreateProductDto built from the source (SAME / CUSTOM, stock per
 * branch), variant pairing and the error → reason mapping.
 */
import { Prisma } from '@prisma/client';
import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  EntityAlreadyExistsError,
  InvalidArgumentError,
  BusinessRuleViolationError,
} from '../../shared/domain/domain-error';
import { VariantCombinationDuplicateError } from '../../products/domain/variant-axes';
import {
  assertCopyTargets,
  buildCopyPayload,
  classifyCopyError,
  pairVariants,
  resolveBodyVariantIds,
} from './linked-copy-payload';
import type {
  SourceSnapshot,
  SourceVariantSnapshot,
} from './linked-copy.types';

const PUBLICO = '11111111-1111-4111-8111-111111111111';
const MAYOREO = '22222222-2222-4222-8222-222222222222';

function source(overrides: Partial<SourceSnapshot> = {}): SourceSnapshot {
  return {
    id: 'src-1',
    tenantId: 'centro',
    name: 'Croquetas 2kg',
    location: 'Pasillo 1',
    description: 'Alimento',
    type: 'PRODUCT',
    sku: 'CRO-2',
    barcode: '7501234567890',
    unit: 'UNIDAD',
    satKey: '10121800',
    categoryId: 'cat-1',
    brandId: 'brand-1',
    sellInPos: true,
    includeInOnlineCatalog: true,
    hidePriceInOnlineCatalog: false,
    onlineStockPresentation: null,
    onlineStockPresentationCustomQty: null,
    requiresPrescription: false,
    chargeProductTaxes: true,
    ivaRate: 'IVA_16',
    iepsRate: 'NO_APLICA',
    purchaseCostMode: 'NET',
    purchaseNetCostCents: 5000,
    purchaseGrossCostCents: 5800,
    useStock: true,
    useLotsAndExpirations: false,
    minQuantity: 2,
    hasVariants: false,
    soldInBulk: false,
    axes: [],
    variants: [],
    priceLists: [
      {
        globalPriceListId: PUBLICO,
        isDefault: true,
        priceCents: 10000,
        tiers: [],
      },
      {
        globalPriceListId: MAYOREO,
        isDefault: false,
        priceCents: 9000,
        tiers: [{ minQuantity: 10, priceCents: 8500 }],
      },
    ],
    catalogPriceListIds: [MAYOREO],
    serviceDetail: null,
    packaging: null,
    images: [],
    presentations: [],
    ...overrides,
  };
}

function variant(
  id: string,
  values: string[],
  extra: Partial<SourceVariantSnapshot> = {},
): SourceVariantSnapshot {
  return {
    id,
    tenantId: 'centro',
    name: values.join(' / '),
    option: 'Tamaño',
    value: values[0],
    combinationKey: values.map((v) => v.toLowerCase()).join('\u001f'),
    sku: null,
    barcode: null,
    minQuantity: 0,
    purchaseNetCostCents: null,
    catalogPublishMode: 'INHERIT',
    onlineStockPresentation: null,
    onlineStockPresentationCustomQty: null,
    packaging: null,
    optionValues: values.map((value, i) => ({ axisId: `ax-${i}`, value })),
    prices: [{ globalPriceListId: PUBLICO, priceCents: 0, tiers: [] }],
    ...extra,
  };
}

const variantSource = () =>
  source({
    hasVariants: true,
    sku: null,
    barcode: null,
    axes: [
      { id: 'ax-0', name: 'Tamaño' },
      { id: 'ax-1', name: 'Color' },
    ],
    variants: [
      variant('v-chico', ['Chico', 'Azul'], {
        sku: 'CRO-CH',
        prices: [{ globalPriceListId: PUBLICO, priceCents: 7000, tiers: [] }],
      }),
      variant('v-grande', ['Grande', 'Azul'], { barcode: '7500000000017' }),
    ],
  });

describe('assertCopyTargets (doc 75 §10, request-level 400s)', () => {
  const code = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidArgumentError);
      return (error as InvalidArgumentError).code;
    }
    return 'NO_ERROR';
  };

  it('accepts distinct other branches, target-level lots and per-variant stock', () => {
    expect(
      code(() =>
        assertCopyTargets('centro', [
          { tenantId: 'norte', mode: 'SAME', initialStock: 5 },
          {
            tenantId: 'sur',
            mode: 'CUSTOM',
            overrides: { priceCents: 12000, location: 'Pasillo 3' },
            lots: [
              { lotNumber: 'L1', quantity: 3, expirationDate: '2027-01-01' },
            ],
            variants: [
              {
                ref: { index: 0 },
                initialStock: 2,
                overrides: { priceCents: 9900 },
              },
            ],
          },
        ]),
      ),
    ).toBe('NO_ERROR');
  });

  it.each([[null], [undefined], [{}], ['norte']])(
    'refuses targets that are not a list (%j) with INVALID_ARGUMENT',
    (targets) => {
      expect(code(() => assertCopyTargets('centro', targets as never))).toBe(
        'INVALID_ARGUMENT',
      );
    },
  );

  it('refuses the session branch as a target', () => {
    expect(
      code(() =>
        assertCopyTargets('centro', [{ tenantId: 'centro', mode: 'SAME' }]),
      ),
    ).toBe('LINKED_TARGET_IS_SOURCE');
  });

  it('refuses the same branch twice', () => {
    expect(
      code(() =>
        assertCopyTargets('centro', [
          { tenantId: 'norte', mode: 'SAME' },
          { tenantId: 'norte', mode: 'CUSTOM' },
        ]),
      ),
    ).toBe('LINKED_TARGET_DUPLICATE');
  });

  it.each([
    [{ overrides: { quantity: 3 } }],
    [{ overrides: { lots: [] } }],
    [{ overrides: { quantity: null } }],
    [{ variants: [{ ref: { index: 0 }, overrides: { quantity: 1 } }] }],
    [{ variants: [{ ref: { index: 0 }, overrides: { lots: [] } }] }],
  ])('refuses stock inside overrides %j (stock never propagates)', (extra) => {
    expect(
      code(() =>
        assertCopyTargets('centro', [
          { tenantId: 'norte', mode: 'CUSTOM', ...extra } as never,
        ]),
      ),
    ).toBe('LINKED_STOCK_NOT_PROPAGATED');
  });

  it.each([
    [{ overrides: { variants: [] } }],
    [{ overrides: { hasVariants: true } }],
    [{ overrides: { axes: [] } }],
    [{ overrides: { priceCents: -1 } }],
    [{ overrides: { notAField: 1 } }],
    [{ variants: [{ ref: {}, initialStock: 1 }] }],
    [{ variants: [{ ref: { index: 0, sourceVariantId: 'x' } }] }],
    [{ variants: [{ ref: { index: 0 }, overrides: { name: 'x' } }] }],
  ])(
    'refuses invalid overrides / refs %j with 400 INVALID_ARGUMENT',
    (extra) => {
      expect(
        code(() =>
          assertCopyTargets('centro', [
            { tenantId: 'norte', mode: 'CUSTOM', ...extra } as never,
          ]),
        ),
      ).toBe('INVALID_ARGUMENT');
    },
  );
});

describe('buildCopyPayload (S2 SAME / CUSTOM, S3 stock per branch)', () => {
  it('SAME copies every field of the source, without its stock (null initialStock = 0)', () => {
    const { dto, variants, fields } = buildCopyPayload(
      source({ serviceDetail: null }),
      {
        tenantId: 'norte',
        mode: 'SAME',
        initialStock: null,
        overrides: { name: 'ignored' },
      },
    );
    expect(dto).toEqual({
      name: 'Croquetas 2kg',
      location: 'Pasillo 1',
      description: 'Alimento',
      type: 'PRODUCT',
      sku: 'CRO-2',
      barcode: '7501234567890',
      unit: 'UNIDAD',
      satKey: '10121800',
      categoryId: 'cat-1',
      brandId: 'brand-1',
      sellInPos: true,
      includeInOnlineCatalog: true,
      hidePriceInOnlineCatalog: false,
      supportedCatalogPriceListIds: [MAYOREO],
      requiresPrescription: false,
      chargeProductTaxes: true,
      ivaRate: 'IVA_16',
      iepsRate: 'NO_APLICA',
      purchaseCost: { mode: 'NET', valueCents: 5000 },
      useStock: true,
      useLotsAndExpirations: false,
      minQuantity: 2,
      hasVariants: false,
      priceCents: 10000,
      priceLists: [
        {
          priceListId: MAYOREO,
          priceCents: 9000,
          tierPrices: [{ minQuantity: 10, priceCents: 8500 }],
        },
      ],
      quantity: 0,
    });
    expect(variants).toEqual([]);
    expect(fields).toEqual([]);
  });

  it('SAME uses the GROSS cost when the source stores it gross, and the given initial stock', () => {
    const { dto } = buildCopyPayload(source({ purchaseCostMode: 'GROSS' }), {
      tenantId: 'norte',
      mode: 'SAME',
      initialStock: 5,
    });
    expect(dto.purchaseCost).toEqual({ mode: 'GROSS', valueCents: 5800 });
    expect(dto.quantity).toBe(5);
  });

  it('CUSTOM applies overrides on top of the copy and reports their keys', () => {
    const { dto, fields } = buildCopyPayload(source(), {
      tenantId: 'sur',
      mode: 'CUSTOM',
      overrides: { priceCents: 12000, location: 'Pasillo 3', sku: 'CRO-2-SUR' },
    });
    expect(dto).toMatchObject({
      name: 'Croquetas 2kg',
      priceCents: 12000,
      location: 'Pasillo 3',
      sku: 'CRO-2-SUR',
      quantity: 0,
    });
    expect(fields).toEqual(['priceCents', 'location', 'sku']);
  });

  it('copies the source images unless CUSTOM overrides.images gives the branch its own', () => {
    const same = buildCopyPayload(source(), {
      tenantId: 'norte',
      mode: 'SAME',
      overrides: { images: [{ url: 'https://x.test/a.png' }] },
    });
    expect(same.copySourceImages).toBe(true);
    expect(same.dto).not.toHaveProperty('images');
    const own = buildCopyPayload(source(), {
      tenantId: 'norte',
      mode: 'CUSTOM',
      overrides: { images: [{ url: 'https://x.test/a.png' }] },
    });
    expect(own.copySourceImages).toBe(false);
    expect(own.dto.images).toEqual([{ url: 'https://x.test/a.png' }]);
  });

  it('keeps a PUBLICO tier list and gives it the (overridden) PUBLICO price', () => {
    const withTiers = source();
    withTiers.priceLists[0].tiers = [{ minQuantity: 5, priceCents: 9500 }];
    const { dto } = buildCopyPayload(withTiers, {
      tenantId: 'sur',
      mode: 'CUSTOM',
      overrides: { priceCents: 12000 },
    });
    expect(dto.priceLists?.[0]).toEqual({
      priceListId: PUBLICO,
      priceCents: 12000,
      tierPrices: [{ minQuantity: 5, priceCents: 9500 }],
    });
  });

  it('leaves out the price lists create already writes (0 without tiers): one write per list that differs, whatever the number of global lists', () => {
    const many = source();
    for (let i = 0; i < 50; i += 1) {
      many.priceLists.push({
        globalPriceListId: `idle-${i}`,
        isDefault: false,
        priceCents: 0,
        tiers: [],
      });
    }
    many.priceLists.push({
      globalPriceListId: 'tiers-only',
      isDefault: false,
      priceCents: 0,
      tiers: [{ minQuantity: 3, priceCents: 0 }],
    });
    const { dto } = buildCopyPayload(many, { tenantId: 'norte', mode: 'SAME' });
    expect(dto.priceLists?.map((l) => l.priceListId)).toEqual([
      MAYOREO,
      'tiers-only',
    ]);
  });

  it('copies a SERVICE without inventory fields and with its service detail', () => {
    const { dto } = buildCopyPayload(
      source({
        type: 'SERVICE',
        sku: null,
        barcode: null,
        brandId: null,
        useStock: false,
        serviceDetail: { capacity: 4, notes: null },
      }),
      { tenantId: 'norte', mode: 'SAME' },
    );
    expect(dto).toMatchObject({
      type: 'SERVICE',
      serviceDetail: { capacity: 4 },
    });
    expect(dto).not.toHaveProperty('sku');
    expect(dto).not.toHaveProperty('barcode');
    expect(dto).not.toHaveProperty('brandId');
  });

  it('copies axes and variants with their option values; per-variant stock by id or body index, default 0', () => {
    const src = variantSource();
    const { dto, variants } = buildCopyPayload(
      src,
      {
        tenantId: 'norte',
        mode: 'SAME',
        variants: [
          { ref: { index: 1 }, initialStock: 4 },
          { ref: { sourceVariantId: 'v-chico' }, initialStock: null },
        ],
      },
      ['v-chico', 'v-grande'],
    );
    expect(dto.axes).toEqual([{ name: 'Tamaño' }, { name: 'Color' }]);
    expect(dto.variants).toEqual([
      {
        options: [
          { axis: 'Tamaño', value: 'Chico' },
          { axis: 'Color', value: 'Azul' },
        ],
        sku: 'CRO-CH',
        minQuantity: 0,
        quantity: 0,
      },
      {
        options: [
          { axis: 'Tamaño', value: 'Grande' },
          { axis: 'Color', value: 'Azul' },
        ],
        barcode: '7500000000017',
        minQuantity: 0,
        quantity: 4,
      },
    ]);
    expect(dto).not.toHaveProperty('quantity');
    expect(variants.map((v) => v.source.id)).toEqual(['v-chico', 'v-grande']);
  });

  it('CUSTOM variant overrides change that variant only; priceCents goes to its PUBLICO price', () => {
    const { dto, variants } = buildCopyPayload(variantSource(), {
      tenantId: 'sur',
      mode: 'CUSTOM',
      variants: [
        {
          ref: { sourceVariantId: 'v-grande' },
          overrides: { sku: 'CRO-GR-SUR', priceCents: 9900 },
        },
      ],
    });
    expect(dto.variants?.[1]).toMatchObject({ sku: 'CRO-GR-SUR' });
    expect(dto.variants?.[0]).toMatchObject({ sku: 'CRO-CH' });
    expect(variants[1].prices).toEqual([
      { globalPriceListId: PUBLICO, priceCents: 9900, tiers: [] },
    ]);
    expect(variants[0].prices).toEqual([
      { globalPriceListId: PUBLICO, priceCents: 7000, tiers: [] },
    ]);
  });

  it('SAME ignores per-variant overrides but keeps per-variant stock', () => {
    const { dto, variants } = buildCopyPayload(variantSource(), {
      tenantId: 'sur',
      mode: 'SAME',
      variants: [
        {
          ref: { sourceVariantId: 'v-grande' },
          initialStock: 1,
          overrides: { sku: 'X' },
        },
      ],
    });
    expect(dto.variants?.[1]).toMatchObject({ quantity: 1 });
    expect(dto.variants?.[1]).not.toHaveProperty('sku');
    expect(variants[1].prices[0].priceCents).toBe(0);
  });

  it('copies a name-only variant by its name', () => {
    const { dto } = buildCopyPayload(
      source({
        hasVariants: true,
        variants: [
          variant('v-1', ['Rojo'], {
            option: null,
            value: null,
            combinationKey: null,
            optionValues: [],
            name: 'Rojo',
          }),
        ],
      }),
      { tenantId: 'norte', mode: 'SAME' },
    );
    expect(dto.axes).toBeUndefined();
    expect(dto.variants).toEqual([
      { name: 'Rojo', minQuantity: 0, quantity: 0 },
    ]);
  });

  it('puts the target lots on a lot-tracked product', () => {
    const lots = [
      { lotNumber: 'L-1', quantity: 3, expirationDate: '2027-01-01' },
    ];
    const { dto } = buildCopyPayload(source({ useLotsAndExpirations: true }), {
      tenantId: 'norte',
      mode: 'SAME',
      lots,
    });
    expect(dto.lots).toEqual(lots);
    expect(dto).not.toHaveProperty('quantity');
  });

  it.each([
    [
      'an unknown source variant',
      { variants: [{ ref: { sourceVariantId: 'nope' } }] },
      variantSource(),
    ],
    [
      'a body index out of range',
      { variants: [{ ref: { index: 7 } }] },
      variantSource(),
    ],
    [
      'the same variant twice',
      {
        variants: [
          { ref: { sourceVariantId: 'v-chico' } },
          { ref: { index: 0 } },
        ],
      },
      variantSource(),
    ],
    [
      'variant entries on a product without variants',
      { variants: [{ ref: { index: 0 } }] },
      source(),
    ],
    [
      'a product-level stock on a variant product',
      { initialStock: 3 },
      variantSource(),
    ],
    [
      'a product-level stock on a lot-tracked product',
      { initialStock: 3 },
      source({ useLotsAndExpirations: true }),
    ],
  ])(
    'rejects %s as a per-branch VALIDATION (InvalidArgumentError)',
    (_label, extra, src) => {
      expect(() =>
        buildCopyPayload(
          src,
          { tenantId: 'norte', mode: 'SAME', ...extra } as never,
          ['v-chico', 'v-grande'],
        ),
      ).toThrow(InvalidArgumentError);
    },
  );
});

describe('buildCopyPayload — cost without read:ProductCost in the session (T7, S9)', () => {
  it('copies the product and variant costs with copyCost (the default); nothing to warn', () => {
    const plain = buildCopyPayload(source(), {
      tenantId: 'norte',
      mode: 'SAME',
    });
    expect(plain.dto.purchaseCost).toEqual({ mode: 'NET', valueCents: 5000 });
    expect(plain.costNotCopied).toBe(false);
    const withCost = variantSource();
    withCost.variants[0].purchaseNetCostCents = 300;
    const v = buildCopyPayload(
      withCost,
      { tenantId: 'norte', mode: 'SAME' },
      undefined,
      { copyCost: true },
    );
    expect(v.dto.variants?.[0]).toMatchObject({ purchaseNetCostCents: 300 });
    expect(v.costNotCopied).toBe(false);
  });

  it('SAME without copyCost: no product or variant cost, costNotCopied when the source had one', () => {
    const withCost = variantSource();
    withCost.variants[0].purchaseNetCostCents = 300;
    const v = buildCopyPayload(
      withCost,
      { tenantId: 'norte', mode: 'SAME' },
      undefined,
      { copyCost: false },
    );
    expect(v.dto).not.toHaveProperty('purchaseCost');
    expect(v.dto.variants?.[0]).not.toHaveProperty('purchaseNetCostCents');
    expect(v.costNotCopied).toBe(true);

    // Only a variant cost.
    const variantOnly = variantSource();
    variantOnly.purchaseNetCostCents = 0;
    variantOnly.purchaseGrossCostCents = 0;
    variantOnly.variants[1].purchaseNetCostCents = 120;
    expect(
      buildCopyPayload(
        variantOnly,
        { tenantId: 'norte', mode: 'SAME' },
        undefined,
        { copyCost: false },
      ).costNotCopied,
    ).toBe(true);

    // No cost anywhere: nothing dropped, nothing to warn.
    const none = buildCopyPayload(
      source({ purchaseNetCostCents: 0, purchaseGrossCostCents: 0 }),
      { tenantId: 'norte', mode: 'SAME' },
      undefined,
      { copyCost: false },
    );
    expect(none.dto).not.toHaveProperty('purchaseCost');
    expect(none.costNotCopied).toBe(false);
  });

  it('CUSTOM without copyCost keeps the costs the person sent; warns only for what was dropped', () => {
    const own = buildCopyPayload(
      source(),
      {
        tenantId: 'sur',
        mode: 'CUSTOM',
        overrides: { purchaseCost: { mode: 'NET', valueCents: 4200 } },
      },
      undefined,
      { copyCost: false },
    );
    expect(own.dto.purchaseCost).toEqual({ mode: 'NET', valueCents: 4200 });
    expect(own.costNotCopied).toBe(false);

    const withCost = variantSource();
    withCost.purchaseNetCostCents = 0;
    withCost.purchaseGrossCostCents = 0;
    withCost.variants[0].purchaseNetCostCents = 300;
    withCost.variants[1].purchaseNetCostCents = 310;
    const mixed = buildCopyPayload(
      withCost,
      {
        tenantId: 'sur',
        mode: 'CUSTOM',
        variants: [
          {
            ref: { sourceVariantId: 'v-chico' },
            overrides: { purchaseNetCostCents: 250 },
          },
        ],
      },
      undefined,
      { copyCost: false },
    );
    expect(mixed.dto.variants?.[0]).toMatchObject({
      purchaseNetCostCents: 250,
    });
    expect(mixed.dto.variants?.[1]).not.toHaveProperty('purchaseNetCostCents');
    expect(mixed.costNotCopied).toBe(true);

    withCost.variants[1].purchaseNetCostCents = null;
    expect(
      buildCopyPayload(
        withCost,
        {
          tenantId: 'sur',
          mode: 'CUSTOM',
          variants: [
            {
              ref: { sourceVariantId: 'v-chico' },
              overrides: { purchaseNetCostCents: 250 },
            },
          ],
        },
        undefined,
        { copyCost: false },
      ).costNotCopied,
    ).toBe(false);
  });
});

describe('buildCopyPayload — bulk («granel») sources (T3b, doc 73)', () => {
  // A bulk source stores every quantity in base units (grams): min 2 kg,
  // custom online quantity 5 kg, MAYOREO «desde 10 kg».
  const bulkSource = (extra: Partial<SourceSnapshot> = {}) =>
    source({
      unit: 'KILOGRAMO',
      soldInBulk: true,
      minQuantity: 2000,
      onlineStockPresentation: 'CUSTOM_QUANTITY',
      onlineStockPresentationCustomQty: 5000,
      priceLists: [
        {
          globalPriceListId: PUBLICO,
          isDefault: true,
          priceCents: 10000,
          tiers: [{ minQuantity: 5000, priceCents: 9500 }],
        },
        {
          globalPriceListId: MAYOREO,
          isDefault: false,
          priceCents: 9000,
          tiers: [{ minQuantity: 10000, priceCents: 8500 }],
        },
      ],
      ...extra,
    });

  it('creates it at scale 1 with no quantities and defers the exact base-unit values (min, custom qty, tiers, initial stock) to after the conversion', () => {
    const { dto, bulk } = buildCopyPayload(bulkSource(), {
      tenantId: 'norte',
      mode: 'SAME',
      initialStock: 12400,
    });
    expect(dto).toMatchObject({
      unit: 'KILOGRAMO',
      quantity: 0,
      minQuantity: 0,
      onlineStockPresentation: 'CUSTOM_QUANTITY',
      onlineStockPresentationCustomQty: 0,
      priceCents: 10000,
    });
    expect(dto.priceLists).toEqual([
      { priceListId: PUBLICO, priceCents: 10000, tierPrices: [] },
      { priceListId: MAYOREO, priceCents: 9000, tierPrices: [] },
    ]);
    expect(bulk).toEqual({
      minQuantity: 2000,
      onlineStockPresentationCustomQty: 5000,
      priceListTiers: [
        {
          globalPriceListId: PUBLICO,
          tiers: [{ minQuantity: 5000, priceCents: 9500 }],
        },
        {
          globalPriceListId: MAYOREO,
          tiers: [{ minQuantity: 10000, priceCents: 8500 }],
        },
      ],
      initialStock: 12400,
      lots: [],
    });
  });

  it('CUSTOM overrides of bulk quantities are base units too and are deferred as given', () => {
    const { dto, bulk } = buildCopyPayload(bulkSource(), {
      tenantId: 'sur',
      mode: 'CUSTOM',
      overrides: { minQuantity: 500, onlineStockPresentationCustomQty: 250 },
    });
    expect(dto).toMatchObject({
      minQuantity: 0,
      onlineStockPresentationCustomQty: 0,
    });
    expect(bulk).toMatchObject({
      minQuantity: 500,
      onlineStockPresentationCustomQty: 250,
      initialStock: 0,
    });
  });

  it('defers per-variant min and initial stock of a bulk variant product', () => {
    const src = bulkSource({
      hasVariants: true,
      sku: null,
      barcode: null,
      onlineStockPresentation: null,
      onlineStockPresentationCustomQty: null,
      axes: [{ id: 'ax-0', name: 'Sabor' }],
      variants: [variant('v-res', ['Res'], { minQuantity: 1500 })],
    });
    const { dto, variants, bulk } = buildCopyPayload(src, {
      tenantId: 'norte',
      mode: 'SAME',
      variants: [{ ref: { sourceVariantId: 'v-res' }, initialStock: 2500 }],
    });
    expect(dto.variants?.[0]).toMatchObject({ minQuantity: 0, quantity: 0 });
    expect(variants[0]).toMatchObject({
      minQuantity: 1500,
      initialStock: 2500,
    });
    expect(bulk).toMatchObject({ initialStock: 0 });
  });

  it('creates the lots of a lot-tracked bulk product empty and defers their base-unit stock', () => {
    const { dto, bulk } = buildCopyPayload(
      bulkSource({ useLotsAndExpirations: true }),
      {
        tenantId: 'norte',
        mode: 'SAME',
        lots: [
          { lotNumber: 'L-1', quantity: 7000, expirationDate: '2027-01-01' },
        ],
      },
    );
    expect(dto.lots).toEqual([
      { lotNumber: 'L-1', quantity: 0, expirationDate: '2027-01-01' },
    ]);
    expect(bulk?.lots).toEqual([{ lotNumber: 'L-1', quantity: 7000 }]);
  });

  it.each([
    ['initialStock', { initialStock: 1.5 }, bulkSource()],
    [
      'a lot quantity',
      {
        lots: [
          { lotNumber: 'L-1', quantity: 0.5, expirationDate: '2027-01-01' },
        ],
      },
      bulkSource({ useLotsAndExpirations: true }),
    ],
  ])(
    'rejects a non-integer %s for a bulk product (base units) as VALIDATION',
    (_label, extra, src) => {
      expect(() =>
        buildCopyPayload(src, {
          tenantId: 'norte',
          mode: 'SAME',
          ...extra,
        } as never),
      ).toThrow(/base units/);
    },
  );

  it('has no bulk plan for a product sold by units; variant plans still carry min and stock', () => {
    const { bulk, variants } = buildCopyPayload(variantSource(), {
      tenantId: 'norte',
      mode: 'SAME',
      variants: [{ ref: { sourceVariantId: 'v-chico' }, initialStock: 3 }],
    });
    expect(bulk).toBeNull();
    expect(variants[0]).toMatchObject({ minQuantity: 0, initialStock: 3 });
  });
});

describe('resolveBodyVariantIds (alsoCreateIn ref.index)', () => {
  it('maps body positions to the created source variants by combination, whatever the read order', () => {
    const src = variantSource();
    src.variants.reverse();
    expect(
      resolveBodyVariantIds(src, [
        {
          options: [
            { axis: 'color', value: 'azul' },
            { axis: 'Tamaño', value: ' chico ' },
          ],
        },
        {
          options: [
            { axis: 'Tamaño', value: 'Grande' },
            { axis: 'Color', value: 'Azul' },
          ],
        },
      ]),
    ).toEqual(['v-chico', 'v-grande']);
  });

  it('maps name-only variants by name / sku / barcode, twins in order', () => {
    const plain = (id: string, name: string, sku: string | null = null) =>
      variant(id, [name], {
        option: null,
        value: null,
        combinationKey: null,
        optionValues: [],
        name,
        sku,
      });
    const src = source({
      hasVariants: true,
      variants: [
        plain('a', 'Rojo'),
        plain('b', 'Rojo'),
        plain('c', 'Rojo', 'R-1'),
      ],
    });
    expect(
      resolveBodyVariantIds(src, [
        { name: 'Rojo', sku: 'r-1 ' },
        { name: ' Rojo' },
        { name: 'Rojo' },
        { name: 'Verde' },
      ]),
    ).toEqual(['c', 'a', 'b', undefined]);
  });
});

describe('pairVariants (source ↔ created target variants)', () => {
  it('pairs each planned variant with the created row of the same combination', () => {
    const { variants } = buildCopyPayload(variantSource(), {
      tenantId: 'norte',
      mode: 'SAME',
    });
    const pairs = pairVariants(variants, [
      {
        id: 't-grande',
        tenantId: 'norte',
        name: 'Grande / Azul',
        combinationKey: variants[1].signature.slice(2),
        sku: null,
        barcode: '7500000000017',
      },
      {
        id: 't-chico',
        tenantId: 'norte',
        name: 'Chico / Azul',
        combinationKey: variants[0].signature.slice(2),
        sku: 'CRO-CH',
        barcode: null,
      },
    ]);
    expect(pairs.map((p) => [p.plan.source.id, p.target.id])).toEqual([
      ['v-chico', 't-chico'],
      ['v-grande', 't-grande'],
    ]);
  });

  it('pairs a CUSTOM-renamed SKU on a name-only variant by the planned SKU', () => {
    const src = source({
      hasVariants: true,
      variants: [
        variant('v-1', ['Rojo'], {
          option: null,
          value: null,
          combinationKey: null,
          optionValues: [],
          name: 'Rojo',
          sku: 'R-1',
        }),
      ],
    });
    const { variants } = buildCopyPayload(src, {
      tenantId: 'norte',
      mode: 'CUSTOM',
      variants: [
        { ref: { sourceVariantId: 'v-1' }, overrides: { sku: 'r-1-norte' } },
      ],
    });
    const pairs = pairVariants(variants, [
      {
        id: 't-1',
        tenantId: 'norte',
        name: 'Rojo',
        combinationKey: null,
        sku: 'R-1-NORTE',
        barcode: null,
      },
    ]);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].target.id).toBe('t-1');
  });
});

describe('classifyCopyError (doc 75 §4.3)', () => {
  it.each([
    [
      new EntityAlreadyExistsError('SKU', 'CRO-2'),
      { kind: 'SKU_TAKEN', sku: 'CRO-2' },
    ],
    [
      new EntityAlreadyExistsError('Barcode', '7501'),
      { kind: 'BARCODE_TAKEN', barcode: '7501' },
    ],
    [
      new InvalidArgumentError('variants[1].sku: SKU "CRO-CH" already exists'),
      { kind: 'SKU_TAKEN', sku: 'CRO-CH' },
    ],
    [
      new InvalidArgumentError(
        'variants[0].barcode: Barcode "750" already exists',
      ),
      { kind: 'BARCODE_TAKEN', barcode: '750' },
    ],
  ])('maps %s to a code conflict', (error, expected) => {
    expect(classifyCopyError(error)).toEqual(expected);
  });

  it.each([
    [
      new VariantCombinationDuplicateError('Chico'),
      'VARIANT_COMBINATION_DUPLICATE',
    ],
    [
      new InvalidArgumentError('Catalog price list selection is invalid'),
      'INVALID_ARGUMENT',
    ],
    [new BusinessRuleViolationError('nope', 'SOME_RULE'), 'SOME_RULE'],
    [
      new BadRequestException({
        error: 'SAT_KEY_NOT_FOUND',
        message: 'SAT key "x"',
      }),
      'SAT_KEY_NOT_FOUND',
    ],
  ])('maps %s to VALIDATION with the create error code', (error, code) => {
    expect(classifyCopyError(error)).toMatchObject({
      kind: 'VALIDATION',
      code,
    });
  });

  it('maps the 409s of a bulk presentation (SKU_IN_USE / BARCODE_IN_USE) to SKU_TAKEN / BARCODE_TAKEN, with the presentation SKU or the barcode owner', () => {
    expect(
      classifyCopyError(
        new ConflictException({
          statusCode: 409,
          code: 'SKU_IN_USE',
          message: 'SKU "BOL-400" already exists',
          sku: 'BOL-400',
        }),
      ),
    ).toEqual({ kind: 'SKU_TAKEN', sku: 'BOL-400' });
    expect(
      classifyCopyError(
        new ConflictException({
          statusCode: 409,
          code: 'BARCODE_IN_USE',
          message: 'taken',
          owner: { productId: 'p-holder', variantId: null, name: 'X' },
        }),
      ),
    ).toEqual({
      kind: 'BARCODE_TAKEN',
      barcode: null,
      ownerProductId: 'p-holder',
    });
  });

  it('maps a unique-index race on a barcode to BARCODE_TAKEN without the value', () => {
    const race = new Prisma.PrismaClientKnownRequestError('dup', {
      code: 'P2002',
      clientVersion: 'x',
      meta: { target: ['tenantId', 'barcode'], modelName: 'Variant' },
    });
    expect(classifyCopyError(race)).toEqual({
      kind: 'BARCODE_TAKEN',
      barcode: null,
    });
  });

  it('maps anything else to UNEXPECTED', () => {
    expect(classifyCopyError(new Error('db down'))).toEqual({
      kind: 'UNEXPECTED',
    });
    expect(classifyCopyError('weird')).toEqual({ kind: 'UNEXPECTED' });
  });
});
