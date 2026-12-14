/**
 * linked-products / T3 (S1, S2, S3, S5, S9, S10) — copy to another branch on
 * real PostgreSQL with two real tenants. Nothing is mocked below the copy
 * routine: ProductsService.create runs on its real repository, stock journal
 * and tenant-scoped Prisma; BranchAuthority reads real memberships and roles;
 * TenantRunnerService opens the target scope on an AsyncLocalStorage CLS that
 * honours nestjs-cls `ifNested`.
 *
 * T3b — bulk conversion, presentations, files and packaging run on their real
 * services / repositories too. Object storage is the ONLY fake: the
 * integration environment has no S3 / MinIO, so IStoragePort is an in-memory
 * bucket (upload / server-side copy / delete by key).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import type { ClsService } from 'nestjs-cls';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { FilesService } from '../../files/files.service';
import type { IStoragePort } from '../../files/domain/storage.port';
import { PrismaFileRepository } from '../../files/infrastructure/prisma-file.repository';
import { BulkPresentationsService } from '../../products/bulk/bulk-presentations.service';
import { ProductBulkService } from '../../products/bulk/product-bulk.service';
import { StockJournalWriter } from '../../inventory/infrastructure/stock-journal.writer';
import { PrismaProductRepository } from '../../products/infrastructure/prisma-product.repository';
import { ProductStockJournal } from '../../products/infrastructure/product-stock-journal';
import { ProductsService } from '../../products/products.service';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { OutboxWriterService } from '../../shared/outbox/outbox-writer.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { TenantRunnerService } from '../../shared/tenant/tenant-runner.service';
import { PrismaStockAlertStateRepository } from '../../stock-alerts/infrastructure/prisma-stock-alert-state.repository';
import { LowStockCrossing } from '../../stock-alerts/infrastructure/low-stock-crossing.service';
import {
  disconnectIntegrationPrisma,
  integrationPrisma,
} from '../../../test/integration/reset-db';
import { BranchAuthority } from '../branch-authority';
import { ProductLinkCopies } from './product-link-copies.service';
import { ProductLinkCopyStore } from './product-link-copy.store';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const describeIfDb = SKIP ? describe.skip : describe;

describeIfDb('Copy a product to another branch (PostgreSQL)', () => {
  const db = () => integrationPrisma();
  const als = new AsyncLocalStorage<Map<string, unknown>>();
  const cls = {
    get: (k: string) => als.getStore()?.get(k),
    set: (k: string, v: unknown) => void als.getStore()?.set(k, v),
    run: (
      optionsOrCb: { ifNested?: string } | (() => Promise<unknown>),
      maybeCb?: () => Promise<unknown>,
    ) => {
      const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb!;
      const options = typeof optionsOrCb === 'function' ? {} : optionsOrCb;
      const parent = als.getStore();
      const store =
        options.ifNested === 'override' || !parent
          ? new Map<string, unknown>()
          : new Map(parent);
      return als.run(store, cb);
    },
  } as unknown as ClsService<TenantClsStore>;
  const prismaService = Object.assign(
    Object.create(PrismaService.prototype) as PrismaService,
    integrationPrisma(),
  );
  const tenantPrisma = new TenantPrismaService(prismaService, cls);
  const config = {
    get: (_key: string, fallback: string) => fallback,
  } as unknown as ConfigService;
  const unused = (label: string) =>
    new Proxy(
      {},
      {
        get() {
          throw new Error(`Unexpected collaborator: ${label}`);
        },
      },
    );
  // In-memory bucket: the only fake (no object storage in this env).
  const bucket = new Map<string, string>();
  const storage: IStoragePort = {
    upload: ({ key, buffer }) => {
      bucket.set(key, buffer.toString('base64'));
      return Promise.resolve({ key, url: `https://bucket.test/${key}` });
    },
    copy: ({ sourceKey, key }) => {
      const bytes = bucket.get(sourceKey);
      if (bytes === undefined) return Promise.reject(new Error('NoSuchKey'));
      bucket.set(key, bytes);
      return Promise.resolve({ key, url: `https://bucket.test/${key}` });
    },
    delete: (key) => {
      bucket.delete(key);
      return Promise.resolve();
    },
    getPublicUrl: (key) => `https://bucket.test/${key}`,
  };
  const files = new FilesService(
    storage,
    new PrismaFileRepository(tenantPrisma),
    { emit: () => true } as unknown as EventEmitter2,
    config,
  );
  const productRepo = new PrismaProductRepository(
    tenantPrisma,
    unused('IStockAlertStateRepository') as never,
  );
  const journal = new ProductStockJournal(
    new StockJournalWriter(tenantPrisma, config),
    tenantPrisma,
    prismaService,
    cls,
    new LowStockCrossing(
      tenantPrisma,
      new OutboxWriterService(),
      new PrismaStockAlertStateRepository(),
    ),
    config,
  );
  const products = new ProductsService(
    productRepo,
    prismaService,
    files,
    tenantPrisma,
    unused('SatCatalogService') as never,
    journal,
  );
  const bulk = new ProductBulkService(tenantPrisma, journal, products);
  const presentations = new BulkPresentationsService(tenantPrisma, productRepo);
  const copies = new ProductLinkCopies(
    new ProductLinkCopyStore(prismaService, tenantPrisma),
    new BranchAuthority(prismaService, new CaslAbilityFactory(prismaService)),
    new TenantRunnerService(cls),
    tenantPrisma,
    products,
    bulk,
    presentations,
    journal,
    files,
  );

  const tenants: string[] = [];
  const users: string[] = [];
  let publicListId: string;

  async function tenant(name: string) {
    const id = randomUUID();
    await db().tenant.create({ data: { id, name, slug: `plc-${id}` } });
    tenants.push(id);
    return id;
  }

  async function user() {
    const id = randomUUID();
    await db().user.create({
      data: {
        id,
        email: `${id}@product-link-copies.invalid`,
        name: 'Ana Copias',
        hashedPassword: 'not-a-login-hash',
      },
    });
    users.push(id);
    return id;
  }

  async function member(userId: string, tenantId: string, grants: string[][]) {
    const roleId = randomUUID();
    await db().role.create({
      data: { id: roleId, tenantId, name: `Copies ${roleId}` },
    });
    for (const [action, subject] of grants) {
      const permission = await db().permission.upsert({
        where: { subject_action: { subject, action } },
        create: { subject, action },
        update: {},
      });
      await db().rolePermission.create({
        data: { roleId, permissionId: permission.id },
      });
    }
    await db().tenantMembership.create({ data: { tenantId, userId, roleId } });
  }

  const as = <T>(tenantId: string, userId: string, work: () => Promise<T>) =>
    als.run(
      new Map<string, unknown>([
        ['tenantId', tenantId],
        ['userId', userId],
        ['isSuperAdmin', false],
      ]),
      work,
    );

  const CREATE = [
    ['create', 'Product'],
    ['read', 'Product'],
  ];

  beforeAll(async () => {
    const existing = await db().globalPriceList.findFirst({
      where: { isDefault: true },
    });
    publicListId =
      existing?.id ??
      (
        await db().globalPriceList.create({
          data: { name: `PUBLICO-plc-${randomUUID()}`, isDefault: true },
        })
      ).id;
  });

  afterAll(async () => {
    if (users.length) {
      await db().productLinkEvent.deleteMany({
        where: { actorId: { in: users } },
      });
      await db().productLinkGroup.deleteMany({
        where: { createdById: { in: users } },
      });
    }
    if (tenants.length) {
      await db().tenant.deleteMany({ where: { id: { in: tenants } } });
    }
    if (users.length) {
      await db().user.deleteMany({ where: { id: { in: users } } });
    }
    await disconnectIntegrationPrisma();
  });

  it('creates the copy in the target with its own stock, links product and variants, audits it; a second copy is ALREADY_LINKED and creates nothing', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    await member(actor, centro, CREATE);
    await member(actor, norte, CREATE);
    const tag = randomUUID().slice(0, 8).toUpperCase();

    const source = (await as(centro, actor, () =>
      products.create({
        name: `Croquetas ${tag}`,
        location: 'Pasillo 1',
        hasVariants: true,
        priceCents: 10000,
        axes: [{ name: 'Tamaño' }],
        variants: [
          {
            options: [{ axis: 'Tamaño', value: 'Chico' }],
            sku: `CH-${tag}`,
            quantity: 3,
          },
          { options: [{ axis: 'Tamaño', value: 'Grande' }], quantity: 6 },
        ],
      } as never),
    )) as { id: string };
    const sourceVariants = await db().variant.findMany({
      where: { tenantId: centro, productId: source.id },
      select: { id: true, name: true, quantity: true },
    });
    const chico = sourceVariants.find((v) => v.name === 'Chico')!;
    const grande = sourceVariants.find((v) => v.name === 'Grande')!;
    // A variant price of its own in the source (create writes 0).
    const sourceList = await db().priceList.findFirstOrThrow({
      where: {
        tenantId: centro,
        productId: source.id,
        globalPriceListId: publicListId,
      },
    });
    await db().variantPrice.updateMany({
      where: {
        tenantId: centro,
        variantId: chico.id,
        priceListId: sourceList.id,
      },
      data: { priceCents: 7000 },
    });

    const first = await copies.copy({
      actorId: actor,
      sourceTenantId: centro,
      sourceProductId: source.id,
      targets: [
        {
          tenantId: norte,
          mode: 'SAME',
          variants: [{ ref: { sourceVariantId: chico.id }, initialStock: 4 }],
        },
      ],
    });
    expect(first!.results).toEqual([
      {
        tenantId: norte,
        status: 'CREATED',
        productId: expect.any(String) as string,
      },
    ]);
    const copyId = (first!.results[0] as { productId: string }).productId;
    expect(first!.groupId).toEqual(expect.any(String));

    // The copy lives in the target with the source's data and its OWN stock.
    const copy = await db().product.findFirstOrThrow({
      where: { id: copyId, tenantId: norte },
      include: {
        axes: true,
        variants: {
          include: { variantPrices: { include: { priceList: true } } },
        },
        priceLists: true,
      },
    });
    expect(copy).toMatchObject({
      name: `Croquetas ${tag}`,
      location: 'Pasillo 1',
      hasVariants: true,
    });
    expect(copy.axes.map((a) => a.name)).toEqual(['Tamaño']);
    const copyChico = copy.variants.find((v) => v.name === 'Chico')!;
    const copyGrande = copy.variants.find((v) => v.name === 'Grande')!;
    expect([copyChico.sku, copyChico.quantity, copyGrande.quantity]).toEqual([
      `CH-${tag}`,
      4,
      0,
    ]);
    expect(
      copyChico.variantPrices.find(
        (vp) => vp.priceList.globalPriceListId === publicListId,
      )?.priceCents,
    ).toBe(7000);
    expect(
      copy.priceLists.find((l) => l.globalPriceListId === publicListId)
        ?.priceCents,
    ).toBe(10000);
    // The source stock never moved; the target's initial stock is journaled
    // in the target, by the real person.
    const afterSource = await db().variant.findMany({
      where: { tenantId: centro, productId: source.id },
      select: { id: true, quantity: true },
    });
    expect(
      Object.fromEntries(afterSource.map((v) => [v.id, v.quantity])),
    ).toEqual({ [chico.id]: 3, [grande.id]: 6 });
    const movements = await db().stockMovement.findMany({
      where: { tenantId: norte, productId: copyId },
    });
    expect(movements).toEqual([
      expect.objectContaining({
        type: 'INITIAL',
        variantId: copyChico.id,
        delta: 4,
        actorId: actor,
      }),
    ]);

    // Link: both members (origin COPY), one variant link pair per variant.
    const members = await db().productLinkMember.findMany({
      where: { groupId: first!.groupId! },
      orderBy: { tenantId: 'asc' },
    });
    expect(
      members.map((m) => [m.tenantId, m.productId, m.origin, m.linkedById]),
    ).toEqual(
      [
        [centro, source.id, 'COPY', actor],
        [norte, copyId, 'COPY', actor],
      ].sort((a, b) => a[0].localeCompare(b[0])),
    );
    const links = await db().productVariantLink.findMany({
      where: { groupId: first!.groupId! },
    });
    expect(links).toHaveLength(4);
    const keyOf = (variantId: string) =>
      links.find((l) => l.variantId === variantId)!;
    expect(keyOf(chico.id).variantLinkKey).toBe(
      keyOf(copyChico.id).variantLinkKey,
    );
    expect(keyOf(grande.id).variantLinkKey).toBe(
      keyOf(copyGrande.id).variantLinkKey,
    );
    expect(keyOf(chico.id).variantLinkKey).not.toBe(
      keyOf(grande.id).variantLinkKey,
    );
    expect([keyOf(chico.id).tenantId, keyOf(copyChico.id).tenantId]).toEqual([
      centro,
      norte,
    ]);
    const events = await db().productLinkEvent.findMany({
      where: { sourceTenantId: centro },
    });
    expect(events).toEqual([
      expect.objectContaining({
        groupId: first!.groupId,
        actorId: actor,
        targetTenantId: norte,
        op: 'COPY',
        status: 'CREATED',
        reason: null,
      }),
    ]);

    // Retry: idempotent per branch.
    const second = await copies.copy({
      actorId: actor,
      sourceTenantId: centro,
      sourceProductId: source.id,
      targets: [{ tenantId: norte, mode: 'SAME' }],
    });
    expect(second).toEqual({
      groupId: first!.groupId,
      results: [
        {
          tenantId: norte,
          status: 'SKIPPED',
          reason: 'ALREADY_LINKED',
          productId: copyId,
        },
      ],
    });
    await expect(
      db().product.count({ where: { tenantId: norte } }),
    ).resolves.toBe(1);
    await expect(
      db().productVariantLink.count({ where: { groupId: first!.groupId! } }),
    ).resolves.toBe(4);
    await expect(
      db().productLinkEvent.count({
        where: {
          sourceTenantId: centro,
          status: 'SKIPPED',
          reason: 'ALREADY_LINKED',
        },
      }),
    ).resolves.toBe(1);
  });

  it('reports SKU_TAKEN with the product holding it, NOT_A_MEMBER and NO_PERMISSION, writing no product nor link', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const sur = await tenant('Sur');
    const ajena = await tenant('Ajena');
    const lectura = await tenant('Lectura');
    await member(actor, centro, CREATE);
    await member(actor, sur, CREATE);
    await member(actor, lectura, [['read', 'Product']]);
    const sku = `SKU-${randomUUID().slice(0, 8).toUpperCase()}`;
    const holder = await db().product.create({
      data: { tenantId: sur, name: 'Ya existe', sku },
    });
    const source = (await as(centro, actor, () =>
      products.create({ name: 'Simple', sku, quantity: 2 } as never),
    )) as { id: string };

    const outcome = await copies.copy({
      actorId: actor,
      sourceTenantId: centro,
      sourceProductId: source.id,
      targets: [
        { tenantId: sur, mode: 'SAME', initialStock: 9 },
        { tenantId: ajena, mode: 'SAME' },
        { tenantId: lectura, mode: 'SAME' },
      ],
    });
    expect(outcome).toEqual({
      groupId: null,
      results: [
        {
          tenantId: sur,
          status: 'SKIPPED',
          reason: 'SKU_TAKEN',
          conflictProductId: holder.id,
        },
        { tenantId: ajena, status: 'SKIPPED', reason: 'NOT_A_MEMBER' },
        { tenantId: lectura, status: 'SKIPPED', reason: 'NO_PERMISSION' },
      ],
    });
    await expect(
      db().product.count({
        where: { tenantId: { in: [sur, ajena, lectura] } },
      }),
    ).resolves.toBe(1);
    await expect(
      db().productLinkMember.count({ where: { productId: source.id } }),
    ).resolves.toBe(0);
    const events = await db().productLinkEvent.findMany({
      where: { sourceTenantId: centro },
      orderBy: { createdAt: 'asc' },
    });
    expect(
      events
        .map((e) => [e.targetTenantId, e.status, e.reason, e.groupId])
        .sort(),
    ).toEqual(
      [
        [sur, 'SKIPPED', 'SKU_TAKEN', null],
        [ajena, 'SKIPPED', 'NOT_A_MEMBER', null],
        [lectura, 'SKIPPED', 'NO_PERMISSION', null],
      ].sort(),
    );
  });
  it('T3b: copies a bulk product as bulk — exact base-unit values, its presentation, its packaging and a NEW image file in the target — with the initial stock in grams', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    await member(actor, centro, CREATE);
    await member(actor, norte, CREATE);
    const tag = randomUUID().slice(0, 8).toUpperCase();

    // Source: 5 kg, min 2 kg, PUBLICO «desde 10 kg» → converted to bulk.
    const source = (await as(centro, actor, () =>
      products.create({
        name: `Croqueta granel ${tag}`,
        unit: 'KILOGRAMO',
        priceCents: 10000,
        quantity: 5,
        minQuantity: 2,
        priceLists: [
          {
            priceListId: publicListId,
            priceCents: 10000,
            tierPrices: [{ minQuantity: 10, priceCents: 9000 }],
          },
        ],
      } as never),
    )) as { id: string };
    await as(centro, actor, () =>
      bulk.convert(source.id, { soldInBulk: true }),
    );
    await as(centro, actor, () =>
      presentations.create(source.id, {
        name: 'Bolsa 400 g',
        baseQuantity: 400,
        fixedPriceCents: 3200,
        sku: `BOL-${tag}`,
      }),
    );
    const sourceImage = await as(centro, actor, () =>
      products.uploadProductImage(
        source.id,
        {
          buffer: Buffer.from('png-bytes'),
          mimetype: 'image/png',
          originalname: 'croqueta.png',
        } as Express.Multer.File,
        actor,
      ),
    );
    await db().productImage.update({
      where: { id: sourceImage.id },
      data: { isMain: true },
    });
    await db().productPackaging.create({
      data: {
        productId: source.id,
        tenantId: centro,
        weightG: 2100,
        lengthCm: '30.5',
        widthCm: '20',
        heightCm: '8.2',
      },
    });

    const outcome = await copies.copy({
      actorId: actor,
      sourceTenantId: centro,
      sourceProductId: source.id,
      targets: [{ tenantId: norte, mode: 'SAME', initialStock: 12400 }],
    });
    expect(outcome!.results).toEqual([
      {
        tenantId: norte,
        status: 'CREATED',
        productId: expect.any(String) as string,
      },
    ]);
    const copyId = (outcome!.results[0] as { productId: string }).productId;

    const copy = await db().product.findFirstOrThrow({
      where: { id: copyId, tenantId: norte },
      include: {
        priceLists: { include: { tierPrices: true } },
        bulkPresentations: true,
        images: { include: { file: true } },
        packaging: true,
      },
    });
    expect(copy).toMatchObject({
      unit: 'KILOGRAMO',
      soldInBulk: true,
      quantityScale: 1000,
      quantity: 12400,
      minQuantity: 2000,
    });
    const publico = copy.priceLists.find(
      (l) => l.globalPriceListId === publicListId,
    )!;
    expect(publico.priceCents).toBe(10000);
    expect(
      publico.tierPrices.map((t) => [t.minQuantity, t.priceCents, t.tenantId]),
    ).toEqual([[10000, 9000, norte]]);
    expect(
      copy.bulkPresentations.map((p) => [
        p.name,
        p.baseQuantity,
        p.fixedPriceCents,
        p.sku,
        p.variantId,
        p.archivedAt,
      ]),
    ).toEqual([['Bolsa 400 g', 400, 3200, `BOL-${tag}`, null, null]]);
    expect(copy.packaging).toMatchObject({
      tenantId: norte,
      weightG: 2100,
    });
    expect(
      [
        copy.packaging!.lengthCm,
        copy.packaging!.widthCm,
        copy.packaging!.heightCm,
      ].map(String),
    ).toEqual(['30.5', '20', '8.2']);

    // A NEW file of the target: own row, own key, own bytes; never the source's.
    expect(copy.images).toHaveLength(1);
    const [image] = copy.images;
    expect(image).toMatchObject({
      isMain: true,
      sortOrder: 0,
      variantId: null,
    });
    expect(image.fileId).not.toBeNull();
    expect(image.fileId).not.toBe(sourceImage.fileId);
    expect(image.file).toMatchObject({
      tenantId: norte,
      ownerType: 'Product',
      ownerId: copyId,
      uploadedBy: actor,
      mimeType: 'image/png',
    });
    expect(image.file!.storageKey).toMatch(
      new RegExp(`^Product/${copyId}/[0-9a-f-]{36}\\.png$`),
    );
    expect(image.url).toBe(`https://bucket.test/${image.file!.storageKey}`);
    expect(bucket.get(image.file!.storageKey)).toBe(
      Buffer.from('png-bytes').toString('base64'),
    );

    // Stock: one INITIAL row in grams by the person, no conversion of stock.
    const movements = await db().stockMovement.findMany({
      where: { tenantId: norte, productId: copyId },
    });
    expect(
      movements.map((m) => [m.type, m.delta, m.quantityScale, m.actorId]),
    ).toEqual([['INITIAL', 12400, 1000, actor]]);
    // The source is untouched.
    await expect(
      db().product.findFirstOrThrow({
        where: { id: source.id },
        select: { quantity: true, minQuantity: true, soldInBulk: true },
      }),
    ).resolves.toEqual({ quantity: 5000, minQuantity: 2000, soldInBulk: true });
  });

  it('T3b: copies per-variant catalog fields and variant packaging', async () => {
    const actor = await user();
    const centro = await tenant('Centro');
    const norte = await tenant('Norte');
    await member(actor, centro, CREATE);
    await member(actor, norte, CREATE);
    const source = (await as(centro, actor, () =>
      products.create({
        name: `Collar ${randomUUID().slice(0, 8)}`,
        hasVariants: true,
        priceCents: 5000,
        axes: [{ name: 'Talla' }],
        variants: [
          { options: [{ axis: 'Talla', value: 'S' }] },
          { options: [{ axis: 'Talla', value: 'M' }] },
        ],
      } as never),
    )) as { id: string };
    const [s, m] = await db().variant.findMany({
      where: { tenantId: centro, productId: source.id },
      orderBy: { name: 'desc' },
    });
    await db().variant.update({
      where: { id: s.id },
      data: {
        catalogPublishMode: 'OFF',
        onlineStockPresentation: 'CUSTOM_QUANTITY',
        onlineStockPresentationCustomQty: 3,
      },
    });
    await db().variantPackaging.create({
      data: {
        variantId: m.id,
        tenantId: centro,
        weightG: 150,
        lengthCm: '10',
        widthCm: '5',
        heightCm: '2',
      },
    });

    const outcome = await copies.copy({
      actorId: actor,
      sourceTenantId: centro,
      sourceProductId: source.id,
      targets: [{ tenantId: norte, mode: 'SAME' }],
    });
    const copyId = (outcome!.results[0] as { productId: string }).productId;
    const copied = await db().variant.findMany({
      where: { tenantId: norte, productId: copyId },
      include: { packaging: true },
    });
    const byName = new Map(copied.map((v) => [v.name, v]));
    expect(byName.get('S')).toMatchObject({
      catalogPublishMode: 'OFF',
      onlineStockPresentation: 'CUSTOM_QUANTITY',
      onlineStockPresentationCustomQty: 3,
      packaging: null,
    });
    expect(byName.get('M')).toMatchObject({
      catalogPublishMode: 'INHERIT',
      onlineStockPresentation: null,
      packaging: expect.objectContaining({
        tenantId: norte,
        weightG: 150,
      }) as unknown,
    });
  });
});
