/**
 * linked-products / T3 (S5, S9) — orchestration of a copy per target branch:
 * authority first (membership, active branch, the permission POST /products
 * needs there), idempotency (ALREADY_LINKED), the normal create in the
 * target tenant as the real person, and one audit row per target.
 */
import { Logger } from '@nestjs/common';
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
    imageCount: 0,
    ...overrides,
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
      return Promise.resolve({ groupId: 'g-1' });
    }),
  };
  const authority = {
    accessIn: jest.fn().mockResolvedValue({
      kind: 'OK',
      ability: ability(['create', 'Product']),
    }),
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
  const service = new ProductLinkCopies(
    store as never,
    authority as never,
    runner as never,
    tenantPrisma as never,
    products as never,
  );
  return { service, store, authority, runner, tenantPrisma, products, scopes };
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
    ctx.store.findGroup
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ groupId: 'g-1', members: [] });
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

  it('warns that images are not copied when the source has images', async () => {
    const ctx = setup();
    ctx.store.loadSource.mockResolvedValue(snapshot({ imageCount: 2 }));
    const { results } = (await copyOne(ctx))!;
    expect(results[0]).toEqual({
      tenantId: 'norte',
      status: 'CREATED',
      productId: 'new-product',
      warnings: ['IMAGES_NOT_COPIED'],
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
        fields: [],
        status: 'SKIPPED',
        reason,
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
      expect.objectContaining({ groupId: 'g-1', reason: 'ALREADY_LINKED' }),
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
      expect.objectContaining({ status: 'SKIPPED', reason: 'VALIDATION' }),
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
