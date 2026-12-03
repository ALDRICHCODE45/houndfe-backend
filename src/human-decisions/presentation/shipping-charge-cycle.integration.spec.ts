/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument */
/**
 * shipping-support-policy / T5 (S6; contract §10) — bot SHIPPING_CHARGE cycle
 * against REAL PostgreSQL: the REAL bot quote (ChatbotApiModule: repricing,
 * zones, packaging, policy) with scripted fake carriers, the REAL bot routes
 * (intake / poll / ACK of the human-decisions module) and the REAL staff
 * guard chain (JwtAuthGuard → TenantContextGuard → PermissionsGuard).
 *
 * Proves: escalation only when limits are set and crossed; create
 * idempotent / existing PENDING / errors in the shipping envelope; exact
 * bot read; staff approve → signed quote → same-pin re-quote returns the
 * approved quote within applyBefore and not after; reject; ACK; tenant
 * isolation; DELIVERY_ZONE intake/poll unchanged next to it.
 *
 * T5 verify: the reuse is bounded by the approved cost (dearer → review
 * again, never more support); a saved address edited under the same id
 * voids the approval; staff-approved quotes are marked as overrides;
 * concurrent intakes / reviewers; resolve replay with another decision →
 * 409; a FREE zone never escalates.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { ClsModule } from 'nestjs-cls';
import request from 'supertest';
import type { App } from 'supertest/types';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { JwtStrategy } from '../../auth/infrastructure/strategies/jwt.strategy';
import { ChatbotApiModule } from '../../chatbot-api/chatbot-api.module';
import { SERVICE_CREDENTIAL_REPOSITORY } from '../../chatbot-api/domain/service-credential.repository';
import { BOT_AUDIT_LOG_REPOSITORY } from '../../chatbot-api/infrastructure/prisma-bot-audit-log.repository';
import { DELIVERY_ZONE_BOT_REPOSITORY } from '../../delivery-zones/domain/delivery-zone-bot.repository';
import { PrismaDeliveryZoneBotRepository } from '../../delivery-zones/infrastructure/prisma-delivery-zone-bot.repository';
import {
  BotCredentials,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../../delivery-zones/test-support/delivery-zone-world';
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../../shared/prisma/prisma.module';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { ShippingQuoteVerifier } from '../../shipping/quotes/application/shipping-quote-verifier.service';
import {
  SHIPPING_CARRIERS,
  type CarrierRateOption,
} from '../../shipping/quotes/domain/shipping-carrier.port';
import { FakeShippingCarrier } from '../../shipping/quotes/infrastructure/fake-shipping-carrier';
import { BOT_APPLICATION_OUTCOME_REPOSITORY } from '../domain/bot-application-outcome.repository';
import { BOT_RESTOCK_POLL_REPOSITORY } from '../domain/bot-restock-poll.repository';
import { EXPIRATION_INTAKE_REPOSITORY } from '../domain/expiration-intake.repository';
import { RESTOCK_INTAKE_REPOSITORY } from '../domain/restock-intake.repository';
import { SHIPPING_CHARGE_REPOSITORY } from '../domain/shipping-charge.repository';
import { PrismaBotApplicationOutcomeRepository } from '../infrastructure/prisma-bot-application-outcome.repository';
import { PrismaBotRestockPollRepository } from '../infrastructure/prisma-bot-restock-poll.repository';
import { PrismaExpirationIntakeRepository } from '../infrastructure/prisma-expiration-intake.repository';
import { PrismaRestockIntakeRepository } from '../infrastructure/prisma-restock-intake.repository';
import { PrismaShippingChargeRepository } from '../infrastructure/prisma-shipping-charge.repository';
import { BotApplicationOutcomeController } from './bot-application-outcome.controller';
import { BotRestockIntakeController } from './bot-restock-intake.controller';
import { BotRestockPollController } from './bot-restock-poll.controller';
import { HumanDecisionHttpFilter } from './filters/human-decision-http.filter';
import { ShippingChargeDecisionsController } from './shipping-charge-decisions.controller';

const d = SKIP_DB_INTEGRATION ? describe.skip : describe;

const PHONE = { phoneCountryCode: '52', phone: '5512345678' };
const DEST = {
  zipCode: '64000',
  state: 'Nuevo León',
  municipality: 'Monterrey',
  neighborhood: 'Centro',
};
const DAY = 24 * 60 * 60 * 1000;
const INTAKE = '/chatbot-api/human-decisions';
const STAFF = '/shipping-charge-decisions';
const BOT_SCOPES = [
  'shipping:quote',
  'human-decisions:create',
  'human-decisions:read',
  'human-decisions:ack',
];
const QUOTE_KEYS = [
  'costCents',
  'creditCents',
  'currency',
  'customerChargeCents',
  'eta',
  'expiresAt',
  'option',
  'quoteId',
  'review',
  'support',
  'zoneStatus',
];

d('SHIPPING_CHARGE bot cycle + staff review (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const credentials = new BotCredentials();
  const audit = { append: jest.fn(() => Promise.resolve()) };
  let carrierTotal = 30000;
  let app: INestApplication;
  let verifier: ShippingQuoteVerifier;
  const server = () => app.getHttpServer() as App;
  const createdPriceListIds: string[] = [];
  let defaultListId: string;

  beforeAll(async () => {
    const existingDefault = await prisma.globalPriceList.findFirst({
      where: { isDefault: true },
    });
    if (existingDefault) {
      defaultListId = existingDefault.id;
    } else {
      const created = await prisma.globalPriceList.create({
        data: { name: `PUBLICO-shc-${randomUUID()}`, isDefault: true },
      });
      createdPriceListIds.push(created.id);
      defaultListId = created.id;
    }
    const rate = (): CarrierRateOption => ({
      carrier: 'Alpha',
      service: 'standard',
      totalCents: carrierTotal,
      etaDays: 4,
      rateId: 'rate-1',
      validUntil: new Date(Date.now() + DAY),
    });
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
              JWT_REFRESH_SECRET: 'shipping-charge-test-refresh',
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
        new FakeShippingCarrier('alpha', () => Promise.resolve([rate()])),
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
    verifier = app.get(ShippingQuoteVerifier);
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

  beforeEach(() => {
    carrierTotal = 30000;
  });

  /** A sucursal: one $600 product, customer, box, origin, zone, policy. */
  async function sucursal(
    options: {
      zone?: 'CARRIER_ONLY' | 'SURCHARGE' | 'DENIED' | 'FREE';
      limits?: {
        orderTotalAboveCents: number | null;
        supportAboveCents: number | null;
      };
    } = {},
  ) {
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
    const zone = options.zone ?? 'CARRIER_ONLY';
    await prisma.deliveryZone.create({
      data: {
        tenantId,
        zipCode: DEST.zipCode,
        type: zone,
        surchargeCents: zone === 'SURCHARGE' ? 30000 : null,
        etaDays: zone === 'SURCHARGE' || zone === 'FREE' ? 2 : null,
        approvedById: randomUUID(),
        approvedByDisplayName: 'Gerente',
        approvedAt: new Date(),
      },
    });
    // Version 1 written directly (the lazy seed is skipped when one exists):
    // PER_PIECE $120 / $500 and the requested escalation limits.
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
        botEscalationOrderTotalAboveCents:
          options.limits?.orderTotalAboveCents ?? null,
        botEscalationSupportAboveCents:
          options.limits?.supportAboveCents ?? null,
      },
    });
    const bot = credentials.register(tenantId, BOT_SCOPES);
    const validator = await world.member(tenantId, 'Gerente Ana', [
      'DeliveryZone:validate',
    ]);
    const reader = await world.member(tenantId, 'Cajero', [
      'DeliveryZone:read',
    ]);
    return { tenantId, productId, bot, validator, reader };
  }

  const quote = (bot: string, productId: string, quantity = 2) =>
    request(server())
      .post('/chatbot-api/shipping/quotes')
      .set('Authorization', `Bearer ${bot}`)
      .send({ ...PHONE, items: [{ productId, quantity }], destination: DEST });

  const intakeBody = (
    productId: string,
    overrides: Record<string, unknown> = {},
  ) => ({
    sourceRequestId: randomUUID(),
    type: 'SHIPPING_CHARGE',
    ...PHONE,
    conversationRef: `wa:${randomUUID()}`,
    lastCustomerMessageAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    items: [{ productId, quantity: 2 }],
    destination: DEST,
    expectedTotalCents: 120000,
    ...overrides,
  });

  const intake = (bot: string, body: Record<string, unknown>) =>
    request(server())
      .post(INTAKE)
      .set('Authorization', `Bearer ${bot}`)
      .set('X-Idempotency-Key', String(body.sourceRequestId))
      .send(body);

  const poll = (bot: string, id: string) =>
    request(server())
      .get(`${INTAKE}/${id}`)
      .set('Authorization', `Bearer ${bot}`);

  const resolve = (
    member: SeededMember,
    id: string,
    body: Record<string, unknown>,
  ) =>
    request(server())
      .post(`${STAFF}/${id}/resolve`)
      .set('Authorization', `Bearer ${member.token}`)
      .send({ expectedVersion: 1, resolutionRequestId: randomUUID(), ...body });

  it('limits null (owner Q4 default) → never escalates', async () => {
    const s = await sucursal();
    const res = await quote(s.bot, s.productId).expect(201);
    expect(res.body).toMatchObject({
      quoteId: expect.stringMatching(/^shq_/),
      review: null,
      creditCents: 24000,
    });
  });

  it('limits crossed → review variant (exact keys), nothing stored; PENDING/DENIED never escalate', async () => {
    const s = await sucursal({
      limits: { orderTotalAboveCents: 100000, supportAboveCents: null },
    });
    const res = await quote(s.bot, s.productId).expect(201);
    expect(Object.keys(res.body).sort()).toEqual(QUOTE_KEYS);
    expect(res.body).toEqual({
      quoteId: null,
      expiresAt: null,
      zoneStatus: 'CARRIER_ONLY',
      option: null,
      eta: { days: null, reason: null },
      costCents: 0,
      creditCents: 0,
      customerChargeCents: 0,
      currency: 'MXN',
      review: { type: 'SHIPPING_CHARGE', reasonCode: 'ORDER_OVER_LIMIT' },
      support: null,
    });
    expect(
      await prisma.shippingQuote.count({ where: { tenantId: s.tenantId } }),
    ).toBe(0);

    const support = await sucursal({
      zone: 'SURCHARGE',
      limits: { orderTotalAboveCents: null, supportAboveCents: 20000 },
    });
    expect(
      (await quote(support.bot, support.productId).expect(201)).body,
    ).toMatchObject({
      zoneStatus: 'SURCHARGE',
      review: { type: 'SHIPPING_CHARGE', reasonCode: 'SUPPORT_OVER_LIMIT' },
    });

    const denied = await sucursal({
      zone: 'DENIED',
      limits: { orderTotalAboveCents: 0, supportAboveCents: 0 },
    });
    expect(
      (await quote(denied.bot, denied.productId).expect(201)).body,
    ).toMatchObject({ zoneStatus: 'DENIED', review: null });
  });

  it('create: 201, replay 200, same pins under another key → 200 existing; exact bot read, no-store', async () => {
    const s = await sucursal({
      limits: { orderTotalAboveCents: 100000, supportAboveCents: null },
    });
    const body = intakeBody(s.productId);
    const created = await intake(s.bot, body).expect(201);
    expect(created.body).toEqual({
      id: expect.any(String),
      sourceRequestId: body.sourceRequestId,
      type: 'SHIPPING_CHARGE',
      status: 'PENDING',
      version: 1,
      createdAt: expect.any(String),
      decisionId: created.body.id,
      snapshot: {
        branchName: 'Sucursal Centro',
        reasonCode: 'ORDER_OVER_LIMIT',
        expectedTotalCents: 120000,
        items: [{ productId: s.productId, variantId: null, quantity: 2 }],
        destination: DEST,
      },
      resolution: null,
      applyBefore: null,
    });
    const replay = await intake(s.bot, body).expect(200);
    expect(replay.body).toEqual(created.body);
    const other = await intake(
      s.bot,
      intakeBody(s.productId, { conversationRef: 'wa:other' }),
    ).expect(200);
    expect(other.body.id).toBe(created.body.id);

    const read = await poll(s.bot, created.body.id).expect(200);
    expect(read.headers['cache-control']).toBe('no-store');
    expect(read.body).toEqual(created.body);
    expect(JSON.stringify(read.body)).not.toMatch(/5512345678|wa:/);

    const row = await prisma.shippingChargeRequest.findFirstOrThrow({
      where: { tenantId: s.tenantId },
    });
    expect(row).toMatchObject({
      zoneType: 'CARRIER_ONLY',
      costCents: 30000,
      computedSupportCents: 24000,
      supportPolicyVersion: 1,
    });
  });

  it('create errors in the shipping envelope: 400, 409, 404, 422 NOT_REQUIRED / EXPECTED_TOTAL_MISMATCH', async () => {
    const s = await sucursal({
      limits: { orderTotalAboveCents: 100000, supportAboveCents: null },
    });
    const bad = intakeBody(s.productId, { zipCode: '64000' });
    const r400 = await intake(s.bot, bad).expect(400);
    expect(r400.body).toMatchObject({
      statusCode: 400,
      error: 'VALIDATION_ERROR',
    });

    const mismatch = await intake(
      s.bot,
      intakeBody(s.productId, { expectedTotalCents: 119999 }),
    ).expect(422);
    expect(mismatch.body).toMatchObject({
      statusCode: 422,
      error: 'EXPECTED_TOTAL_MISMATCH',
      currentTotalCents: 120000,
    });

    const unknown = await intake(s.bot, intakeBody(randomUUID())).expect(404);
    expect(unknown.body).toMatchObject({ error: 'PRODUCT_NOT_FOUND' });

    const notRequired = await intake(
      s.bot,
      intakeBody(s.productId, {
        items: [{ productId: s.productId, quantity: 1 }],
        expectedTotalCents: 60000,
      }),
    ).expect(422);
    expect(notRequired.body).toMatchObject({
      error: 'SHIPPING_CHARGE_REVIEW_NOT_REQUIRED',
    });

    const body = intakeBody(s.productId);
    await intake(s.bot, body).expect(201);
    const conflict = await intake(s.bot, {
      ...body,
      conversationRef: 'wa:changed',
    }).expect(409);
    expect(conflict.body).toMatchObject({ error: 'IDEMPOTENCY_CONFLICT' });

    const noLimits = await sucursal();
    expect(
      (await intake(noLimits.bot, intakeBody(noLimits.productId)).expect(422))
        .body,
    ).toMatchObject({ error: 'SHIPPING_CHARGE_REVIEW_NOT_REQUIRED' });
  });

  it('approve → signed quote; same-pin re-quote returns it within applyBefore and not after; ACK', async () => {
    const s = await sucursal({
      limits: { orderTotalAboveCents: 100000, supportAboveCents: null },
    });
    const created = await intake(s.bot, intakeBody(s.productId)).expect(201);
    const id = created.body.id as string;

    await resolve(s.reader, id, {
      action: 'APPROVE_SHIPPING_CHARGE',
      customerChargeCents: 5000,
    }).expect(403);

    const pending = await request(server())
      .get(STAFF)
      .set('Authorization', `Bearer ${s.validator.token}`)
      .expect(200);
    expect(pending.body.data).toHaveLength(1);
    expect(pending.body.data[0]).toMatchObject({
      id,
      status: 'PENDING',
      reasonCode: 'ORDER_OVER_LIMIT',
      costCents: 30000,
      computedSupportCents: 24000,
      computedChargeCents: 6000,
      items: [
        { productId: s.productId, quantity: 2, productName: 'Croquetas 20 kg' },
      ],
      urgency: {
        deadlineAt: expect.any(String),
        hoursLeft: expect.any(Number),
      },
    });
    expect(JSON.stringify(pending.body)).not.toMatch(/5512345678|wa:/);

    const tooMuch = await resolve(s.validator, id, {
      action: 'APPROVE_SHIPPING_CHARGE',
      customerChargeCents: 30001,
    }).expect(422);
    expect(tooMuch.body).toMatchObject({
      error: 'SHIPPING_CHARGE_OUT_OF_RANGE',
      costCents: 30000,
    });

    const resolutionRequestId = randomUUID();
    const approved = await resolve(s.validator, id, {
      action: 'APPROVE_SHIPPING_CHARGE',
      customerChargeCents: 5000,
      resolutionRequestId,
    }).expect(200);
    expect(approved.body).toMatchObject({
      status: 'RESOLVED',
      version: 2,
      resolution: {
        outcome: 'APPROVED',
        resolvedBy: { id: s.validator.userId, name: 'Gerente Ana' },
        quote: {
          zoneStatus: 'CARRIER_ONLY',
          costCents: 30000,
          creditCents: 25000,
          customerChargeCents: 5000,
        },
      },
    });
    expect(JSON.stringify(approved.body)).not.toMatch(/shq_/);
    // Exact replay; another resolution → 409 ALREADY_RESOLVED.
    await resolve(s.validator, id, {
      action: 'APPROVE_SHIPPING_CHARGE',
      customerChargeCents: 5000,
      resolutionRequestId,
    }).expect(200);
    expect(
      (
        await resolve(s.validator, id, {
          action: 'REJECT_SHIPPING_CHARGE',
        }).expect(409)
      ).body,
    ).toMatchObject({ error: 'ALREADY_RESOLVED' });

    const read = await poll(s.bot, id).expect(200);
    expect(read.body.status).toBe('RESOLVED');
    expect(read.body.version).toBe(2);
    expect(Object.keys(read.body.resolution).sort()).toEqual(
      [
        'source',
        'outcome',
        'resolvedAt',
        'zoneStatus',
        'quoteId',
        'expiresAt',
        'costCents',
        'creditCents',
        'customerChargeCents',
        'currency',
        'option',
        'eta',
        'support',
      ].sort(),
    );
    expect(read.body.resolution).toMatchObject({
      source: 'REVIEW',
      outcome: 'APPROVED',
      zoneStatus: 'CARRIER_ONLY',
      quoteId: expect.stringMatching(/^shq_/),
      costCents: 30000,
      creditCents: 25000,
      customerChargeCents: 5000,
      currency: 'MXN',
      option: { carrier: 'Alpha', service: 'standard', etaDays: 4 },
      support: null,
    });
    expect(
      Date.parse(read.body.applyBefore) -
        Date.parse(read.body.resolution.resolvedAt),
    ).toBe(DAY);
    // The signed quote is a real, checkout-verifiable bot quote.
    expect(
      await verifier.verify(read.body.resolution.quoteId, {
        tenantId: s.tenantId,
        customer: PHONE,
        lines: [{ productId: s.productId, quantity: 2 }],
        destination: DEST,
      }),
    ).toMatchObject({
      status: 'OK',
      quote: {
        costCents: 30000,
        creditCents: 25000,
        customerChargeCents: 5000,
      },
    });

    // Same pins within applyBefore: a FRESH approved quote (cheaper carrier
    // now → charge capped at the cost), never a new escalation.
    carrierTotal = 28000;
    const again = await quote(s.bot, s.productId).expect(201);
    expect(Object.keys(again.body).sort()).toEqual(QUOTE_KEYS);
    expect(again.body).toMatchObject({
      quoteId: expect.stringMatching(/^shq_/),
      review: null,
      support: null,
      costCents: 28000,
      creditCents: 23000,
      customerChargeCents: 5000,
    });
    expect(again.body.quoteId).not.toBe(read.body.resolution.quoteId);
    // Other pins (one more unit) still escalate.
    expect(
      (await quote(s.bot, s.productId, 3).expect(201)).body.review,
    ).toEqual({ type: 'SHIPPING_CHARGE', reasonCode: 'ORDER_OVER_LIMIT' });

    // ACK (same contract as DELIVERY_ZONE), exact replay is 200.
    const attemptedAt = new Date().toISOString();
    const ackBody = {
      expectedResolutionVersion: 2,
      attemptId: randomUUID(),
      outcome: 'PROVIDER_ACCEPTED',
      attemptedAt,
      providerMessageId: 'wamid.shc-1',
      providerAcceptedObservedAt: attemptedAt,
    };
    const ack = await request(server())
      .post(`${INTAKE}/${id}/application-outcome`)
      .set('Authorization', `Bearer ${s.bot}`)
      .send(ackBody)
      .expect(200);
    expect(ack.body).toMatchObject({
      id,
      version: 2,
      attemptId: ackBody.attemptId,
      outcome: 'PROVIDER_ACCEPTED',
    });
    await request(server())
      .post(`${INTAKE}/${id}/application-outcome`)
      .set('Authorization', `Bearer ${s.bot}`)
      .send(ackBody)
      .expect(200);
    await request(server())
      .post(`${INTAKE}/${id}/application-outcome`)
      .set('Authorization', `Bearer ${s.bot}`)
      .send({ ...ackBody, attemptId: randomUUID() })
      .expect(409);

    // After applyBefore the approval is void: the same pins escalate again.
    await prisma.shippingChargeRequest.update({
      where: { id },
      data: { resolvedAt: new Date(Date.now() - DAY - 60_000) },
    });
    expect((await quote(s.bot, s.productId).expect(201)).body).toMatchObject({
      quoteId: null,
      review: { type: 'SHIPPING_CHARGE', reasonCode: 'ORDER_OVER_LIMIT' },
    });
  });

  it('reject → REJECTED without money keys; the pins keep escalating', async () => {
    const s = await sucursal({
      limits: { orderTotalAboveCents: 100000, supportAboveCents: null },
    });
    const created = await intake(s.bot, intakeBody(s.productId)).expect(201);
    const rejected = await resolve(s.validator, created.body.id, {
      action: 'REJECT_SHIPPING_CHARGE',
    }).expect(200);
    expect(rejected.body.resolution).toMatchObject({ outcome: 'REJECTED' });
    expect(rejected.body.resolution).not.toHaveProperty('quote');
    const read = await poll(s.bot, created.body.id).expect(200);
    expect(read.body.resolution).toEqual({
      source: 'REVIEW',
      outcome: 'REJECTED',
      resolvedAt: expect.any(String),
    });
    expect(read.body.applyBefore).toEqual(expect.any(String));
    expect((await quote(s.bot, s.productId).expect(201)).body.review).toEqual({
      type: 'SHIPPING_CHARGE',
      reasonCode: 'ORDER_OVER_LIMIT',
    });
  });

  it('T5 verify: a dearer cost than the approved one escalates again (support never grows); intake opens a new review', async () => {
    const s = await sucursal({
      limits: { orderTotalAboveCents: 100000, supportAboveCents: null },
    });
    const created = await intake(s.bot, intakeBody(s.productId)).expect(201);
    await resolve(s.validator, created.body.id, {
      action: 'APPROVE_SHIPPING_CHARGE',
      customerChargeCents: 5000,
    }).expect(200);
    const row = await prisma.shippingChargeRequest.findUniqueOrThrow({
      where: { id: created.body.id },
    });
    expect(row).toMatchObject({
      approvedChargeCents: 5000,
      approvedCostCents: 30000,
      approvedSupportCents: 25000,
      resolutionRequestHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });

    // Same cost → the approved amounts.
    expect((await quote(s.bot, s.productId).expect(201)).body).toMatchObject({
      costCents: 30000,
      creditCents: 25000,
      customerChargeCents: 5000,
      review: null,
    });
    // The carrier got dearer: reusing would give 26000 of support → review.
    carrierTotal = 31000;
    expect((await quote(s.bot, s.productId).expect(201)).body).toMatchObject({
      quoteId: null,
      costCents: 0,
      review: { type: 'SHIPPING_CHARGE', reasonCode: 'ORDER_OVER_LIMIT' },
    });
    // The bot may open a new review for the same pins (201, not NOT_REQUIRED).
    const second = await intake(s.bot, intakeBody(s.productId)).expect(201);
    expect(second.body.id).not.toBe(created.body.id);
    expect(
      await prisma.shippingChargeRequest.findUniqueOrThrow({
        where: { id: second.body.id },
      }),
    ).toMatchObject({ status: 'PENDING', costCents: 31000 });
    // Cheaper again: the first approval applies (charge kept, support less).
    carrierTotal = 29000;
    expect((await quote(s.bot, s.productId).expect(201)).body).toMatchObject({
      costCents: 29000,
      creditCents: 24000,
      customerChargeCents: 5000,
    });
  });

  it('T5 verify: editing the saved address under the same id voids the approval', async () => {
    const s = await sucursal({
      limits: { orderTotalAboveCents: 100000, supportAboveCents: null },
    });
    const customer = await prisma.customer.findFirstOrThrow({
      where: { tenantId: s.tenantId },
    });
    const address = await prisma.customerAddress.create({
      data: {
        tenantId: s.tenantId,
        customerId: customer.id,
        street: 'Calle 1',
        zipCode: DEST.zipCode,
        state: DEST.state,
        municipality: DEST.municipality,
        neighborhood: DEST.neighborhood,
      },
    });
    const destination = { shippingAddressId: address.id };
    const byAddress = () =>
      request(server())
        .post('/chatbot-api/shipping/quotes')
        .set('Authorization', `Bearer ${s.bot}`)
        .send({
          ...PHONE,
          items: [{ productId: s.productId, quantity: 2 }],
          destination,
        });
    expect((await byAddress().expect(201)).body.review).toEqual({
      type: 'SHIPPING_CHARGE',
      reasonCode: 'ORDER_OVER_LIMIT',
    });
    const created = await intake(
      s.bot,
      intakeBody(s.productId, { destination }),
    ).expect(201);
    expect(created.body.snapshot.destination).toEqual(destination);
    await resolve(s.validator, created.body.id, {
      action: 'APPROVE_SHIPPING_CHARGE',
      customerChargeCents: 5000,
    }).expect(200);
    expect((await byAddress().expect(201)).body).toMatchObject({
      review: null,
      customerChargeCents: 5000,
    });

    // Another neighborhood in the same postal code, same address id.
    await prisma.customerAddress.update({
      where: { id: address.id },
      data: { neighborhood: 'Obispado' },
    });
    expect((await byAddress().expect(201)).body).toMatchObject({
      quoteId: null,
      review: { type: 'SHIPPING_CHARGE', reasonCode: 'ORDER_OVER_LIMIT' },
    });
    // A new intake for the edited address is a new review (other pins).
    const again = await intake(
      s.bot,
      intakeBody(s.productId, { destination }),
    ).expect(201);
    expect(again.body.id).not.toBe(created.body.id);
  });

  it('T5 verify: staff-approved quotes are marked as an override with the computed policy result', async () => {
    const s = await sucursal({
      limits: { orderTotalAboveCents: 100000, supportAboveCents: null },
    });
    const created = await intake(s.bot, intakeBody(s.productId)).expect(201);
    await resolve(s.validator, created.body.id, {
      action: 'APPROVE_SHIPPING_CHARGE',
      supportCents: 30000,
    }).expect(200);
    await quote(s.bot, s.productId).expect(201);
    const quotes = await prisma.shippingQuote.findMany({
      where: { tenantId: s.tenantId },
    });
    // The signed approval and the same-pin re-quote.
    expect(quotes).toHaveLength(2);
    for (const row of quotes) {
      expect(row).toMatchObject({
        costCents: 30000,
        creditCents: 30000,
        customerChargeCents: 0,
        supportPolicyVersion: 1,
        supportBreakdown: {
          override: 'SHIPPING_CHARGE_REVIEW',
          winningRule: 'PER_PIECE',
          computedSupportCents: 24000,
        },
      });
    }
    // A policy quote of other pins carries no override.
    const s2 = await sucursal();
    await quote(s2.bot, s2.productId).expect(201);
    const plain = await prisma.shippingQuote.findFirstOrThrow({
      where: { tenantId: s2.tenantId },
    });
    expect(plain.supportBreakdown).not.toHaveProperty('override');
  });

  it('T5 verify: N concurrent intakes of the same pins → exactly one PENDING row, every caller gets it', async () => {
    const s = await sucursal({
      limits: { orderTotalAboveCents: 100000, supportAboveCents: null },
    });
    const bodies = Array.from({ length: 6 }, () => intakeBody(s.productId));
    const answers = await Promise.all(bodies.map((b) => intake(s.bot, b)));
    const statuses = answers.map((a) => a.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 200, 201]);
    const ids = new Set(answers.map((a) => a.body.id as string));
    expect(ids.size).toBe(1);
    expect(
      await prisma.shippingChargeRequest.count({
        where: { tenantId: s.tenantId, status: 'PENDING' },
      }),
    ).toBe(1);
    expect(
      await prisma.shippingChargeRequest.count({
        where: { tenantId: s.tenantId },
      }),
    ).toBe(1);
  });

  it('T5 verify: two reviewers resolving at once → one winner, the other 409; one signed quote reachable by the bot', async () => {
    const s = await sucursal({
      limits: { orderTotalAboveCents: 100000, supportAboveCents: null },
    });
    const other = await world.member(s.tenantId, 'Gerente Beto', [
      'DeliveryZone:validate',
    ]);
    const created = await intake(s.bot, intakeBody(s.productId)).expect(201);
    const id = created.body.id as string;
    const answers = await Promise.all([
      resolve(s.validator, id, {
        action: 'APPROVE_SHIPPING_CHARGE',
        customerChargeCents: 5000,
      }),
      resolve(other, id, {
        action: 'APPROVE_SHIPPING_CHARGE',
        customerChargeCents: 7000,
      }),
    ]);
    const statuses = answers.map((a) => a.status).sort();
    expect(statuses).toEqual([200, 409]);
    const winner = answers.find((a) => a.status === 200)!;
    const loser = answers.find((a) => a.status === 409)!;
    expect(['ALREADY_RESOLVED', 'VERSION_CONFLICT']).toContain(
      loser.body.error,
    );
    expect(JSON.stringify(loser.body)).not.toMatch(/shq_/);
    const charge = winner.body.resolution.quote.customerChargeCents as number;

    const read = await poll(s.bot, id).expect(200);
    expect(read.body.resolution.customerChargeCents).toBe(charge);
    const verified = await verifier.verify(read.body.resolution.quoteId, {
      tenantId: s.tenantId,
      customer: PHONE,
      lines: [{ productId: s.productId, quantity: 2 }],
      destination: DEST,
    });
    expect(verified).toMatchObject({
      status: 'OK',
      quote: { customerChargeCents: charge },
    });
    // Exactly one resolution stored; the bot only ever sees its quote.
    const row = await prisma.shippingChargeRequest.findUniqueOrThrow({
      where: { id },
    });
    expect(row).toMatchObject({
      status: 'RESOLVED',
      version: 2,
      approvedChargeCents: charge,
    });
    expect((await poll(s.bot, id).expect(200)).body.resolution.quoteId).toBe(
      read.body.resolution.quoteId,
    );
  });

  it('T5 verify: resolve replay with the same resolutionRequestId but another decision or amount → 409', async () => {
    const s = await sucursal({
      limits: { orderTotalAboveCents: 100000, supportAboveCents: null },
    });
    const created = await intake(s.bot, intakeBody(s.productId)).expect(201);
    const id = created.body.id as string;
    const resolutionRequestId = randomUUID();
    await resolve(s.validator, id, {
      action: 'APPROVE_SHIPPING_CHARGE',
      customerChargeCents: 5000,
      resolutionRequestId,
    }).expect(200);
    await resolve(s.validator, id, {
      action: 'APPROVE_SHIPPING_CHARGE',
      customerChargeCents: 5000,
      resolutionRequestId,
    }).expect(200);
    for (const body of [
      { action: 'APPROVE_SHIPPING_CHARGE', customerChargeCents: 6000 },
      { action: 'APPROVE_SHIPPING_CHARGE', supportCents: 5000 },
      { action: 'REJECT_SHIPPING_CHARGE' },
    ]) {
      const res = await resolve(s.validator, id, {
        ...body,
        resolutionRequestId,
      }).expect(409);
      expect(res.body).toMatchObject({
        statusCode: 409,
        error: 'IDEMPOTENCY_CONFLICT',
      });
    }
  });

  it('T5 verify: a FREE zone (cost 0) never escalates nor accepts an intake', async () => {
    const s = await sucursal({
      zone: 'FREE',
      limits: { orderTotalAboveCents: 0, supportAboveCents: 0 },
    });
    expect((await quote(s.bot, s.productId).expect(201)).body).toMatchObject({
      zoneStatus: 'FREE',
      quoteId: expect.stringMatching(/^shq_/),
      costCents: 0,
      review: null,
    });
    expect(
      (await intake(s.bot, intakeBody(s.productId)).expect(422)).body,
    ).toMatchObject({ error: 'SHIPPING_CHARGE_REVIEW_NOT_REQUIRED' });
  });

  it('tenant isolation: another sucursal cannot read, resolve nor ACK the review', async () => {
    const a = await sucursal({
      limits: { orderTotalAboveCents: 100000, supportAboveCents: null },
    });
    const b = await sucursal({
      limits: { orderTotalAboveCents: 100000, supportAboveCents: null },
    });
    const created = await intake(a.bot, intakeBody(a.productId)).expect(201);
    await poll(b.bot, created.body.id).expect(404);
    await request(server())
      .get(`${STAFF}/${created.body.id}`)
      .set('Authorization', `Bearer ${b.validator.token}`)
      .expect(404);
    await resolve(b.validator, created.body.id, {
      action: 'REJECT_SHIPPING_CHARGE',
    }).expect(404);
    const list = await request(server())
      .get(STAFF)
      .set('Authorization', `Bearer ${b.validator.token}`)
      .expect(200);
    expect(list.body.data).toEqual([]);
    await request(server())
      .post(`${INTAKE}/${created.body.id}/application-outcome`)
      .set('Authorization', `Bearer ${b.bot}`)
      .send({
        expectedResolutionVersion: 2,
        attemptId: randomUUID(),
        outcome: 'STALE',
      })
      .expect(404);
  });

  it('DELIVERY_ZONE regression: intake and poll unchanged on the same routes', async () => {
    const s = await sucursal();
    const body = {
      sourceRequestId: randomUUID(),
      type: 'DELIVERY_ZONE',
      zipCode: '06700',
      state: 'Ciudad de México',
      municipality: 'Cuauhtémoc',
      neighborhood: 'Roma Norte',
      ...PHONE,
      conversationRef: `wa:${randomUUID()}`,
      lastCustomerMessageAt: new Date(Date.now() - 60_000).toISOString(),
    };
    const created = await intake(s.bot, body).expect(201);
    expect(created.body).toMatchObject({
      type: 'DELIVERY_ZONE',
      status: 'PENDING',
      snapshot: { zipCode: '06700' },
    });
    const read = await poll(s.bot, created.body.id).expect(200);
    expect(read.body).toEqual(created.body);
    const bad = await intake(s.bot, {
      ...body,
      sourceRequestId: randomUUID(),
      extra: 1,
    }).expect(400);
    expect(bad.body).toEqual({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid request',
    });
  });
});
