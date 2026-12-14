/**
 * linked-products / T3 (S5, S9) — orchestration of a copy per target branch:
 * authority first (membership, active branch, the permission POST /products
 * needs there), idempotency (ALREADY_LINKED), the normal create in the
 * target tenant as the real person, and one audit row per target.
 */
import { ConflictException, Logger } from '@nestjs/common';
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import { Prisma } from '@prisma/client';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import {
  EntityAlreadyExistsError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import { ProductLinkCopies } from './product-link-copies.service';
import { AlreadyLinkedError } from './product-link-copy.store';
import type { SourceSnapshot } from './linked-copy.types';

const ability = (...grants: Array<[string, string]>): AppAbility => {
  const builder = new AbilityBuilder<AppAbility>(createMongoAbility);
  for (const [action, subject] of grants)
    builder.can(action as never, subject as never);
  return builder.build();
};

function snapshot(overrides: Partial<SourceSnapshot> = {}): SourceSnapshot {
  return {
    id: 'src-1',
    tenantId: 'centro',
    name: 'Croquetas',
    location: null,
    description: null,
    type: 'PRODUCT',
    sku: 'CRO',
    barcode: '7501',
    unit: 'UNIDAD',
    satKey: null,
    categoryId: null,
    brandId: null,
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
    purchaseNetCostCents: 0,
    purchaseGrossCostCents: 0,
    useStock: true,
    useLotsAndExpirations: false,
    minQuantity: 0,
    hasVariants: false,
    soldInBulk: false,
    axes: [],
    variants: [],
    priceLists: [],
    catalogPriceListIds: [],
    serviceDetail: null,
    packaging: null,
    images: [],
    presentations: [],
    ...overrides,
  };
}

function sourceVariant(): SourceSnapshot['variants'][number] {
  return {
    id: 'v-src',
    tenantId: 'centro',
    name: 'Res',
    option: null,
    value: null,
    combinationKey: null,
    sku: null,
    barcode: null,
    minQuantity: 500,
    purchaseNetCostCents: null,
    catalogPublishMode: 'INHERIT',
    onlineStockPresentation: null,
    onlineStockPresentationCustomQty: null,
    packaging: null,
    optionValues: [],
    prices: [],
  };
}

function setup() {
  const scopes: Array<{
    step: string;
    tenantId: string;
    userId: string;
    inTx: boolean;
  }> = [];
  let current: { tenantId: string; userId: string } | null = null;
  let inTx = false;
  const store = {
    loadSource: jest.fn().mockResolvedValue(snapshot()),
    findGroup: jest.fn().mockResolvedValue(null),
    recordEvent: jest.fn().mockResolvedValue(undefined),
    findSkuOwner: jest.fn().mockResolvedValue('owner-sku'),
    findBarcodeOwner: jest.fn().mockResolvedValue('owner-barcode'),
    finishCopyInTx: jest.fn((): Promise<unknown> => {
      scopes.push({ step: 'link', ...current!, inTx });
      return Promise.resolve({
        groupId: 'g-1',
        eventId: 'ev-1',
        variants: [],
        lots: [],
      });
    }),
    appendEventWarning: jest.fn().mockResolvedValue(undefined),
    createImages: jest.fn((): Promise<unknown> => {
      scopes.push({ step: 'images', ...current!, inTx });
      return Promise.resolve();
    }),
  };
  const authority = {
    accessIn: jest.fn().mockResolvedValue({
      kind: 'OK',
      ability: ability(['create', 'Product'], ['read', 'Product']),
    }),
    // T7 — the person's ability in the SESSION (source) branch.
    abilityIn: jest
      .fn()
      .mockResolvedValue(ability(['read', 'Product'], ['read', 'ProductCost'])),
  };
  const runner = {
    runAsUser: jest.fn(
      async (tenantId: string, userId: string, fn: () => Promise<unknown>) => {
        const previous = current;
        current = { tenantId, userId };
        try {
          return await fn();
        } finally {
          current = previous;
        }
      },
    ),
  };
  const tenantPrisma = {
    runInTransaction: jest.fn(async (fn: () => Promise<unknown>) => {
      inTx = true;
      try {
        return await fn();
      } finally {
        inTx = false;
      }
    }),
  };
  const products = {
    create: jest.fn((): Promise<unknown> => {
      scopes.push({ step: 'create', ...current!, inTx });
      return Promise.resolve({ id: 'new-product' });
    }),
    remove: jest.fn((): Promise<unknown> => {
      scopes.push({ step: 'remove', ...current!, inTx });
      return Promise.resolve();
    }),
  };
  const bulk = {
    convert: jest.fn((): Promise<unknown> => {
      scopes.push({ step: 'convert', ...current!, inTx });
      return Promise.resolve({});
    }),
  };
  const presentations = {
    create: jest.fn((): Promise<unknown> => {
      scopes.push({ step: 'presentation', ...current!, inTx });
      return Promise.resolve({});
    }),
  };
  const journal = {
    recordInitial: jest.fn((): Promise<unknown> => {
      scopes.push({ step: 'initial-stock', ...current!, inTx });
      return Promise.resolve();
    }),
  };
  let fileSeq = 0;
  const files = {
    copyAndRegister: jest.fn(
      (input: { ownerType: string; ownerId: string }): Promise<unknown> => {
        scopes.push({ step: 'copy-file', ...current!, inTx });
        fileSeq += 1;
        return Promise.resolve({
          id: `file-new-${fileSeq}`,
          url: `https://cdn/${input.ownerType}/${input.ownerId}/new-${fileSeq}.jpg`,
        });
      },
    ),
    delete: jest.fn<Promise<unknown>, [string]>((): Promise<unknown> => {
      scopes.push({ step: 'delete-file', ...current!, inTx });
      return Promise.resolve();
    }),
  };
  const service = new ProductLinkCopies(
    store as never,
    authority as never,
    runner as never,
    tenantPrisma as never,
    products as never,
    bulk as never,
    presentations as never,
    journal as never,
    files as never,
  );
  return {
    service,
    store,
    authority,
    runner,
    tenantPrisma,
    products,
    bulk,
    presentations,
    journal,
    files,
    scopes,
  };
}

const copyOne = (
  ctx: ReturnType<typeof setup>,
  target: Record<string, unknown> = { tenantId: 'norte', mode: 'SAME' },
) =>
  ctx.service.copy({
    actorId: 'user-ana',
    sourceTenantId: 'centro',
    sourceProductId: 'src-1',
    targets: [target as never],
  });

describe('ProductLinkCopies.copy', () => {
  let errorLog: jest.SpyInstance;
  beforeEach(() => {
    errorLog = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('creates the copy through ProductsService.create in the TARGET tenant, as the real user, inside one transaction', async () => {
    const ctx = setup();
    ctx.store.findGroup.mockResolvedValueOnce(null).mockResolvedValueOnce({
      groupId: 'g-1',
      members: [
        { tenantId: 'centro', productId: 'src-1' },
        { tenantId: 'norte', productId: 'new-product' },
      ],
    });
    const outcome = await copyOne(ctx, {
      tenantId: 'norte',
      mode: 'SAME',
      initialStock: 5,
    });
    expect(outcome).toEqual({
      groupId: 'g-1',
      results: [
        { tenantId: 'norte', status: 'CREATED', productId: 'new-product' },
      ],
    });
    // create runs like POST /products (its own transaction, response built
    // after commit); the link step is a second transaction of the target.
    expect(ctx.scopes).toEqual([
      { step: 'create', tenantId: 'norte', userId: 'user-ana', inTx: false },
      { step: 'link', tenantId: 'norte', userId: 'user-ana', inTx: true },
    ]);
    expect(ctx.products.remove).not.toHaveBeenCalled();
    expect(ctx.products.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Croquetas', sku: 'CRO', quantity: 5 }),
    );
    expect(ctx.store.finishCopyInTx).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'user-ana',
        targetTenantId: 'norte',
        targetProductId: 'new-product',
        source: expect.objectContaining({
          id: 'src-1',
          tenantId: 'centro',
        }) as unknown,
      }),
    );
    // The CREATED audit row is written inside the transaction (finishCopyInTx).
    expect(ctx.store.recordEvent).not.toHaveBeenCalled();
  });

  describe("images (T3b): new files of the target, never the source's", () => {
    const withImages = () =>
      snapshot({
        hasVariants: true,
        variants: [sourceVariant()],
        images: [
          {
            variantId: null,
            url: 'https://cdn/Product/src-1/a.jpg',
            isMain: true,
            sortOrder: 0,
            file: {
              storageKey: 'Product/src-1/a.jpg',
              mimeType: 'image/jpeg',
              sizeBytes: 10,
            },
          },
          {
            variantId: null,
            url: 'https://elsewhere.example/b.png',
            isMain: false,
            sortOrder: 1,
            file: null,
          },
          {
            variantId: 'v-src',
            url: 'https://cdn/ProductVariant/v-src/c.jpg',
            isMain: true,
            sortOrder: 0,
            file: {
              storageKey: 'ProductVariant/v-src/c.jpg',
              mimeType: 'image/jpeg',
              sizeBytes: 20,
            },
          },
        ],
      });

    it('copies every stored image as a new file owned by the copy (or its variant), in the target as the user, after the link committed, keeping order and main flags', async () => {
      const ctx = setup();
      ctx.store.loadSource.mockResolvedValue(withImages());
      ctx.store.finishCopyInTx.mockResolvedValue({
        groupId: 'g-1',
        variants: [{ sourceVariantId: 'v-src', targetVariantId: 'v-new' }],
        lots: [],
      });
      const { results } = (await copyOne(ctx))!;
      expect(results[0]).toEqual({
        tenantId: 'norte',
        status: 'CREATED',
        productId: 'new-product',
      });
      expect(ctx.files.copyAndRegister.mock.calls.map((c) => c[0])).toEqual([
        {
          sourceStorageKey: 'Product/src-1/a.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 10,
          ownerType: 'Product',
          ownerId: 'new-product',
          uploadedBy: 'user-ana',
        },
        {
          sourceStorageKey: 'ProductVariant/v-src/c.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 20,
          ownerType: 'ProductVariant',
          ownerId: 'v-new',
          uploadedBy: 'user-ana',
        },
      ]);
      expect(ctx.store.createImages).toHaveBeenCalledWith(
        'norte',
        'new-product',
        [
          {
            variantId: null,
            fileId: 'file-new-1',
            url: 'https://cdn/Product/new-product/new-1.jpg',
            isMain: true,
            sortOrder: 0,
          },
          {
            variantId: null,
            fileId: null,
            url: 'https://elsewhere.example/b.png',
            isMain: false,
            sortOrder: 1,
          },
          {
            variantId: 'v-new',
            fileId: 'file-new-2',
            url: 'https://cdn/ProductVariant/v-new/new-2.jpg',
            isMain: true,
            sortOrder: 0,
          },
        ],
      );
      // After the link transaction committed, outside it, in the target.
      expect(ctx.store.finishCopyInTx.mock.invocationCallOrder[0]).toBeLessThan(
        ctx.files.copyAndRegister.mock.invocationCallOrder[0],
      );
      expect(
        ctx.scopes
          .filter((s) => ['copy-file', 'images'].includes(s.step))
          .map((s) => [s.step, s.tenantId, s.userId, s.inTx]),
      ).toEqual([
        ['copy-file', 'norte', 'user-ana', false],
        ['copy-file', 'norte', 'user-ana', false],
        ['images', 'norte', 'user-ana', false],
      ]);
    });

    it('keeps the copy without images and warns IMAGES_NOT_COPIED when a file copy fails, deleting the files already copied', async () => {
      const ctx = setup();
      ctx.store.loadSource.mockResolvedValue(withImages());
      ctx.store.finishCopyInTx.mockResolvedValue({
        groupId: 'g-1',
        eventId: 'ev-1',
        variants: [{ sourceVariantId: 'v-src', targetVariantId: 'v-new' }],
        lots: [],
      });
      ctx.files.copyAndRegister
        .mockResolvedValueOnce({ id: 'file-new-1', url: 'u1' })
        .mockRejectedValueOnce(new Error('storage down'));
      const { results } = (await copyOne(ctx))!;
      expect(results[0]).toEqual({
        tenantId: 'norte',
        status: 'CREATED',
        productId: 'new-product',
        warnings: ['IMAGES_NOT_COPIED'],
      });
      expect(ctx.store.createImages).not.toHaveBeenCalled();
      expect(ctx.files.delete).toHaveBeenCalledWith('file-new-1');
      expect(ctx.products.remove).not.toHaveBeenCalled();
      // T12 — the CREATED event (written in the link transaction) gets the
      // warning afterwards.
      expect(ctx.store.appendEventWarning).toHaveBeenCalledWith(
        'ev-1',
        'IMAGES_NOT_COPIED',
      );
    });

    it('warns IMAGES_NOT_COPIED when the image rows cannot be written, deleting every copied file', async () => {
      const ctx = setup();
      ctx.store.loadSource.mockResolvedValue(withImages());
      ctx.store.finishCopyInTx.mockResolvedValue({
        groupId: 'g-1',
        variants: [{ sourceVariantId: 'v-src', targetVariantId: 'v-new' }],
        lots: [],
      });
      ctx.store.createImages.mockRejectedValue(new Error('db down'));
      const { results } = (await copyOne(ctx))!;
      expect(results[0]).toMatchObject({ warnings: ['IMAGES_NOT_COPIED'] });
      expect(ctx.files.delete.mock.calls.map((c) => c[0])).toEqual([
        'file-new-1',
        'file-new-2',
      ]);
    });

    it('copies nothing and warns nothing for a source without images', async () => {
      const ctx = setup();
      const { results } = (await copyOne(ctx))!;
      expect(results[0]).not.toHaveProperty('warnings');
      expect(ctx.files.copyAndRegister).not.toHaveBeenCalled();
      expect(ctx.store.createImages).not.toHaveBeenCalled();
    });
  });

  describe('bulk selling (T3b): the copy stays «a granel»', () => {
    const bulkSource = () =>
      snapshot({
        unit: 'KILOGRAMO',
        soldInBulk: true,
        minQuantity: 2000,
        hasVariants: true,
        sku: null,
        barcode: null,
        variants: [sourceVariant()],
        presentations: [
          {
            variantId: 'v-src',
            name: 'Bolsa 400 g',
            baseQuantity: 400,
            fixedPriceCents: 3200,
            sku: 'BOL-400',
            barcode: '7501031311309',
            position: 0,
          },
        ],
      });

    it('converts the copy with ProductBulkService, journals its initial stock in base units and creates its presentations with BulkPresentationsService — in the target, as the user, in the link transaction', async () => {
      const ctx = setup();
      ctx.store.loadSource.mockResolvedValue(bulkSource());
      ctx.store.finishCopyInTx.mockImplementation((): Promise<unknown> => {
        ctx.scopes.push({
          step: 'link',
          tenantId: 'norte',
          userId: 'user-ana',
          inTx: true,
        });
        return Promise.resolve({
          groupId: 'g-1',
          variants: [{ sourceVariantId: 'v-src', targetVariantId: 'v-new' }],
          lots: [],
        });
      });
      const { results } = (await copyOne(ctx, {
        tenantId: 'norte',
        mode: 'SAME',
        variants: [{ ref: { sourceVariantId: 'v-src' }, initialStock: 2500 }],
      }))!;
      expect(results[0]).toEqual({
        tenantId: 'norte',
        status: 'CREATED',
        productId: 'new-product',
      });
      expect(ctx.bulk.convert).toHaveBeenCalledWith('new-product', {
        soldInBulk: true,
      });
      expect(ctx.journal.recordInitial).toHaveBeenCalledWith('new-product', [
        {
          bucket: {
            kind: 'VARIANT',
            productId: 'new-product',
            variantId: 'v-new',
          },
          delta: 2500,
        },
      ]);
      expect(ctx.presentations.create).toHaveBeenCalledWith('new-product', {
        name: 'Bolsa 400 g',
        baseQuantity: 400,
        fixedPriceCents: 3200,
        sku: 'BOL-400',
        barcode: '7501031311309',
        position: 0,
        variantId: 'v-new',
      });
      // create gets no stock; everything else happens in ONE transaction.
      expect(ctx.products.create).toHaveBeenCalledWith(
        expect.objectContaining({
          variants: [expect.objectContaining({ quantity: 0, minQuantity: 0 })],
        }),
      );
      expect(
        ctx.scopes.map((s) => [s.step, s.tenantId, s.userId, s.inTx]),
      ).toEqual([
        ['create', 'norte', 'user-ana', false],
        ['convert', 'norte', 'user-ana', true],
        ['link', 'norte', 'user-ana', true],
        ['initial-stock', 'norte', 'user-ana', true],
        ['presentation', 'norte', 'user-ana', true],
      ]);
      expect(ctx.store.finishCopyInTx).toHaveBeenCalledWith(
        expect.objectContaining({
          bulk: expect.objectContaining({ minQuantity: 2000 }) as unknown,
        }),
      );
    });

    it('journals the untracked and the lot initial stock of a bulk product in base units', async () => {
      const ctx = setup();
      ctx.store.loadSource.mockResolvedValue(
        snapshot({ unit: 'KILOGRAMO', soldInBulk: true }),
      );
      await copyOne(ctx, {
        tenantId: 'norte',
        mode: 'SAME',
        initialStock: 12400,
      });
      expect(ctx.journal.recordInitial).toHaveBeenCalledWith('new-product', [
        {
          bucket: { kind: 'PRODUCT_UNTRACKED', productId: 'new-product' },
          delta: 12400,
        },
      ]);

      const lots = setup();
      lots.store.loadSource.mockResolvedValue(
        snapshot({
          unit: 'KILOGRAMO',
          soldInBulk: true,
          useLotsAndExpirations: true,
        }),
      );
      lots.store.finishCopyInTx.mockResolvedValue({
        groupId: 'g-1',
        variants: [],
        lots: [{ id: 'lot-new', lotNumber: 'L-1' }],
      });
      await copyOne(lots, {
        tenantId: 'norte',
        mode: 'SAME',
        lots: [
          { lotNumber: 'L-1', quantity: 7000, expirationDate: '2027-01-01' },
        ],
      });
      expect(lots.journal.recordInitial).toHaveBeenCalledWith('new-product', [
        {
          bucket: { kind: 'LOT', productId: 'new-product', lotId: 'lot-new' },
          delta: 7000,
        },
      ]);
    });

    it('never converts nor creates presentations for a product sold by units', async () => {
      const ctx = setup();
      await copyOne(ctx, { tenantId: 'norte', mode: 'SAME', initialStock: 3 });
      expect(ctx.bulk.convert).not.toHaveBeenCalled();
      expect(ctx.presentations.create).not.toHaveBeenCalled();
      expect(ctx.journal.recordInitial).not.toHaveBeenCalled();
    });

    it('maps a presentation SKU taken in the target to SKU_TAKEN and removes the copy', async () => {
      const ctx = setup();
      ctx.store.loadSource.mockResolvedValue(bulkSource());
      ctx.store.finishCopyInTx.mockResolvedValue({
        groupId: 'g-1',
        variants: [{ sourceVariantId: 'v-src', targetVariantId: 'v-new' }],
        lots: [],
      });
      ctx.presentations.create.mockRejectedValue(
        new ConflictException({
          statusCode: 409,
          code: 'SKU_IN_USE',
          message: 'SKU "BOL-400" already exists',
          sku: 'BOL-400',
        }),
      );
      const { results } = (await copyOne(ctx))!;
      expect(results).toEqual([
        {
          tenantId: 'norte',
          status: 'SKIPPED',
          reason: 'SKU_TAKEN',
          conflictProductId: 'owner-sku',
        },
      ]);
      expect(ctx.store.findSkuOwner).toHaveBeenCalledWith('norte', 'BOL-400');
      expect(ctx.products.remove).toHaveBeenCalledWith('new-product');
    });

    it('maps a presentation barcode taken in the target to BARCODE_TAKEN with its owner product', async () => {
      const ctx = setup();
      ctx.store.loadSource.mockResolvedValue(bulkSource());
      ctx.store.finishCopyInTx.mockResolvedValue({
        groupId: 'g-1',
        variants: [{ sourceVariantId: 'v-src', targetVariantId: 'v-new' }],
        lots: [],
      });
      ctx.presentations.create.mockRejectedValue(
        new ConflictException({
          statusCode: 409,
          code: 'BARCODE_IN_USE',
          message: 'This barcode is already assigned',
          owner: { productId: 'p-holder', variantId: null, name: 'X' },
        }),
      );
      const { results } = (await copyOne(ctx))!;
      expect(results[0]).toEqual({
        tenantId: 'norte',
        status: 'SKIPPED',
        reason: 'BARCODE_TAKEN',
        conflictProductId: 'p-holder',
      });
      expect(ctx.products.remove).toHaveBeenCalledWith('new-product');
    });

    it('maps a refused conversion (e.g. a CUSTOM unit that cannot be bulk) to VALIDATION and removes the copy', async () => {
      const ctx = setup();
      ctx.store.loadSource.mockResolvedValue(bulkSource());
      ctx.bulk.convert.mockRejectedValue(
        new ConflictException({
          statusCode: 422,
          code: 'BULK_UNIT_NOT_ALLOWED',
          message:
            'Only products measured in KILOGRAMO or LITRO can be sold in bulk',
        }),
      );
      const { results } = (await copyOne(ctx))!;
      expect(results[0]).toMatchObject({
        status: 'SKIPPED',
        reason: 'VALIDATION',
        code: 'BULK_UNIT_NOT_ALLOWED',
      });
      expect(ctx.products.remove).toHaveBeenCalledWith('new-product');
    });
  });

  it.each([
    ['NOT_A_MEMBER', { kind: 'NOT_A_MEMBER' }],
    ['TENANT_INACTIVE', { kind: 'TENANT_INACTIVE' }],
    [
      'NO_PERMISSION',
      {
        kind: 'OK',
        ability: ability(['read', 'Product'], ['update', 'Product']),
      },
    ],
  ])(
    'skips %s without creating anything and audits it',
    async (reason, access) => {
      const ctx = setup();
      ctx.authority.accessIn.mockResolvedValue(access);
      const { results } = (await copyOne(ctx))!;
      expect(results).toEqual([
        { tenantId: 'norte', status: 'SKIPPED', reason },
      ]);
      expect(ctx.authority.accessIn).toHaveBeenCalledWith('user-ana', 'norte');
      expect(ctx.products.create).not.toHaveBeenCalled();
      expect(ctx.runner.runAsUser).not.toHaveBeenCalled();
      expect(ctx.store.recordEvent).toHaveBeenCalledWith({
        groupId: null,
        actorId: 'user-ana',
        sourceTenantId: 'centro',
        targetTenantId: 'norte',
        sourceProductId: 'src-1',
        targetProductId: null,
        fields: [],
        warnings: [],
        status: 'SKIPPED',
        reason,
        code: null,
      });
    },
  );

  it('only needs create:Product in the target (what POST /products requires), even with a barcode', async () => {
    const ctx = setup();
    ctx.authority.accessIn.mockResolvedValue({
      kind: 'OK',
      ability: ability(['create', 'Product']),
    });
    const { results } = (await copyOne(ctx))!;
    expect(results[0].status).toBe('CREATED');
  });

  it('is idempotent per branch: ALREADY_LINKED with the product there, nothing created', async () => {
    const ctx = setup();
    ctx.store.findGroup.mockResolvedValue({
      groupId: 'g-1',
      members: [
        { tenantId: 'centro', productId: 'src-1' },
        { tenantId: 'norte', productId: 'p-norte' },
      ],
    });
    const outcome = await copyOne(ctx);
    expect(outcome).toEqual({
      groupId: 'g-1',
      results: [
        {
          tenantId: 'norte',
          status: 'SKIPPED',
          reason: 'ALREADY_LINKED',
          productId: 'p-norte',
        },
      ],
    });
    expect(ctx.products.create).not.toHaveBeenCalled();
    expect(ctx.store.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: 'g-1',
        reason: 'ALREADY_LINKED',
        sourceProductId: 'src-1',
        // T12 — the product of that branch (shown only with read:Product).
        targetProductId: 'p-norte',
      }),
    );
  });

  it('maps a lost link race to ALREADY_LINKED and removes the copy it just created (as the user, in the target)', async () => {
    const ctx = setup();
    ctx.store.finishCopyInTx.mockRejectedValue(
      new AlreadyLinkedError('p-race'),
    );
    const { results } = (await copyOne(ctx))!;
    expect(results).toEqual([
      {
        tenantId: 'norte',
        status: 'SKIPPED',
        reason: 'ALREADY_LINKED',
        productId: 'p-race',
      },
    ]);
    expect(ctx.products.remove).toHaveBeenCalledWith('new-product');
    expect(ctx.scopes.at(-1)).toEqual({
      step: 'remove',
      tenantId: 'norte',
      userId: 'user-ana',
      inTx: false,
    });
  });

  it('removes the copy and reports FAILED UNEXPECTED when the link step fails otherwise (a retry then starts clean)', async () => {
    const ctx = setup();
    ctx.store.finishCopyInTx.mockRejectedValue(new Error('tx timeout'));
    const { results } = (await copyOne(ctx))!;
    expect(results).toEqual([
      { tenantId: 'norte', status: 'FAILED', reason: 'UNEXPECTED' },
    ]);
    expect(ctx.products.remove).toHaveBeenCalledWith('new-product');
    expect(ctx.store.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'FAILED', reason: 'UNEXPECTED' }),
    );
  });

  it('still reports FAILED UNEXPECTED (and logs) when removing the unlinked copy fails too', async () => {
    const ctx = setup();
    ctx.store.finishCopyInTx.mockRejectedValue(new Error('tx timeout'));
    ctx.products.remove.mockRejectedValue(new Error('remove failed'));
    const { results } = (await copyOne(ctx))!;
    expect(results).toEqual([
      { tenantId: 'norte', status: 'FAILED', reason: 'UNEXPECTED' },
    ]);
    expect(errorLog).toHaveBeenCalledTimes(2);
  });

  it('maps a unique violation on the link rows to ALREADY_LINKED after re-reading the group', async () => {
    const ctx = setup();
    ctx.store.finishCopyInTx.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', {
        code: 'P2002',
        clientVersion: 'x',
        meta: {
          modelName: 'ProductLinkMember',
          target: ['groupId', 'tenantId'],
        },
      }),
    );
    ctx.store.findGroup.mockResolvedValueOnce(null).mockResolvedValue({
      groupId: 'g-9',
      members: [{ tenantId: 'norte', productId: 'p-other' }],
    });
    const { results } = (await copyOne(ctx))!;
    expect(results).toEqual([
      {
        tenantId: 'norte',
        status: 'SKIPPED',
        reason: 'ALREADY_LINKED',
        productId: 'p-other',
      },
    ]);
    expect(ctx.products.remove).toHaveBeenCalledWith('new-product');
  });

  it('maps a taken SKU to SKU_TAKEN with the product holding it in the target', async () => {
    const ctx = setup();
    ctx.products.create.mockRejectedValue(
      new EntityAlreadyExistsError('SKU', 'CRO'),
    );
    const { results } = (await copyOne(ctx))!;
    expect(results).toEqual([
      {
        tenantId: 'norte',
        status: 'SKIPPED',
        reason: 'SKU_TAKEN',
        conflictProductId: 'owner-sku',
      },
    ]);
    expect(ctx.store.findSkuOwner).toHaveBeenCalledWith('norte', 'CRO');
  });

  it('maps a taken barcode to BARCODE_TAKEN with the product holding it', async () => {
    const ctx = setup();
    ctx.products.create.mockRejectedValue(
      new EntityAlreadyExistsError('Barcode', '7501'),
    );
    const { results } = (await copyOne(ctx))!;
    expect(results[0]).toMatchObject({
      reason: 'BARCODE_TAKEN',
      conflictProductId: 'owner-barcode',
    });
    expect(ctx.store.findBarcodeOwner).toHaveBeenCalledWith('norte', '7501');
  });

  it('maps a create validation error to VALIDATION with its code and message', async () => {
    const ctx = setup();
    ctx.products.create.mockRejectedValue(
      new InvalidArgumentError('Catalog price list selection is invalid'),
    );
    const { results } = (await copyOne(ctx))!;
    expect(results).toEqual([
      {
        tenantId: 'norte',
        status: 'SKIPPED',
        reason: 'VALIDATION',
        code: 'INVALID_ARGUMENT',
        message: 'Catalog price list selection is invalid',
      },
    ]);
    expect(ctx.store.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'SKIPPED',
        reason: 'VALIDATION',
        code: 'INVALID_ARGUMENT',
        targetProductId: null,
      }),
    );
  });

  it('maps a payload error (bad variant ref) to VALIDATION before any write', async () => {
    const ctx = setup();
    const { results } = (await copyOne(ctx, {
      tenantId: 'norte',
      mode: 'SAME',
      variants: [{ ref: { sourceVariantId: 'nope' } }],
    }))!;
    expect(results[0]).toMatchObject({
      status: 'SKIPPED',
      reason: 'VALIDATION',
    });
    expect(ctx.products.create).not.toHaveBeenCalled();
  });

  it('reports an unexpected error as FAILED UNEXPECTED, logs it and audits it', async () => {
    const ctx = setup();
    ctx.products.create.mockRejectedValue(new Error('connection reset'));
    const { results } = (await copyOne(ctx))!;
    expect(results).toEqual([
      { tenantId: 'norte', status: 'FAILED', reason: 'UNEXPECTED' },
    ]);
    expect(errorLog).toHaveBeenCalled();
    expect(ctx.store.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'FAILED', reason: 'UNEXPECTED' }),
    );
  });

  it('keeps going after one target fails and reports each branch separately', async () => {
    const ctx = setup();
    ctx.authority.accessIn
      .mockResolvedValueOnce({ kind: 'NOT_A_MEMBER' })
      .mockResolvedValueOnce({
        kind: 'OK',
        ability: ability(['create', 'Product']),
      });
    const outcome = await ctx.service.copy({
      actorId: 'user-ana',
      sourceTenantId: 'centro',
      sourceProductId: 'src-1',
      targets: [
        { tenantId: 'sur', mode: 'SAME' },
        { tenantId: 'norte', mode: 'SAME' },
      ],
    });
    expect(outcome!.results.map((r) => r.status)).toEqual([
      'SKIPPED',
      'CREATED',
    ]);
  });

  describe('groupId: only a real group (more than one member), like /linked and linkedBranchCount', () => {
    const singleton = {
      groupId: 'g-solo',
      members: [{ tenantId: 'centro', productId: 'src-1' }],
    };

    it('returns groupId null when every target is SKIPPED and the source group has only the source', async () => {
      const ctx = setup();
      ctx.store.findGroup.mockResolvedValue(singleton);
      ctx.authority.accessIn.mockResolvedValue({ kind: 'NOT_A_MEMBER' });
      const outcome = await copyOne(ctx);
      expect(outcome).toEqual({
        groupId: null,
        results: [
          { tenantId: 'norte', status: 'SKIPPED', reason: 'NOT_A_MEMBER' },
        ],
      });
    });

    it('returns groupId null for a singleton group after a SKU_TAKEN / FAILED target too', async () => {
      const ctx = setup();
      ctx.store.findGroup.mockResolvedValue(singleton);
      ctx.products.create
        .mockRejectedValueOnce(new EntityAlreadyExistsError('SKU', 'CRO'))
        .mockRejectedValueOnce(new Error('connection reset'));
      const outcome = await ctx.service.copy({
        actorId: 'user-ana',
        sourceTenantId: 'centro',
        sourceProductId: 'src-1',
        targets: [
          { tenantId: 'norte', mode: 'SAME' },
          { tenantId: 'sur', mode: 'SAME' },
        ],
      });
      expect(outcome!.groupId).toBeNull();
      expect(outcome!.results.map((r) => r.status)).toEqual([
        'SKIPPED',
        'FAILED',
      ]);
    });

    it('returns groupId null per item of POST /product-links/copies for a singleton group', async () => {
      const ctx = setup();
      ctx.store.findGroup.mockResolvedValue(singleton);
      ctx.authority.accessIn.mockResolvedValue({ kind: 'TENANT_INACTIVE' });
      const out = await ctx.service.copyItems('user-ana', 'centro', [
        {
          sourceProductId: 'src-1',
          targets: [{ tenantId: 'norte', mode: 'SAME' }],
        },
      ]);
      expect(out.items[0]).toMatchObject({
        sourceProductId: 'src-1',
        groupId: null,
      });
    });

    it('keeps the groupId of a group with more than one member even when every target is SKIPPED', async () => {
      const ctx = setup();
      ctx.store.findGroup.mockResolvedValue({
        groupId: 'g-1',
        members: [
          { tenantId: 'centro', productId: 'src-1' },
          { tenantId: 'sur', productId: 'p-sur' },
        ],
      });
      ctx.authority.accessIn.mockResolvedValue({ kind: 'NOT_A_MEMBER' });
      const outcome = await copyOne(ctx);
      expect(outcome!.groupId).toBe('g-1');
    });
  });

  describe('product ids of the target only with read:Product there (S9)', () => {
    const createOnly = {
      kind: 'OK',
      ability: ability(['create', 'Product']),
    };
    const linkedInNorte = {
      groupId: 'g-1',
      members: [
        { tenantId: 'centro', productId: 'src-1' },
        { tenantId: 'norte', productId: 'p-norte' },
      ],
    };

    it('ALREADY_LINKED: productId null without read:Product in that branch', async () => {
      const ctx = setup();
      ctx.authority.accessIn.mockResolvedValue(createOnly);
      ctx.store.findGroup.mockResolvedValue(linkedInNorte);
      const { results } = (await copyOne(ctx))!;
      expect(results).toEqual([
        {
          tenantId: 'norte',
          status: 'SKIPPED',
          reason: 'ALREADY_LINKED',
          productId: null,
        },
      ]);
    });

    it('ALREADY_LINKED: productId of that branch with read:Product there', async () => {
      const ctx = setup();
      ctx.store.findGroup.mockResolvedValue(linkedInNorte);
      const { results } = (await copyOne(ctx))!;
      expect(results[0]).toMatchObject({
        reason: 'ALREADY_LINKED',
        productId: 'p-norte',
      });
    });

    it('ALREADY_LINKED after a lost race: productId null without read:Product', async () => {
      const ctx = setup();
      ctx.authority.accessIn.mockResolvedValue(createOnly);
      ctx.store.finishCopyInTx.mockRejectedValue(
        new AlreadyLinkedError('p-race'),
      );
      const { results } = (await copyOne(ctx))!;
      expect(results[0]).toMatchObject({
        reason: 'ALREADY_LINKED',
        productId: null,
      });
    });

    it('ALREADY_LINKED after a link unique violation: productId null without read:Product', async () => {
      const ctx = setup();
      ctx.authority.accessIn.mockResolvedValue(createOnly);
      ctx.store.finishCopyInTx.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002',
          clientVersion: 'x',
          meta: { modelName: 'ProductLinkMember' },
        }),
      );
      ctx.store.findGroup
        .mockResolvedValueOnce(null)
        .mockResolvedValue(linkedInNorte);
      const { results } = (await copyOne(ctx))!;
      expect(results[0]).toMatchObject({
        reason: 'ALREADY_LINKED',
        productId: null,
      });
    });

    it('SKU_TAKEN: conflictProductId null without read:Product, and the owner is not looked up', async () => {
      const ctx = setup();
      ctx.authority.accessIn.mockResolvedValue(createOnly);
      ctx.products.create.mockRejectedValue(
        new EntityAlreadyExistsError('SKU', 'CRO'),
      );
      const { results } = (await copyOne(ctx))!;
      expect(results).toEqual([
        {
          tenantId: 'norte',
          status: 'SKIPPED',
          reason: 'SKU_TAKEN',
          conflictProductId: null,
        },
      ]);
      expect(ctx.store.findSkuOwner).not.toHaveBeenCalled();
    });

    it('BARCODE_TAKEN: conflictProductId null without read:Product, and the owner is not looked up', async () => {
      const ctx = setup();
      ctx.authority.accessIn.mockResolvedValue(createOnly);
      ctx.products.create.mockRejectedValue(
        new EntityAlreadyExistsError('Barcode', '7501'),
      );
      const { results } = (await copyOne(ctx))!;
      expect(results[0]).toMatchObject({
        reason: 'BARCODE_TAKEN',
        conflictProductId: null,
      });
      expect(ctx.store.findBarcodeOwner).not.toHaveBeenCalled();
    });

    it('BARCODE_TAKEN with the owner in the error: conflictProductId null without read:Product', async () => {
      const ctx = setup();
      ctx.authority.accessIn.mockResolvedValue(createOnly);
      ctx.products.create.mockRejectedValue(
        new ConflictException({
          statusCode: 409,
          code: 'BARCODE_IN_USE',
          message: 'This barcode is already assigned',
          owner: { productId: 'p-holder', variantId: null, name: 'X' },
        }),
      );
      const { results } = (await copyOne(ctx))!;
      expect(results[0]).toMatchObject({
        reason: 'BARCODE_TAKEN',
        conflictProductId: null,
      });
    });

    it('SKU_TAKEN / BARCODE_TAKEN: conflictProductId of that branch with read:Product there', async () => {
      const ctx = setup();
      ctx.products.create
        .mockRejectedValueOnce(new EntityAlreadyExistsError('SKU', 'CRO'))
        .mockRejectedValueOnce(new EntityAlreadyExistsError('Barcode', '7501'));
      const outcome = await ctx.service.copy({
        actorId: 'user-ana',
        sourceTenantId: 'centro',
        sourceProductId: 'src-1',
        targets: [
          { tenantId: 'norte', mode: 'SAME' },
          { tenantId: 'sur', mode: 'SAME' },
        ],
      });
      expect(outcome!.results).toEqual([
        expect.objectContaining({
          reason: 'SKU_TAKEN',
          conflictProductId: 'owner-sku',
        }),
        expect.objectContaining({
          reason: 'BARCODE_TAKEN',
          conflictProductId: 'owner-barcode',
        }),
      ]);
    });
  });

  describe('cost only with read:ProductCost in the session branch (T7, S9)', () => {
    const withCost = () =>
      snapshot({
        purchaseNetCostCents: 5000,
        purchaseGrossCostCents: 5800,
      });

    it('copies the cost when the person reads it in the session branch', async () => {
      const ctx = setup();
      ctx.store.loadSource.mockResolvedValue(withCost());
      const outcome = await copyOne(ctx);
      expect(ctx.authority.abilityIn).toHaveBeenCalledWith(
        'user-ana',
        'centro',
      );
      expect(ctx.products.create).toHaveBeenCalledWith(
        expect.objectContaining({
          purchaseCost: { mode: 'NET', valueCents: 5000 },
        }),
      );
      expect(outcome?.results[0]).not.toHaveProperty('warnings');
    });

    it('never moves a cost the person cannot read: created without it, warning COST_NOT_COPIED', async () => {
      const ctx = setup();
      ctx.store.loadSource.mockResolvedValue(withCost());
      ctx.authority.abilityIn.mockResolvedValue(ability(['read', 'Product']));
      const outcome = await copyOne(ctx);
      const dto = ctx.products.create.mock.calls[0] as unknown[];
      expect(dto[0]).not.toHaveProperty('purchaseCost');
      expect(outcome?.results[0]).toEqual({
        tenantId: 'norte',
        status: 'CREATED',
        productId: 'new-product',
        warnings: ['COST_NOT_COPIED'],
      });
      // T12 — the CREATED event carries it (written in the transaction).
      expect(ctx.store.finishCopyInTx).toHaveBeenCalledWith(
        expect.objectContaining({ warnings: ['COST_NOT_COPIED'] }),
      );
      expect(ctx.store.appendEventWarning).not.toHaveBeenCalled();
    });

    it('does not warn when the source has no cost', async () => {
      const ctx = setup();
      ctx.authority.abilityIn.mockResolvedValue(ability(['read', 'Product']));
      const outcome = await copyOne(ctx);
      expect(outcome?.results[0]).not.toHaveProperty('warnings');
    });
  });

  it('returns null when the source is not a product of the session branch', async () => {
    const ctx = setup();
    ctx.store.loadSource.mockResolvedValue(null);
    await expect(copyOne(ctx)).resolves.toBeNull();
    expect(ctx.store.loadSource).toHaveBeenCalledWith('centro', 'src-1');
  });
});

describe('ProductLinkCopies.copyItems (POST /product-links/copies)', () => {
  it('validates every target of every item BEFORE copying anything', () => {
    const ctx = setup();
    return expect(
      ctx.service.copyItems('user-ana', 'centro', [
        {
          sourceProductId: 'src-1',
          targets: [{ tenantId: 'norte', mode: 'SAME' }],
        },
        {
          sourceProductId: 'src-2',
          targets: [{ tenantId: 'centro', mode: 'SAME' }],
        },
      ]),
    )
      .rejects.toMatchObject({ code: 'LINKED_TARGET_IS_SOURCE' })
      .then(() => expect(ctx.store.loadSource).not.toHaveBeenCalled());
  });

  it('reports NOT_FOUND per item and copies the others', async () => {
    const ctx = setup();
    ctx.store.loadSource
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(snapshot({ id: 'src-2' }));
    ctx.store.findGroup.mockResolvedValue(null);
    const out = await ctx.service.copyItems('user-ana', 'centro', [
      {
        sourceProductId: 'missing',
        targets: [{ tenantId: 'norte', mode: 'SAME' }],
      },
      {
        sourceProductId: 'src-2',
        targets: [{ tenantId: 'norte', mode: 'SAME' }],
      },
    ]);
    expect(out.items[0]).toEqual({
      sourceProductId: 'missing',
      groupId: null,
      results: [],
      error: 'NOT_FOUND',
    });
    expect(out.items[1]).toMatchObject({
      sourceProductId: 'src-2',
      results: [{ status: 'CREATED' }],
    });
  });
});
