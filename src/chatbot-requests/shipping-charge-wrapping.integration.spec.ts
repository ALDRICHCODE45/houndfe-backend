/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment */
/**
 * shipping-support-policy / T5b (S6, inbox) — SHIPPING_CHARGE as a wrapped
 * subtype of the unified chatbot-requests inbox, exactly like DELIVERY_ZONE,
 * against REAL PostgreSQL and the REAL shipping quote engine (scripted fake
 * carrier):
 *   - intake through `POST /chatbot-api/requests` (`BotRequestIntakeService`
 *     with the legacy adapter): the review row and its 1:1 request in one
 *     transaction, `legacy` = the `GET /chatbot-api/human-decisions/:id`
 *     projection, replay, same pins under another key → MERGED, wrapper
 *     limits and the T5 codes with their details;
 *   - the direct `POST /chatbot-api/human-decisions` keeps working and wraps;
 *   - staff resolve from the inbox (`ChatbotRequestCommandsService` +
 *     `WrappedRequestResolver`): the same T5 resolve (signed quote, approved
 *     cost/support, resolutionRequestHash), the bot GET reflects it with
 *     `applyBefore = resolvedAt + 24 h`, one `request.answered` DECISION item;
 *   - the T5 staff route closes the request and feeds the bot too;
 *   - the inbox detail `decision`, the notification outbox subtype, and the
 *     default SLA of the subtype.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { ClsModule, ClsService } from 'nestjs-cls';
import request from 'supertest';
import type { App } from 'supertest/types';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { JwtStrategy } from '../auth/infrastructure/strategies/jwt.strategy';
import { ChatbotApiModule } from '../chatbot-api/chatbot-api.module';
import { SERVICE_CREDENTIAL_REPOSITORY } from '../chatbot-api/domain/service-credential.repository';
import { BOT_AUDIT_LOG_REPOSITORY } from '../chatbot-api/infrastructure/prisma-bot-audit-log.repository';
import {
  DELIVERY_ZONE_BOT_REPOSITORY,
  type IDeliveryZoneBotRepository,
} from '../delivery-zones/domain/delivery-zone-bot.repository';
import { PrismaDeliveryZoneBotRepository } from '../delivery-zones/infrastructure/prisma-delivery-zone-bot.repository';
import {
  BotCredentials,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../delivery-zones/test-support/delivery-zone-world';
import { BOT_APPLICATION_OUTCOME_REPOSITORY } from '../human-decisions/domain/bot-application-outcome.repository';
import { BOT_RESTOCK_POLL_REPOSITORY } from '../human-decisions/domain/bot-restock-poll.repository';
import {
  EXPIRATION_INTAKE_REPOSITORY,
  type IExpirationIntakeRepository,
} from '../human-decisions/domain/expiration-intake.repository';
import {
  RESTOCK_INTAKE_REPOSITORY,
  type IRestockIntakeRepository,
} from '../human-decisions/domain/restock-intake.repository';
import {
  SHIPPING_CHARGE_REPOSITORY,
  type IShippingChargeRepository,
} from '../human-decisions/domain/shipping-charge.repository';
import { PrismaBotApplicationOutcomeRepository } from '../human-decisions/infrastructure/prisma-bot-application-outcome.repository';
import { PrismaBotRestockPollRepository } from '../human-decisions/infrastructure/prisma-bot-restock-poll.repository';
import { PrismaExpirationIntakeRepository } from '../human-decisions/infrastructure/prisma-expiration-intake.repository';
import { PrismaRestockIntakeRepository } from '../human-decisions/infrastructure/prisma-restock-intake.repository';
import { PrismaShippingChargeRepository } from '../human-decisions/infrastructure/prisma-shipping-charge.repository';
import { BotApplicationOutcomeController } from '../human-decisions/presentation/bot-application-outcome.controller';
import { BotRestockIntakeController } from '../human-decisions/presentation/bot-restock-intake.controller';
import { BotRestockPollController } from '../human-decisions/presentation/bot-restock-poll.controller';
import { HumanDecisionHttpFilter } from '../human-decisions/presentation/filters/human-decision-http.filter';
import { ShippingChargeDecisionsController } from '../human-decisions/presentation/shipping-charge-decisions.controller';
import { DomainExceptionFilter } from '../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../shared/prisma/prisma.module';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { SHIPPING_CARRIERS } from '../shipping/quotes/domain/shipping-carrier.port';
import { FakeShippingCarrier } from '../shipping/quotes/infrastructure/fake-shipping-carrier';
import { defaultSettings } from '../chatbot-settings/domain/chatbot-attention-settings';
import { BotRequestIntakeService } from './application/bot-request-intake.service';
import {
  ChatbotRequestCommandError,
  ChatbotRequestCommandsService,
  type StaffCommandInput,
} from './application/chatbot-request-commands.service';
import { ChatbotRequestWrapperModule } from './chatbot-request-wrapper.module';
import {
  checkInvariant,
  runBackfill,
} from './infrastructure/chatbot-request-backfill';
import { readDecision } from './infrastructure/chatbot-request-decision.reader';
import type { IntakeLimits } from './infrastructure/chatbot-request-intake-writes';
import { ChatbotRequestWrapper } from './infrastructure/chatbot-request-wrapper';
import { LegacyIntakeAdapter } from './infrastructure/legacy-intake.adapter';
import { PrismaBotIntakeStore } from './infrastructure/prisma-bot-intake.store';
import { PrismaChatbotRequestCommandStore } from './infrastructure/prisma-chatbot-request-command.store';
import { slaColumnsForNew } from './infrastructure/chatbot-sla-policy';
import { WrappedRequestResolver } from './infrastructure/wrapped-request-resolver';

const d = SKIP_DB_INTEGRATION ? describe.skip : describe;

const PHONE = { phoneCountryCode: '52', phone: '5512345678' };
const KEY = '525512345678';
const DEST = {
  zipCode: '64000',
  state: 'Nuevo León',
  municipality: 'Monterrey',
  neighborhood: 'Centro',
};
const DAY = 24 * 60 * 60 * 1000;
const CRED = 'cred-bot-t5b';
const BOT_SCOPES = [
  'shipping:quote',
  'human-decisions:create',
  'human-decisions:read',
  'human-decisions:ack',
];

d('SHIPPING_CHARGE wrapped in the chatbot-requests inbox (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const credentials = new BotCredentials();
  const audit = { append: jest.fn(() => Promise.resolve()) };
  const createdPriceListIds: string[] = [];
  let defaultListId: string;
  let app: INestApplication;
  let cls: ClsService<TenantClsStore>;
  let tenantPrisma: TenantPrismaService;
  let charges: IShippingChargeRepository;
  let intakeWith: (limits?: IntakeLimits) => BotRequestIntakeService;
  let staff: ChatbotRequestCommandsService;
  const server = () => app.getHttpServer() as App;

  beforeAll(async () => {
    const existingDefault = await prisma.globalPriceList.findFirst({
      where: { isDefault: true },
    });
    if (existingDefault) {
      defaultListId = existingDefault.id;
    } else {
      const created = await prisma.globalPriceList.create({
        data: { name: `PUBLICO-t5b-${randomUUID()}`, isDefault: true },
      });
      createdPriceListIds.push(created.id);
      defaultListId = created.id;
    }
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              PROMOTIONS_BUSINESS_TIMEZONE: 'America/Mexico_City',
              SHIPPING_CARRIER_TIMEOUT_MS: '2000',
              JWT_SECRET: TEST_JWT_SECRET,
              JWT_REFRESH_SECRET: 'shipping-charge-t5b-refresh',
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
        PassportModule.register({ defaultStrategy: 'jwt' }),
        DatabaseModule,
        ChatbotApiModule,
        // The production hook: every repository below wraps through it.
        ChatbotRequestWrapperModule,
      ],
      controllers: [
        BotRestockIntakeController,
        BotRestockPollController,
        BotApplicationOutcomeController,
        ShippingChargeDecisionsController,
      ],
      providers: [
        HumanDecisionHttpFilter,
        JwtStrategy,
        JwtAuthGuard,
        TenantContextGuard,
        PermissionsGuard,
        CaslAbilityFactory,
        {
          provide: RESTOCK_INTAKE_REPOSITORY,
          useClass: PrismaRestockIntakeRepository,
        },
        {
          provide: EXPIRATION_INTAKE_REPOSITORY,
          useClass: PrismaExpirationIntakeRepository,
        },
        {
          provide: BOT_RESTOCK_POLL_REPOSITORY,
          useClass: PrismaBotRestockPollRepository,
        },
        {
          provide: BOT_APPLICATION_OUTCOME_REPOSITORY,
          useClass: PrismaBotApplicationOutcomeRepository,
        },
        {
          provide: DELIVERY_ZONE_BOT_REPOSITORY,
          useClass: PrismaDeliveryZoneBotRepository,
        },
        {
          provide: SHIPPING_CHARGE_REPOSITORY,
          useClass: PrismaShippingChargeRepository,
        },
      ],
    })
      .overrideProvider(SHIPPING_CARRIERS)
      .useValue([
        new FakeShippingCarrier('alpha', () =>
          Promise.resolve([
            {
              carrier: 'Alpha',
              service: 'standard',
              totalCents: 30000,
              etaDays: 4,
              rateId: 'rate-1',
              validUntil: new Date(Date.now() + DAY),
            },
          ]),
        ),
      ])
      .overrideProvider(SERVICE_CREDENTIAL_REPOSITORY)
      .useValue(credentials.repository)
      .overrideProvider(BOT_AUDIT_LOG_REPOSITORY)
      .useValue(audit)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createAppValidationPipe());
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new PrismaExceptionFilter(),
    );
    await app.init();

    cls = app.get(ClsService);
    tenantPrisma = app.get(TenantPrismaService);
    const wrapper = app.get(ChatbotRequestWrapper);
    charges = app.get<IShippingChargeRepository>(SHIPPING_CHARGE_REPOSITORY);
    const legacy = new LegacyIntakeAdapter(
      app.get<IRestockIntakeRepository>(RESTOCK_INTAKE_REPOSITORY),
      app.get<IExpirationIntakeRepository>(EXPIRATION_INTAKE_REPOSITORY),
      app.get<IDeliveryZoneBotRepository>(DELIVERY_ZONE_BOT_REPOSITORY),
      charges,
    );
    const store = new PrismaBotIntakeStore(tenantPrisma);
    intakeWith = (limits) =>
      new BotRequestIntakeService(store, legacy, wrapper, limits);
    // Only the SHIPPING_CHARGE branch of the resolver is exercised here.
    staff = new ChatbotRequestCommandsService(
      new PrismaChatbotRequestCommandStore(tenantPrisma),
      new WrappedRequestResolver(
        {} as never,
        {} as never,
        {} as never,
        wrapper,
        tenantPrisma,
        charges,
      ),
    );
  });

  afterAll(async () => {
    await app?.close();
    await world.cleanup();
    if (createdPriceListIds.length > 0) {
      await prisma.globalPriceList.deleteMany({
        where: { id: { in: createdPriceListIds } },
      });
    }
    await disconnectWorldPrisma();
  });

  const inTenant = <T>(tenantId: string, work: () => Promise<T>) =>
    cls.runWith({ tenantId, userId: 'test', isSuperAdmin: false }, work);

  /** One $600 product, customer, box, origin, CARRIER_ONLY zone, limits set. */
  async function sucursal(limits: { orderTotalAboveCents: number | null }) {
    const tenantId = await world.tenant('Sucursal Centro');
    const productId = randomUUID();
    await prisma.product.create({
      data: {
        id: productId,
        tenantId,
        name: 'Croquetas 20 kg',
        useStock: false,
        quantity: 0,
      },
    });
    await prisma.priceList.create({
      data: {
        tenantId,
        productId,
        globalPriceListId: defaultListId,
        priceCents: 60000,
      },
    });
    await prisma.productPackaging.create({
      data: {
        productId,
        tenantId,
        weightG: 450,
        lengthCm: 20,
        widthCm: 12,
        heightCm: 8,
      },
    });
    await prisma.shippingBox.create({
      data: {
        tenantId,
        name: 'Caja',
        innerLengthCm: 40,
        innerWidthCm: 30,
        innerHeightCm: 30,
        weightG: 300,
        maxContentWeightG: 20000,
      },
    });
    await prisma.shippingOrigin.create({
      data: {
        tenantId,
        addressLine1: 'Av. Juárez 123',
        neighborhood: 'Centro',
        municipality: 'Cuauhtémoc',
        state: 'Ciudad de México',
        postalCode: '06000',
        contactPhone: '5512345678',
      },
    });
    await prisma.customer.create({
      data: { tenantId, firstName: 'Ana', ...PHONE },
    });
    await prisma.deliveryZone.create({
      data: {
        tenantId,
        zipCode: DEST.zipCode,
        type: 'CARRIER_ONLY',
        approvedById: randomUUID(),
        approvedByDisplayName: 'Gerente',
        approvedAt: new Date(),
      },
    });
    await prisma.shippingSupportPolicy.create({
      data: {
        tenantId,
        version: 1,
        active: true,
        rules: [
          { type: 'PER_PIECE', amountCents: 12000, minUnitPriceCents: 50000 },
        ],
        appliesToCarrier: true,
        appliesToOwnRouteSurcharge: true,
        botEscalationOrderTotalAboveCents: limits.orderTotalAboveCents,
        botEscalationSupportAboveCents: null,
      },
    });
    const bot = credentials.register(tenantId, BOT_SCOPES);
    const validator = await world.member(tenantId, 'Gerente Ana', [
      'DeliveryZone:validate',
    ]);
    return { tenantId, productId, bot, validator };
  }

  const detail = (
    sourceRequestId: string,
    productId: string,
    over: Record<string, unknown> = {},
  ) => ({
    sourceRequestId,
    type: 'SHIPPING_CHARGE',
    ...PHONE,
    conversationRef: 'wa:5215512345678',
    lastCustomerMessageAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    items: [{ productId, quantity: 2 }],
    destination: DEST,
    expectedTotalCents: 120000,
    ...over,
  });

  const envelope = (
    productId: string,
    over: Record<string, unknown> = {},
    detailOver: Record<string, unknown> = {},
  ) => {
    const sourceRequestId = randomUUID();
    return {
      sourceRequestId,
      subtype: 'SHIPPING_CHARGE',
      customer: PHONE,
      triggerWaMessageId: 'wamid.t5b',
      detail: detail(sourceRequestId, productId, detailOver),
      ...over,
    };
  };

  const create = (
    tenantId: string,
    body: { sourceRequestId: string },
    limits?: IntakeLimits,
  ) =>
    inTenant(tenantId, () =>
      intakeWith(limits).create({
        credentialId: CRED,
        idempotencyKey: body.sourceRequestId,
        body,
      }),
    );

  const resolveInbox = (
    tenantId: string,
    member: SeededMember,
    requestId: string,
    action: Extract<
      StaffCommandInput['command'],
      { kind: 'resolve' }
    >['action'],
    canResolve = true,
  ) =>
    inTenant(tenantId, () =>
      staff.execute({
        requestId,
        actorUserId: member.userId,
        actorCanReassign: false,
        actorCanResolveSubtype: (subtype) =>
          canResolve && subtype === 'SHIPPING_CHARGE',
        idempotencyKey: randomUUID(),
        expectedVersion: 1,
        command: { kind: 'resolve', action },
      }),
    );

  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) => {
        if (error instanceof ChatbotRequestCommandError) return error;
        throw error;
      },
    );

  const poll = (bot: string, id: string) =>
    request(server())
      .get(`/chatbot-api/human-decisions/${id}`)
      .set('Authorization', `Bearer ${bot}`);

  const answers = (tenantId: string, requestId: string) =>
    prisma.chatbotFeedItem.findMany({
      where: { tenantId, requestId, type: 'request.answered' },
    });

  it('intake via POST /chatbot-api/requests: review + 1:1 request in one go, legacy to poll, replay, same pins → MERGED', async () => {
    const s = await sucursal({ orderTotalAboveCents: 100000 });
    const body = envelope(s.productId);

    const created = await create(s.tenantId, body);

    expect(created.httpStatus).toBe(201);
    expect(created.body).toMatchObject({
      id: expect.any(String),
      folio: expect.stringMatching(/^S-\d{6}$/),
      status: 'NEW',
      outcome: 'CREATED',
      mergedIntoId: null,
      businessHours: null,
    });
    const legacy = created.body.legacy as Record<string, unknown>;
    const read = await poll(s.bot, legacy.id as string).expect(200);
    expect(legacy).toEqual(read.body);
    expect(read.body).toMatchObject({
      type: 'SHIPPING_CHARGE',
      status: 'PENDING',
      version: 1,
      snapshot: { reasonCode: 'ORDER_OVER_LIMIT', expectedTotalCents: 120000 },
    });

    const requests = await prisma.chatbotRequest.findMany({
      where: { tenantId: s.tenantId },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      id: created.body.id,
      kind: 'DECISION',
      subtype: 'SHIPPING_CHARGE',
      status: 'NEW',
      shippingChargeRequestId: legacy.id,
      deliveryZoneRequestId: null,
      source: 'WRAP:SHIPPING_CHARGE_REQUEST',
      sourceRequestId: legacy.id,
      customerKey: KEY,
      conversationRef: 'wa:5215512345678',
      summary: 'Revisión de cobro de envío',
      canonicalRequestHash: expect.any(String),
      submittedCredentialId: CRED,
      // Default SLA of the subtype (no settings row: like DELIVERY_ZONE).
      claimDeadlineAt: expect.any(Date),
      resolveDeadlineAt: expect.any(Date),
    });
    const notice = await prisma.outboxEvent.findFirstOrThrow({
      where: { tenantId: s.tenantId, aggregateId: created.body.id as string },
    });
    expect(notice.payload).toMatchObject({
      type: 'REQUEST_CREATED',
      subtype: 'SHIPPING_CHARGE',
    });

    const replay = await create(s.tenantId, body);
    expect(replay).toMatchObject({
      httpStatus: 200,
      body: { id: created.body.id, outcome: 'REPLAYED' },
    });

    // Same phone and pins under another key: the existing review (§10.2),
    // merged into its request instead of a second one.
    const again = envelope(s.productId, {}, { conversationRef: 'wa:other' });
    const merged = await create(s.tenantId, again);
    expect(merged).toMatchObject({
      httpStatus: 200,
      body: {
        id: created.body.id,
        outcome: 'MERGED',
        mergedIntoId: created.body.id,
        legacy: { id: legacy.id },
      },
    });
    expect(
      await prisma.chatbotRequestEvent.count({
        where: { requestId: created.body.id as string, type: 'MERGED' },
      }),
    ).toBe(1);
    // Stored by key: a retry answers the same, another body conflicts.
    expect((await create(s.tenantId, again)).body).toEqual(merged.body);
    const conflict = await failure(
      create(s.tenantId, { ...again, triggerWaMessageId: 'wamid.other' }),
    );
    expect(conflict).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(
      await prisma.shippingChargeRequest.count({
        where: { tenantId: s.tenantId },
      }),
    ).toBe(1);
    expect(
      await prisma.chatbotRequest.count({ where: { tenantId: s.tenantId } }),
    ).toBe(1);

    const { tenants } = await checkInvariant(prisma, {
      tenantIds: [s.tenantId],
    });
    expect(tenants[0].mismatches).toEqual([]);
  });

  it('wrapper errors like DELIVERY_ZONE plus the T5 codes with their details; nothing is written', async () => {
    const s = await sucursal({ orderTotalAboveCents: 100000 });

    const limit = await failure(
      create(s.tenantId, envelope(s.productId), {
        openLimit: 0,
        creationsPerHour: 10,
      }),
    );
    expect(limit).toMatchObject({
      code: 'CUSTOMER_OPEN_LIMIT',
      httpStatus: 409,
    });

    const mismatch = await failure(
      create(
        s.tenantId,
        envelope(s.productId, {}, { expectedTotalCents: 119999 }),
      ),
    );
    expect(mismatch).toMatchObject({
      code: 'EXPECTED_TOTAL_MISMATCH',
      httpStatus: 422,
      extra: { currentTotalCents: 120000 },
    });

    const notRequired = await failure(
      create(
        s.tenantId,
        envelope(
          s.productId,
          {},
          {
            items: [{ productId: s.productId, quantity: 1 }],
            expectedTotalCents: 60000,
          },
        ),
      ),
    );
    expect(notRequired).toMatchObject({
      code: 'SHIPPING_CHARGE_REVIEW_NOT_REQUIRED',
      httpStatus: 422,
    });

    const unknown = await failure(
      create(
        s.tenantId,
        envelope(
          s.productId,
          {},
          { items: [{ productId: randomUUID(), quantity: 2 }] },
        ),
      ),
    );
    expect(unknown).toMatchObject({
      code: 'PRODUCT_NOT_FOUND',
      httpStatus: 404,
    });

    expect(
      await prisma.shippingChargeRequest.count({
        where: { tenantId: s.tenantId },
      }),
    ).toBe(0);
    expect(
      await prisma.chatbotRequest.count({ where: { tenantId: s.tenantId } }),
    ).toBe(0);
  });

  it('the direct POST /chatbot-api/human-decisions keeps working and wraps the review too', async () => {
    const s = await sucursal({ orderTotalAboveCents: 100000 });
    const sourceRequestId = randomUUID();
    const res = await request(server())
      .post('/chatbot-api/human-decisions')
      .set('Authorization', `Bearer ${s.bot}`)
      .set('X-Idempotency-Key', sourceRequestId)
      .send(detail(sourceRequestId, s.productId))
      .expect(201);

    const wrapped = await prisma.chatbotRequest.findFirstOrThrow({
      where: { tenantId: s.tenantId },
    });
    expect(wrapped).toMatchObject({
      subtype: 'SHIPPING_CHARGE',
      shippingChargeRequestId: res.body.id,
      canonicalRequestHash: null,
      customerKey: KEY,
    });
  });

  it('staff APPROVE from the inbox: the T5 resolve, GET reflects it (applyBefore = resolvedAt + 24 h), one DECISION feed item', async () => {
    const s = await sucursal({ orderTotalAboveCents: 100000 });
    const created = await create(s.tenantId, envelope(s.productId));
    const requestId = created.body.id as string;
    const reviewId = (created.body.legacy as { id: string }).id;

    // Same permission model as DELIVERY_ZONE: no permission → 403, no write.
    const denied = await failure(
      resolveInbox(
        s.tenantId,
        s.validator,
        requestId,
        {
          type: 'APPROVE_SHIPPING_CHARGE',
          approval: { customerChargeCents: 9000 },
        },
        false,
      ),
    );
    expect(denied).toMatchObject({ code: 'INSUFFICIENT_PERMISSIONS' });

    // Same validation as /shipping-charge-decisions: 0 ≤ charge ≤ cost.
    const outOfRange = await failure(
      resolveInbox(s.tenantId, s.validator, requestId, {
        type: 'APPROVE_SHIPPING_CHARGE',
        approval: { customerChargeCents: 30001 },
      }),
    );
    expect(outOfRange).toMatchObject({
      code: 'SHIPPING_CHARGE_OUT_OF_RANGE',
      httpStatus: 422,
      extra: { costCents: 30000 },
    });
    expect(
      await prisma.chatbotRequest.findUniqueOrThrow({
        where: { id: requestId },
      }),
    ).toMatchObject({ status: 'NEW', version: 1 });
    expect(
      await prisma.shippingChargeRequest.findUniqueOrThrow({
        where: { id: reviewId },
      }),
    ).toMatchObject({ status: 'PENDING', version: 1 });

    const view = await resolveInbox(s.tenantId, s.validator, requestId, {
      type: 'APPROVE_SHIPPING_CHARGE',
      approval: { customerChargeCents: 9000 },
    });
    expect(view).toMatchObject({ status: 'RESOLVED' });

    const review = await prisma.shippingChargeRequest.findUniqueOrThrow({
      where: { id: reviewId },
    });
    expect(review).toMatchObject({
      status: 'RESOLVED',
      version: 2,
      outcome: 'APPROVED',
      approvedChargeCents: 9000,
      approvedCostCents: 30000,
      approvedSupportCents: 21000,
      resolutionRequestHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      resolvedByActorId: s.validator.userId,
    });
    const read = await poll(s.bot, reviewId).expect(200);
    expect(read.body).toMatchObject({
      status: 'RESOLVED',
      version: 2,
      resolution: {
        source: 'REVIEW',
        outcome: 'APPROVED',
        customerChargeCents: 9000,
        costCents: 30000,
        quoteId: expect.stringMatching(/^shq_/),
      },
    });
    expect(read.body.applyBefore).toBe(
      new Date(review.resolvedAt!.getTime() + DAY).toISOString(),
    );

    const inbox = await prisma.chatbotRequest.findUniqueOrThrow({
      where: { id: requestId },
    });
    expect(inbox).toMatchObject({
      status: 'RESOLVED',
      resolution: {
        action: 'APPROVE_SHIPPING_CHARGE',
        customerChargeCents: 9000,
      },
    });
    const items = await answers(s.tenantId, requestId);
    expect(items).toHaveLength(1);
    expect(items[0].payload).toEqual({
      kind: 'DECISION',
      subtype: 'SHIPPING_CHARGE',
      action: 'APPROVE_SHIPPING_CHARGE',
      legacyId: reviewId,
      text: 'Revisamos el envío de su pedido: el cargo de envío es de $90.00 MXN.',
      prefix: null,
      customerChargeCents: 9000,
    });

    // The T5 staff route sees the same resolution; a second resolve is closed.
    const again = await failure(
      resolveInbox(s.tenantId, s.validator, requestId, {
        type: 'REJECT_SHIPPING_CHARGE',
      }),
    );
    expect(again?.httpStatus).toBe(409);
    const staffView = await request(server())
      .get(`/shipping-charge-decisions/${reviewId}`)
      .set('Authorization', `Bearer ${s.validator.token}`)
      .expect(200);
    expect(staffView.body.resolution).toMatchObject({
      outcome: 'APPROVED',
      quote: { customerChargeCents: 9000 },
    });
  });

  it('staff REJECT from the inbox: GET shows REJECTED without money keys; REJECT feed item', async () => {
    const s = await sucursal({ orderTotalAboveCents: 100000 });
    const created = await create(s.tenantId, envelope(s.productId));
    const requestId = created.body.id as string;
    const reviewId = (created.body.legacy as { id: string }).id;

    await resolveInbox(s.tenantId, s.validator, requestId, {
      type: 'REJECT_SHIPPING_CHARGE',
    });

    const read = await poll(s.bot, reviewId).expect(200);
    expect(read.body).toMatchObject({ status: 'RESOLVED', version: 2 });
    const resolution = read.body.resolution as Record<string, unknown>;
    expect(Object.keys(resolution).sort()).toEqual([
      'outcome',
      'resolvedAt',
      'source',
    ]);
    const items = await answers(s.tenantId, requestId);
    expect(items.map((item) => item.payload)).toEqual([
      expect.objectContaining({
        kind: 'DECISION',
        subtype: 'SHIPPING_CHARGE',
        action: 'REJECT_SHIPPING_CHARGE',
        legacyId: reviewId,
      }),
    ]);
  });

  it('the T5 staff route closes the wrapping request and feeds the bot the same item', async () => {
    const s = await sucursal({ orderTotalAboveCents: 100000 });
    const created = await create(s.tenantId, envelope(s.productId));
    const requestId = created.body.id as string;
    const reviewId = (created.body.legacy as { id: string }).id;

    await request(server())
      .post(`/shipping-charge-decisions/${reviewId}/resolve`)
      .set('Authorization', `Bearer ${s.validator.token}`)
      .send({
        expectedVersion: 1,
        resolutionRequestId: randomUUID(),
        action: 'APPROVE_SHIPPING_CHARGE',
        supportCents: 30000,
      })
      .expect(200);

    expect(
      await prisma.chatbotRequest.findUniqueOrThrow({
        where: { id: requestId },
      }),
    ).toMatchObject({
      status: 'RESOLVED',
      resolution: {
        action: 'APPROVE_SHIPPING_CHARGE',
        via: 'LEGACY_ROUTE',
        customerChargeCents: 0,
      },
    });
    const items = await answers(s.tenantId, requestId);
    expect(items.map((item) => item.payload)).toEqual([
      expect.objectContaining({
        action: 'APPROVE_SHIPPING_CHARGE',
        customerChargeCents: 0,
        text: 'Revisamos el envío de su pedido: el envío no tiene costo.',
      }),
    ]);
  });

  it('the inbox detail decision is the T5 staff projection (snapshot, pricing, items with names)', async () => {
    const s = await sucursal({ orderTotalAboveCents: 100000 });
    const created = await create(s.tenantId, envelope(s.productId));
    const reviewId = (created.body.legacy as { id: string }).id;

    const read = await inTenant(s.tenantId, () =>
      readDecision(tenantPrisma.getClient(), s.tenantId, 'SHIPPING_CHARGE', {
        humanDecisionId: null,
        deliveryZoneRequestId: null,
        receiptEvidenceId: null,
        shippingChargeRequestId: reviewId,
      }),
    );

    expect(read.zoneImpact).toBeNull();
    expect(read.decision).toMatchObject({
      subtype: 'SHIPPING_CHARGE',
      id: reviewId,
      status: 'PENDING',
      version: 1,
      branchName: 'Sucursal Centro',
      reasonCode: 'ORDER_OVER_LIMIT',
      expectedTotalCents: 120000,
      items: [
        {
          productId: s.productId,
          variantId: null,
          quantity: 2,
          productName: 'Croquetas 20 kg',
        },
      ],
      destination: DEST,
      zoneType: 'CARRIER_ONLY',
      costCents: 30000,
      computedSupportCents: 24000,
      computedChargeCents: 6000,
      resolution: null,
    });
    expect(read.decision).not.toHaveProperty('type');
    expect(JSON.stringify(read.decision)).not.toMatch(/5512345678|wa:/);
  });

  it('backfill wraps a review created before the inbox wrapper (T5 rows), linked by phone (R1)', async () => {
    const s = await sucursal({ orderTotalAboveCents: 100000 });
    const review = await prisma.shippingChargeRequest.create({
      data: {
        tenantId: s.tenantId,
        source: 'houndfe-chatbot',
        sourceRequestId: randomUUID(),
        canonicalRequestHash: 'h',
        submittedCredentialId: CRED,
        branchName: 'Sucursal Centro',
        reasonCode: 'ORDER_OVER_LIMIT',
        expectedTotalCents: 120000,
        items: [{ productId: s.productId, variantId: null, quantity: 2 }],
        destination: DEST,
        pinsHash: 'a'.repeat(64),
        customerPhoneCountryCode: '52',
        customerPhone: '5512345678',
        conversationRef: 'wa:5215512345678',
        lastCustomerMessageAt: new Date(Date.now() - 60_000),
        zoneType: 'CARRIER_ONLY',
        costCents: 30000,
        computedSupportCents: 24000,
        supportPolicyVersion: 1,
      },
    });
    const before = await checkInvariant(prisma, { tenantIds: [s.tenantId] });
    expect(before.tenants[0].mismatches).toEqual([
      { kind: 'MISSING_REQUEST', subtype: 'SHIPPING_CHARGE', id: review.id },
    ]);

    const report = await runBackfill(prisma, {
      apply: true,
      tenantIds: [s.tenantId],
    });

    expect(report.tenants[0].create.SHIPPING_CHARGE).toEqual({
      open: 1,
      resolved: 0,
    });
    expect(
      await prisma.chatbotRequest.findFirstOrThrow({
        where: { tenantId: s.tenantId },
      }),
    ).toMatchObject({
      subtype: 'SHIPPING_CHARGE',
      status: 'NEW',
      shippingChargeRequestId: review.id,
      source: 'WRAP:SHIPPING_CHARGE_REQUEST',
      customerKey: KEY,
      customerId: expect.any(String),
      summary: 'Revisión de cobro de envío',
    });
    const after = await checkInvariant(prisma, { tenantIds: [s.tenantId] });
    expect(after.tenants[0].mismatches).toEqual([]);
  });

  it('SLA: a settings row saved before SHIPPING_CHARGE (8 entries) gives it the DELIVERY_ZONE default', async () => {
    const s = await sucursal({ orderTotalAboveCents: 100000 });
    // The stored shape before T5b: 8 SLA entries, DELIVERY_ZONE customised.
    const legacySlas = defaultSettings()
      .slas.filter((entry) => entry.subtype !== 'SHIPPING_CHARGE')
      .map((entry) =>
        entry.subtype === 'DELIVERY_ZONE'
          ? { ...entry, claimMinutes: 15, resolveMinutes: 45 }
          : entry,
      );
    expect(legacySlas).toHaveLength(8);
    const defaults = defaultSettings();
    await prisma.chatbotAttentionSettings.create({
      data: {
        tenantId: s.tenantId,
        timeZone: defaults.openingHours.timeZone ?? 'America/Mexico_City',
        days: defaults.openingHours.days as never,
        closedDates: [],
        slas: legacySlas as never,
        windowWarningMinutes: defaults.windowWarningMinutes,
        templateCostText: defaults.templateCostText,
        enabledSubtypes: defaults.enabledSubtypes.filter(
          (subtype) => subtype !== 'SHIPPING_CHARGE',
        ),
        receiptCloseMarginMinutes: defaults.receiptCloseMarginMinutes,
        schedulingEnabled: false,
        slotMinutes: 30,
        slotsOffered: 3,
        maxScheduledPerSlot: 3,
      },
    });
    const now = new Date('2026-12-03T16:00:00.000Z');
    const columns = await inTenant(s.tenantId, () =>
      tenantPrisma.runInTransaction(() =>
        slaColumnsForNew(
          tenantPrisma.getClient(),
          s.tenantId,
          { subtype: 'SHIPPING_CHARGE' },
          now,
        ),
      ),
    );
    const zone = await inTenant(s.tenantId, () =>
      tenantPrisma.runInTransaction(() =>
        slaColumnsForNew(
          tenantPrisma.getClient(),
          s.tenantId,
          { subtype: 'DELIVERY_ZONE' },
          now,
        ),
      ),
    );
    // DELIVERY_ZONE keeps its stored 15/45; SHIPPING_CHARGE reads its
    // default 60/240 (no crash on the missing entry).
    expect(columns.claimDeadlineAt).not.toBeNull();
    expect(columns.resolveDeadlineAt).not.toBeNull();
    expect(zone.claimDeadlineAt).not.toBeNull();
    expect(columns.claimDeadlineAt!.getTime()).toBeGreaterThan(
      zone.claimDeadlineAt!.getTime(),
    );
    expect(
      columns.resolveDeadlineAt!.getTime() - columns.claimDeadlineAt!.getTime(),
    ).toBeGreaterThan(
      zone.resolveDeadlineAt!.getTime() - zone.claimDeadlineAt!.getTime(),
    );
  });
});
