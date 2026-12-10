/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument -- supertest bodies are untyped JSON */
/**
 * Variant-level restock and backorder, end to end against REAL PostgreSQL
 * (owner: «eso debe existir»). A product whose variant A has stock and whose
 * variant B is sold out:
 *   - the bot files RESTOCK for B (`POST /chatbot-api/requests`, subtype
 *     RESTOCK, detail with B's id and `observedStockAtRequest: 0`) → accepted;
 *   - staff answers the estimate (the resolve adapter the staff routes use);
 *   - the bot schedules a backorder for B (`POST /chatbot-api/backorders`) →
 *     201 WAITING, with B's name;
 *   - a backorder for A answers 409 STOCK_AVAILABLE_NOW (A is evaluated on its
 *     own stock), and B's decision cannot back A or another variant
 *     (404 SOURCE_DECISION_NOT_FOUND);
 *   - stock arriving for A leaves B WAITING; stock arriving for B reserves it,
 *     and the bot feed item and the staff notice carry `variantName`.
 * Plus the same flow for a bulk product with variants (grams vs kg).
 *
 * Boots the REAL `BackordersModule` (bot backorder routes, inventory commands,
 * allocator, reserved hook) plus the REAL bot request intake (controller,
 * service, legacy RESTOCK intake with its catalog check, wrapper). Only the
 * bot credential repository is in memory. Cleanup deletes only its tenants.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { ClsModule, ClsService } from 'nestjs-cls';
import request from 'supertest';
import { SERVICE_CREDENTIAL_REPOSITORY } from '../chatbot-api/domain/service-credential.repository';
import { ServiceAuthGuard } from '../chatbot-api/presentation/guards/service-auth.guard';
import {
  BOT_INTAKE_STORE,
  BotRequestIntakeService,
  LEGACY_INTAKE,
} from '../chatbot-requests/application/bot-request-intake.service';
import { ChatbotRequestWrapper } from '../chatbot-requests/infrastructure/chatbot-request-wrapper';
import { LegacyIntakeAdapter } from '../chatbot-requests/infrastructure/legacy-intake.adapter';
import { PrismaBotIntakeStore } from '../chatbot-requests/infrastructure/prisma-bot-intake.store';
import { BotRequestsController } from '../chatbot-requests/presentation/bot-requests.controller';
import { ChatbotRequestHttpFilter } from '../chatbot-requests/presentation/chatbot-request-http.filter';
import {
  BotCredentials,
  disconnectWorldPrisma,
  worldPrisma,
} from '../delivery-zones/test-support/delivery-zone-world';
import { EXPIRATION_INTAKE_REPOSITORY } from '../human-decisions/domain/expiration-intake.repository';
import {
  HUMAN_DECISION_REVIEW_RESOLVE_REPOSITORY,
  type IHumanDecisionReviewResolveRepository,
} from '../human-decisions/domain/human-decision-review-resolve.repository';
import { RESTOCK_INTAKE_REPOSITORY } from '../human-decisions/domain/restock-intake.repository';
import { PrismaExpirationIntakeRepository } from '../human-decisions/infrastructure/prisma-expiration-intake.repository';
import { PrismaRestockIntakeRepository } from '../human-decisions/infrastructure/prisma-restock-intake.repository';
import { InventoryCommands } from '../inventory/http/inventory-commands';
import { DomainExceptionFilter } from '../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../shared/prisma/prisma.module';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { BackordersModule } from './backorders.module';
import { BACKORDER_SCOPES } from './domain/backorder-scopes';

const SKIP =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;

const SCOPES = [
  BACKORDER_SCOPES.create,
  BACKORDER_SCOPES.read,
  BACKORDER_SCOPES.cancel,
  'requests:create',
];
const PHONE = { phoneCountryCode: '52', phone: '5512347700' };

d('variant-level restock and backorder (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const credentials = new BotCredentials();
  const tenantIds: string[] = [];
  const userIds: string[] = [];
  const createdPriceListIds: string[] = [];
  let app: INestApplication;
  let publicListId: string;
  let cls: ClsService<TenantClsStore>;
  let commands: InventoryCommands;
  let resolver: IHumanDecisionReviewResolveRepository;

  beforeAll(async () => {
    const existingDefault = await prisma.globalPriceList.findFirst({
      where: { isDefault: true },
    });
    if (existingDefault) {
      publicListId = existingDefault.id;
    } else {
      const created = await prisma.globalPriceList.create({
        data: { name: `PUBLICO-vl-${randomUUID()}`, isDefault: true },
      });
      createdPriceListIds.push(created.id);
      publicListId = created.id;
    }
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              PROMOTIONS_BUSINESS_TIMEZONE: 'America/Mexico_City',
              JWT_SECRET: 'variant-level-test-secret',
              JWT_REFRESH_SECRET: 'variant-level-test-refresh',
              SPACES_BUCKET: 'unused',
              SPACES_ENDPOINT: 'https://unused.invalid',
              SPACES_REGION: 'unused',
              SPACES_ACCESS_KEY_ID: 'unused',
              SPACES_SECRET_ACCESS_KEY: 'unused',
              SPACES_PUBLIC_BASE_URL: 'https://unused.invalid',
              SPACES_UPLOAD_MAX_MB: '5',
            }),
          ],
        }),
        EventEmitterModule.forRoot(),
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
        DatabaseModule,
        BackordersModule,
      ],
      // The bot request intake (`POST /chatbot-api/requests`), as wired by
      // ChatbotRequestsModule, with the real legacy RESTOCK intake.
      controllers: [BotRequestsController],
      providers: [
        ServiceAuthGuard,
        ChatbotRequestHttpFilter,
        ChatbotRequestWrapper,
        BotRequestIntakeService,
        { provide: SERVICE_CREDENTIAL_REPOSITORY, useValue: {} },
        { provide: BOT_INTAKE_STORE, useClass: PrismaBotIntakeStore },
        { provide: LEGACY_INTAKE, useClass: LegacyIntakeAdapter },
        {
          provide: RESTOCK_INTAKE_REPOSITORY,
          useClass: PrismaRestockIntakeRepository,
        },
        {
          provide: EXPIRATION_INTAKE_REPOSITORY,
          useClass: PrismaExpirationIntakeRepository,
        },
      ],
    })
      .overrideProvider(SERVICE_CREDENTIAL_REPOSITORY)
      .useValue(credentials.repository)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createAppValidationPipe());
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new PrismaExceptionFilter(),
    );
    await app.init();
    const get = <T>(token: unknown): T =>
      moduleRef.get(token as never, { strict: false });
    cls = moduleRef.get(ClsService, { strict: false });
    commands = get(InventoryCommands);
    resolver = get(HUMAN_DECISION_REVIEW_RESOLVE_REPOSITORY);
  });

  afterAll(async () => {
    await app?.close();
    if (tenantIds.length > 0) {
      await prisma.outboxEvent.deleteMany({
        where: { tenantId: { in: tenantIds } },
      });
      await prisma.backorder.deleteMany({
        where: { tenantId: { in: tenantIds } },
      });
      await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    }
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    if (createdPriceListIds.length > 0) {
      await prisma.globalPriceList.deleteMany({
        where: { id: { in: createdPriceListIds } },
      });
    }
    await disconnectWorldPrisma();
  });

  // ---------------------------------------------------------------------------
  // Fixtures
  // ---------------------------------------------------------------------------

  interface World {
    tenantId: string;
    token: string;
    productId: string;
    /** A: in stock. */
    variantA: string;
    /** B: sold out (the one the customer wants). */
    variantB: string;
    /** C: also sold out, to prove B's decision does not back it. */
    variantC: string;
    customerId: string;
    staffId: string;
  }

  /** A POS user with the inventory grants, member of the tenant (also the resolver actor). */
  async function staffUser(tenantId: string): Promise<string> {
    const userId = randomUUID();
    userIds.push(userId);
    await prisma.user.create({
      data: {
        id: userId,
        email: `${userId}@variant-level.invalid`,
        name: 'Gerente',
        hashedPassword: 'not-a-login-hash',
        isActive: true,
      },
    });
    const role = await prisma.role.create({
      data: { tenantId, name: `Inventario ${userId}` },
    });
    for (const [subject, action] of [
      ['InventoryJournal', 'read'],
      ['InventoryAdjustment', 'create'],
    ]) {
      const permission = await prisma.permission.upsert({
        where: { subject_action: { subject, action } },
        update: {},
        create: { subject, action },
      });
      await prisma.rolePermission.create({
        data: { roleId: role.id, permissionId: permission.id },
      });
    }
    await prisma.tenantMembership.create({
      data: { tenantId, userId, roleId: role.id },
    });
    return userId;
  }

  /**
   * A sucursal with a priced product with variants A (stock `stockA`), B and
   * C (0). `bulk`: KILOGRAMO sold in bulk (quantities in grams, price per kg).
   */
  async function world(
    options: { bulk?: boolean; stockA?: number } = {},
  ): Promise<World> {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await prisma.tenant.create({
      data: {
        id: tenantId,
        name: `Sucursal ${tenantId.slice(0, 6)}`,
        slug: `vl-${tenantId}`,
      },
    });
    const product = await prisma.product.create({
      data: {
        tenantId,
        name: options.bulk ? 'Croqueta a granel' : 'Croquetas Adulto',
        useStock: true,
        hasVariants: true,
        quantity: 0,
        ...(options.bulk
          ? { unit: 'KILOGRAMO', soldInBulk: true, quantityScale: 1000 }
          : {}),
      },
    });
    const list = await prisma.priceList.create({
      data: {
        tenantId,
        productId: product.id,
        globalPriceListId: publicListId,
        priceCents: options.bulk ? 8000 : 1000,
      },
    });
    const variant = async (name: string, quantity: number) => {
      const row = await prisma.variant.create({
        data: { tenantId, productId: product.id, name, quantity },
      });
      await prisma.variantPrice.create({
        data: {
          tenantId,
          variantId: row.id,
          priceListId: list.id,
          priceCents: options.bulk ? 8000 : 1000,
        },
      });
      return row.id;
    };
    const variantA = await variant('4 kg', options.stockA ?? 5);
    const variantB = await variant('18 kg', 0);
    const variantC = await variant('25 kg', 0);
    const customer = await prisma.customer.create({
      data: { tenantId, firstName: 'Rosa', ...PHONE },
    });
    return {
      tenantId,
      token: credentials.register(tenantId, SCOPES),
      productId: product.id,
      variantA,
      variantB,
      variantC,
      customerId: customer.id,
      staffId: await staffUser(tenantId),
    };
  }

  const inTenant = <T>(w: World, work: () => T): T =>
    cls.runWith(
      { tenantId: w.tenantId, userId: w.staffId, isSuperAdmin: false },
      work,
    );

  /** The bot files RESTOCK for one variant through the common request route. */
  async function fileRestock(
    w: World,
    variantId: string,
    detail: { requestedQuantity: number; observedStockAtRequest: number },
  ) {
    const id = randomUUID();
    return request(app.getHttpServer())
      .post('/chatbot-api/requests')
      .set('Authorization', `Bearer ${w.token}`)
      .set('X-Branch-Id', w.tenantId)
      .set('X-Idempotency-Key', id)
      .send({
        sourceRequestId: id,
        subtype: 'RESTOCK',
        customer: PHONE,
        conversationRef: 'wa:5215512347700',
        lastCustomerMessageAt: new Date(Date.now() - 60_000).toISOString(),
        summary: 'Pide reposición de una presentación agotada',
        detail: {
          sourceRequestId: id,
          type: 'RESTOCK',
          productId: w.productId,
          productName: 'Croquetas Adulto',
          variantId,
          sku: null,
          ...detail,
          stockObservedAt: new Date(Date.now() - 60_000).toISOString(),
        },
      });
  }

  /** Staff answers the estimate (the adapter behind the staff resolve routes). */
  const provideEstimate = (w: World, decisionId: string, restockDays = 5) =>
    inTenant(w, () =>
      resolver.resolve({
        decisionId,
        expectedVersion: 1,
        resolutionRequestId: randomUUID(),
        action: 'PROVIDE_RESTOCK_ESTIMATE',
        restockDays,
        actorUserId: w.staffId,
        actorIsSuperAdmin: true,
      } as never),
    );

  /** RESTOCK filed + answered for `variantId`; returns the decision id. */
  async function estimatedDecision(
    w: World,
    variantId: string,
    detail = { requestedQuantity: 2, observedStockAtRequest: 0 },
  ): Promise<string> {
    const filed = await fileRestock(w, variantId, detail);
    expect(filed.status).toBe(201);
    const decisionId = filed.body.legacy.id as string;
    await provideEstimate(w, decisionId);
    return decisionId;
  }

  const schedule = (
    w: World,
    over: { variantId: string; sourceDecisionId: string; quantity: number },
  ) =>
    request(app.getHttpServer())
      .post('/chatbot-api/backorders')
      .set('Authorization', `Bearer ${w.token}`)
      .set('X-Idempotency-Key', randomUUID())
      .send({
        ...PHONE,
        customer: { mode: 'existing', customerId: w.customerId },
        productId: w.productId,
        ...over,
      });

  /** A positive inventory adjustment of one variant (the stock arrival). */
  async function arrive(w: World, variantId: string, delta: number) {
    const { stockVersion } = await prisma.variant.findUniqueOrThrow({
      where: { id: variantId },
    });
    return inTenant(w, () =>
      commands.adjust(randomUUID(), {
        target: { productId: w.productId, variantId },
        expectedVersion: stockVersion,
        delta,
        reason: 'OTHER',
        note: 'Llegó la reposición',
      }),
    );
  }

  const backorder = (id: string) =>
    prisma.backorder.findUniqueOrThrow({ where: { id } });
  const variantStock = async (id: string) =>
    (await prisma.variant.findUniqueOrThrow({ where: { id } })).quantity;
  const reservedFeed = (w: World) =>
    prisma.chatbotFeedItem.findMany({
      where: { tenantId: w.tenantId, type: 'backorder.reserved' },
    });
  const backorderNotices = (w: World) =>
    prisma.outboxEvent.findMany({
      where: { tenantId: w.tenantId, aggregateType: 'Backorder' },
    });

  // ---------------------------------------------------------------------------

  it('a sold-out variant is restocked and backordered on its own while its sibling has stock', async () => {
    const w = await world({ stockA: 5 });

    // 1. The bot files RESTOCK for B (B: 0 units; A: 5 units) → accepted.
    const filed = await fileRestock(w, w.variantB, {
      requestedQuantity: 2,
      observedStockAtRequest: 0,
    });
    expect(filed.status).toBe(201);
    expect(filed.body.legacy).toMatchObject({
      status: 'PENDING',
      snapshot: expect.objectContaining({
        productId: w.productId,
        variantId: w.variantB,
        observedStockAtRequest: 0,
      }),
    });
    const decisionB = filed.body.legacy.id as string;

    // 2. Staff provides the estimate.
    await provideEstimate(w, decisionB, 5);
    expect(
      await prisma.humanDecision.findUniqueOrThrow({
        where: { id: decisionB },
      }),
    ).toMatchObject({
      status: 'RESOLVED',
      resolutionAction: 'PROVIDE_RESTOCK_ESTIMATE',
      restockDays: 5,
      variantId: w.variantB,
    });

    // 3. The bot schedules B with B's decision → 201 WAITING, B's name.
    const scheduled = await schedule(w, {
      variantId: w.variantB,
      sourceDecisionId: decisionB,
      quantity: 2,
    });
    expect(scheduled.status).toBe(201);
    expect(scheduled.body.backorder).toMatchObject({
      status: 'WAITING',
      productId: w.productId,
      variantId: w.variantB,
      variantName: '18 kg',
      quantity: 2,
      estimatedArrivalDays: 5,
      queuePosition: 1,
      sourceDecisionId: decisionB,
    });
    const backorderB = scheduled.body.backorder.id as string;

    // 4a. B's decision backs neither the sibling A nor another variant C.
    for (const variantId of [w.variantA, w.variantC]) {
      const foreign = await schedule(w, {
        variantId,
        sourceDecisionId: decisionB,
        quantity: 2,
      });
      expect(foreign.status).toBe(404);
      expect(foreign.body.error).toBe('SOURCE_DECISION_NOT_FOUND');
    }

    // 4b. A has stock: even with its own answered RESTOCK, a backorder for A
    // is refused — A is evaluated on A's stock only.
    const decisionA = await estimatedDecision(w, w.variantA);
    const forA = await schedule(w, {
      variantId: w.variantA,
      sourceDecisionId: decisionA,
      quantity: 2,
    });
    expect(forA.status).toBe(409);
    expect(forA.body).toMatchObject({
      error: 'STOCK_AVAILABLE_NOW',
      availableToSell: 5,
    });

    // 5. Stock arrives for A only → B stays WAITING, A keeps its units.
    await arrive(w, w.variantA, 10);
    expect(await backorder(backorderB)).toMatchObject({ status: 'WAITING' });
    expect(await variantStock(w.variantA)).toBe(15);
    expect(await reservedFeed(w)).toEqual([]);

    // 6. Stock arrives for B → B RESERVED from B's bucket.
    await arrive(w, w.variantB, 3);
    expect(await backorder(backorderB)).toMatchObject({
      status: 'RESERVED',
      variantId: w.variantB,
      quantity: 2,
    });
    expect(await variantStock(w.variantB)).toBe(1);
    expect(await variantStock(w.variantA)).toBe(15);

    // 7. The bot feed item and the staff notice name the variant.
    const feed = await reservedFeed(w);
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ backorderId: backorderB });
    expect(feed[0].payload).toMatchObject({
      backorderId: backorderB,
      productName: 'Croquetas Adulto',
      variantName: '18 kg',
      quantity: 2,
    });
    const notices = await backorderNotices(w);
    expect(notices.map((n) => n.payload)).toEqual([
      expect.objectContaining({
        backorderId: backorderB,
        productName: 'Croquetas Adulto',
        variantName: '18 kg',
        quantity: 2,
      }),
    ]);
  });

  it('bulk product with variants: RESTOCK detail in grams, backorder in kg, stored and reserved in grams', async () => {
    // A: 5 kg (5000 g) in stock; B sold out.
    const w = await world({ bulk: true, stockA: 5000 });

    // RESTOCK detail in base units: 2.5 kg requested = 2500 g, observed 0 g.
    const decisionB = await estimatedDecision(w, w.variantB, {
      requestedQuantity: 2500,
      observedStockAtRequest: 0,
    });
    expect(
      await prisma.humanDecision.findUniqueOrThrow({
        where: { id: decisionB },
      }),
    ).toMatchObject({ requestedQuantity: 2500, observedStockAtRequest: 0 });

    // The backorder quantity is in kg: 2.5 kg → stored 2500 g.
    const scheduled = await schedule(w, {
      variantId: w.variantB,
      sourceDecisionId: decisionB,
      quantity: 2.5,
    });
    expect(scheduled.status).toBe(201);
    expect(scheduled.body.backorder).toMatchObject({
      status: 'WAITING',
      variantId: w.variantB,
      variantName: '18 kg',
      quantity: 2500,
      quantityScale: 1000,
      displayUnit: 'kg',
      quantityDisplay: '2.500',
    });
    const backorderB = scheduled.body.backorder.id as string;

    // A (5000 g) covers 3 kg: STOCK_AVAILABLE_NOW, availableToSell in grams.
    const decisionA = await estimatedDecision(w, w.variantA, {
      requestedQuantity: 3000,
      observedStockAtRequest: 5000,
    });
    const forA = await schedule(w, {
      variantId: w.variantA,
      sourceDecisionId: decisionA,
      quantity: 3,
    });
    expect(forA.status).toBe(409);
    expect(forA.body).toMatchObject({
      error: 'STOCK_AVAILABLE_NOW',
      availableToSell: 5000,
    });

    // Grams arrive for A only → B WAITING; then 3000 g for B → RESERVED.
    await arrive(w, w.variantA, 2000);
    expect((await backorder(backorderB)).status).toBe('WAITING');
    await arrive(w, w.variantB, 3000);
    expect(await backorder(backorderB)).toMatchObject({
      status: 'RESERVED',
      quantity: 2500,
    });
    expect(await variantStock(w.variantB)).toBe(500);
    expect(await variantStock(w.variantA)).toBe(7000);
    const [item] = await reservedFeed(w);
    expect(item.payload).toMatchObject({
      variantName: '18 kg',
      quantity: 2500,
    });
  });
});
