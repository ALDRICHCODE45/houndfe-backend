/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return */
/**
 * shipping-support-policy / T1 (S1, S2; contract §1, §2, §4.2, §8) — the
 * support policy routes against REAL PostgreSQL through the real JWT →
 * TenantContext → Permissions chain (CASL reading RolePermission rows):
 * lazy seed of version 1 (idempotent, race-free), atomic publish (one active
 * per tenant, partial unique index backstop), validation, history, preview.
 */
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { ClsModule } from 'nestjs-cls';
import request from 'supertest';
import { normalizeTestDatabaseUrl } from '../../../../test/integration/setup/test-database-url';
import { CaslAbilityFactory } from '../../../auth/authorization/casl-ability.factory';
import { PermissionsGuard } from '../../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { JwtStrategy } from '../../../auth/infrastructure/strategies/jwt.strategy';
import { DomainExceptionFilter } from '../../../shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from '../../../shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from '../../../shared/listing/app-validation.pipe';
import { DatabaseModule } from '../../../shared/prisma/prisma.module';
import { TenantContextGuard } from '../../../shared/tenant/tenant-context.guard';
import { SHIPPING_QUOTES_CONFIG } from '../../quotes/shipping-quotes.config';
import { ShippingSupportPolicyService } from '../application/shipping-support-policy.service';
import { ShippingSupportPolicyController } from './shipping-support-policy.controller';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;
const SECRET = 'shipping-support-it-secret';
const jwt = new JwtService({
  secret: SECRET,
  signOptions: { expiresIn: '1h' },
});

const PUBLISH = {
  rules: [
    { type: 'PER_PIECE', amountCents: 10000, minUnitPriceCents: 40000 },
    { type: 'FREE_FROM_TOTAL', minOrderTotalCents: 150000 },
  ],
  appliesTo: { carrier: true, ownRouteSurcharge: false },
  maxPerOrderCents: 20000,
  botEscalation: { orderTotalAboveCents: 500000, supportAboveCents: null },
  note: 'Temporada navideña',
};
const publish = (expectedVersion: number, extra: object = {}) => ({
  ...PUBLISH,
  expectedVersion,
  ...extra,
});

/** PolicyView keys promised to the frontend. */
const VIEW_KEYS = [
  'active',
  'actor',
  'appliesTo',
  'botEscalation',
  'combine',
  'id',
  'maxPerOrderCents',
  'note',
  'publishedAt',
  'rules',
  'version',
];

describeDb('shipping support policy routes (PostgreSQL)', () => {
  let db: PrismaClient;
  let app: INestApplication;
  const tenants: string[] = [];
  const users: string[] = [];

  beforeAll(async () => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[shipping-support]');
    db = new PrismaClient();
    const moduleRef = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'jwt' }),
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
        DatabaseModule,
      ],
      controllers: [ShippingSupportPolicyController],
      providers: [
        ShippingSupportPolicyService,
        {
          provide: SHIPPING_QUOTES_CONFIG,
          useValue: {
            ttlMinutes: 30,
            carrierTimeoutMs: 2000,
            // A non-default env rule: the seed must copy it, not the defaults.
            credit: {
              perUnitCreditCents: 11000,
              unitPriceThresholdCents: 45000,
              appliesToSurcharge: true,
            },
            fakeCarrierEnabled: false,
            isProduction: false,
          },
        },
        JwtStrategy,
        JwtAuthGuard,
        TenantContextGuard,
        PermissionsGuard,
        CaslAbilityFactory,
        {
          provide: ConfigService,
          useValue: { getOrThrow: () => SECRET, get: () => SECRET },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createAppValidationPipe());
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new PrismaExceptionFilter(),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await db.tenant.deleteMany({ where: { id: { in: tenants } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
  });

  async function seedTenant(grants: [string, string][]) {
    const tenantId = randomUUID();
    const userId = randomUUID();
    tenants.push(tenantId);
    users.push(userId);
    await db.tenant.create({
      data: { id: tenantId, name: 'Support IT', slug: `sup-${tenantId}` },
    });
    await db.user.create({
      data: {
        id: userId,
        email: `${userId}@support.invalid`,
        name: 'Dueña',
        hashedPassword: 'not-a-login-hash',
      },
    });
    const role = await db.role.create({
      data: { tenantId, name: `Support ${userId}` },
    });
    for (const [subject, action] of grants) {
      const permission = await db.permission.upsert({
        where: { subject_action: { subject, action } },
        create: { subject, action },
        update: {},
      });
      await db.rolePermission.create({
        data: { roleId: role.id, permissionId: permission.id },
      });
    }
    await db.tenantMembership.create({
      data: { tenantId, userId, roleId: role.id },
    });
    const token = jwt.sign({
      sub: userId,
      email: `${userId}@support.invalid`,
      tenantId,
      tenantSlug: `sup-${tenantId}`,
      isSuperAdmin: false,
    });
    return { tenantId, userId, auth: { Authorization: `Bearer ${token}` } };
  }

  const http = () => request(app.getHttpServer() as Server);
  const reader = () => seedTenant([['ShippingSupport', 'read']]);
  const manager = () => seedTenant([['ShippingSupport', 'manage']]);

  describe('permissions (owner D4)', () => {
    it('403 without read:ShippingSupport on every route', async () => {
      const t = await seedTenant([['Shipment', 'read']]);
      for (const res of [
        await http().get('/shipping/support-policy').set(t.auth),
        await http().get('/shipping/support-policy/versions').set(t.auth),
        await http()
          .post('/shipping/support-policy/preview')
          .set(t.auth)
          .send({ lines: [], shippingCostCents: 0, zoneType: 'CARRIER_ONLY' }),
        await http()
          .put('/shipping/support-policy')
          .set(t.auth)
          .send(publish(1)),
      ]) {
        expect(res.status).toBe(403);
      }
    });

    it('PUT needs manage:ShippingSupport (read is not enough)', async () => {
      const t = await reader();
      const res = await http()
        .put('/shipping/support-policy')
        .set(t.auth)
        .send(publish(1));
      expect(res.status).toBe(403);
      expect(
        await db.shippingSupportPolicy.count({
          where: { tenantId: t.tenantId, version: { gt: 1 } },
        }),
      ).toBe(0);
    });

    it('401 without a token', async () => {
      expect((await http().get('/shipping/support-policy')).status).toBe(401);
    });
  });

  describe('GET /shipping/support-policy — lazy seed of version 1 (§8.2)', () => {
    it('seeds version 1 from the env rule on the first read, PolicyView, no-store', async () => {
      const t = await reader();
      const res = await http().get('/shipping/support-policy').set(t.auth);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({
        id: expect.any(String),
        version: 1,
        active: true,
        publishedAt: expect.any(String),
        actor: null,
        note: 'Migrado de la regla fija',
        rules: [
          { type: 'PER_PIECE', amountCents: 11000, minUnitPriceCents: 45000 },
        ],
        combine: 'MAX',
        appliesTo: { carrier: true, ownRouteSurcharge: true },
        maxPerOrderCents: null,
        botEscalation: { orderTotalAboveCents: null, supportAboveCents: null },
      });
      expect(Object.keys(res.body).sort()).toEqual(VIEW_KEYS);
    });

    it('is idempotent and race-free: concurrent first reads create ONE row', async () => {
      const t = await reader();
      const answers = await Promise.all(
        Array.from({ length: 8 }, () =>
          http().get('/shipping/support-policy').set(t.auth),
        ),
      );
      expect(answers.map((res) => res.status)).toEqual(Array(8).fill(200));
      expect(new Set(answers.map((res) => res.body.id)).size).toBe(1);
      expect(
        await db.shippingSupportPolicy.count({
          where: { tenantId: t.tenantId },
        }),
      ).toBe(1);
    });
  });

  describe('PUT /shipping/support-policy — publish (§2, §4.2)', () => {
    it('publishes version 2 atomically: v1 inactive, v2 the only active, actor stamped', async () => {
      const t = await manager();
      const res = await http()
        .put('/shipping/support-policy')
        .set(t.auth)
        .send(publish(1));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        policy: {
          id: expect.any(String),
          version: 2,
          active: true,
          publishedAt: expect.any(String),
          actor: { id: t.userId, name: 'Dueña' },
          note: 'Temporada navideña',
          rules: PUBLISH.rules,
          combine: 'MAX',
          appliesTo: PUBLISH.appliesTo,
          maxPerOrderCents: 20000,
          botEscalation: PUBLISH.botEscalation,
        },
        warnings: [],
      });
      const rows = await db.shippingSupportPolicy.findMany({
        where: { tenantId: t.tenantId },
        orderBy: { version: 'asc' },
      });
      expect(rows.map((row) => [row.version, row.active])).toEqual([
        [1, false],
        [2, true],
      ]);
      // manage implies read (CASL wildcard).
      const active = await http().get('/shipping/support-policy').set(t.auth);
      expect(active.body.version).toBe(2);
    });

    it('accepts appliesTo both false with warnings NO_SUPPORT_APPLIES', async () => {
      const t = await manager();
      const res = await http()
        .put('/shipping/support-policy')
        .set(t.auth)
        .send(
          publish(1, {
            appliesTo: { carrier: false, ownRouteSurcharge: false },
          }),
        );
      expect(res.status).toBe(200);
      expect(res.body.warnings).toEqual(['NO_SUPPORT_APPLIES']);
      expect(res.body.policy.appliesTo).toEqual({
        carrier: false,
        ownRouteSurcharge: false,
      });
    });

    it('409 POLICY_VERSION_CONFLICT with the current PolicyView when expectedVersion is stale', async () => {
      const t = await manager();
      await http().put('/shipping/support-policy').set(t.auth).send(publish(1));
      const res = await http()
        .put('/shipping/support-policy')
        .set(t.auth)
        .send(publish(1, { note: 'tarde' }));
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        statusCode: 409,
        code: 'POLICY_VERSION_CONFLICT',
        details: {
          currentVersion: 2,
          current: { version: 2, active: true, note: 'Temporada navideña' },
        },
      });
      expect(Object.keys(res.body.details.current).sort()).toEqual(VIEW_KEYS);
      expect(
        await db.shippingSupportPolicy.count({
          where: { tenantId: t.tenantId },
        }),
      ).toBe(2);
    });

    it('concurrent publishes from the same version: one wins, the rest 409, one active', async () => {
      const t = await manager();
      const answers = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          http()
            .put('/shipping/support-policy')
            .set(t.auth)
            .send(publish(1, { note: `p${i}` })),
        ),
      );
      expect(answers.map((res) => res.status).sort()).toEqual([
        200, 409, 409, 409, 409,
      ]);
      const rows = await db.shippingSupportPolicy.findMany({
        where: { tenantId: t.tenantId },
      });
      expect(rows).toHaveLength(2);
      expect(rows.filter((row) => row.active)).toHaveLength(1);
      expect(rows.find((row) => row.active)?.version).toBe(2);
    });

    it.each([
      [publish(1, { rules: [] }), 'rules', 'EMPTY'],
      [publish(1, { combine: 'SUM' }), 'combine', 'OUT_OF_RANGE'],
      [
        publish(1, { rules: [{ type: 'NONE' }, PUBLISH.rules[0]] }),
        'rules',
        'NONE_NOT_ALONE',
      ],
      [
        publish(1, { rules: [{ type: 'PERCENT_OF_COST', percent: 150 }] }),
        'rules[0].percent',
        'OUT_OF_RANGE',
      ],
      [publish(1, { maxPerOrderCents: -1 }), 'maxPerOrderCents', 'NEGATIVE'],
      [{ ...PUBLISH }, 'expectedVersion', 'REQUIRED'],
    ])(
      '400 SUPPORT_POLICY_INVALID %#, nothing published',
      async (body, field, rule) => {
        const t = await manager();
        const res = await http()
          .put('/shipping/support-policy')
          .set(t.auth)
          .send(body);
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({
          statusCode: 400,
          code: 'SUPPORT_POLICY_INVALID',
          details: { field, rule },
        });
        expect(
          await db.shippingSupportPolicy.count({
            where: { tenantId: t.tenantId, version: { gt: 1 } },
          }),
        ).toBe(0);
      },
    );

    it('the partial unique index refuses a second active row (backstop)', async () => {
      const t = await reader();
      await http().get('/shipping/support-policy').set(t.auth);
      await expect(
        db.shippingSupportPolicy.create({
          data: {
            tenantId: t.tenantId,
            version: 2,
            active: true,
            rules: [{ type: 'NONE' }],
            appliesToCarrier: true,
            appliesToOwnRouteSurcharge: true,
          },
        }),
      ).rejects.toThrow();
    });

    it('another tenant never sees the published version', async () => {
      const a = await manager();
      const b = await reader();
      await http().put('/shipping/support-policy').set(a.auth).send(publish(1));
      const res = await http().get('/shipping/support-policy').set(b.auth);
      expect(res.body.version).toBe(1);
    });
  });

  describe('GET /shipping/support-policy/versions', () => {
    it('lists items newest first with actor and Spanish changes vs the previous version', async () => {
      const t = await manager();
      await http()
        .put('/shipping/support-policy')
        .set(t.auth)
        .send(publish(1, { note: 'segunda' }));
      await http()
        .put('/shipping/support-policy')
        .set(t.auth)
        .send(
          publish(2, {
            note: 'tercera',
            rules: [
              {
                type: 'PER_PIECE',
                amountCents: 15000,
                minUnitPriceCents: 40000,
              },
              PUBLISH.rules[1],
            ],
          }),
        );
      const res = await http()
        .get('/shipping/support-policy/versions?limit=2')
        .set(t.auth);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const items = res.body.items as Array<Record<string, unknown>>;
      expect(items.map((v) => [v.version, v.note, v.active])).toEqual([
        [3, 'tercera', true],
        [2, 'segunda', false],
      ]);
      expect(Object.keys(items[0]).sort()).toEqual(
        [...VIEW_KEYS, 'changes'].sort(),
      );
      expect(items[0].actor).toEqual({ id: t.userId, name: 'Dueña' });
      expect(items[0].changes).toEqual(['Apoyo por pieza: $100 → $150']);
      // The previous version of the last item is read beyond the limit.
      expect(items[1].changes).toEqual([
        'Apoyo por pieza: $110 → $100',
        'Precio mínimo por pieza: $450 → $400',
        'Se agregó envío gratis desde $1,500',
        'Aplica a recargo de reparto propio: sí → no',
        'Tope por pedido: sin tope → $200',
        'Escalar en el bot si el pedido supera: sin límite → $5,000',
      ]);
      const all = await http()
        .get('/shipping/support-policy/versions')
        .set(t.auth);
      expect(
        (all.body.items as Array<{ version: number }>).map((v) => v.version),
      ).toEqual([3, 2, 1]);
      expect(all.body.items[2]).toMatchObject({
        note: 'Migrado de la regla fija',
        actor: null,
        changes: ['Versión inicial'],
      });
    });

    it.each(['0', '101', 'abc'])('400 for limit=%s', async (limit) => {
      const t = await reader();
      const res = await http()
        .get(`/shipping/support-policy/versions?limit=${limit}`)
        .set(t.auth);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'SUPPORT_POLICY_INVALID',
        details: { field: 'limit', rule: 'OUT_OF_RANGE' },
      });
    });
  });

  describe('POST /shipping/support-policy/preview', () => {
    it('computes with the active policy (seeded v1)', async () => {
      const t = await reader();
      const res = await http()
        .post('/shipping/support-policy/preview')
        .set(t.auth)
        .send({
          lines: [{ netUnitPriceCents: 60000, quantity: 2 }],
          shippingCostCents: 30000,
          zoneType: 'CARRIER_ONLY',
        });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        policyVersion: 1,
        supportCents: 22000,
        customerChargeCents: 8000,
        winningRule: 'PER_PIECE',
        // L16: each row carries the parameters of the rule that produced it.
        breakdown: [
          {
            type: 'PER_PIECE',
            amountCents: 22000,
            applies: true,
            rule: {
              amountCents: 11000,
              minUnitPriceCents: 45000,
              qualifyingUnits: 2,
            },
          },
        ],
        cappedBy: null,
        freeShippingRemainingCents: null,
        wouldEscalateBot: { escalate: false, reasonCode: null },
      });
    });

    it('previews an unsaved draft and flags ORDER_OVER_LIMIT', async () => {
      const t = await reader();
      const res = await http()
        .post('/shipping/support-policy/preview')
        .set(t.auth)
        .send({
          lines: [{ netUnitPriceCents: 300000, quantity: 2 }],
          shippingCostCents: 30000,
          zoneType: 'CARRIER_ONLY',
          policy: PUBLISH,
        });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        policyVersion: null,
        supportCents: 20000,
        customerChargeCents: 10000,
        cappedBy: 'MAX_PER_ORDER',
        winningRule: 'FREE_FROM_TOTAL',
        // 600000 merchandise > orderTotalAboveCents 500000.
        wouldEscalateBot: { escalate: true, reasonCode: 'ORDER_OVER_LIMIT' },
      });
      // L16: the draft's parameters, not a stored version's.
      expect(res.body.breakdown).toEqual([
        {
          type: 'PER_PIECE',
          amountCents: 20000,
          applies: true,
          rule: {
            amountCents: 10000,
            minUnitPriceCents: 40000,
            qualifyingUnits: 2,
          },
        },
        {
          type: 'FREE_FROM_TOTAL',
          amountCents: 30000,
          applies: true,
          rule: { minOrderTotalCents: 150000 },
        },
      ]);
      // A preview never publishes.
      expect(
        await db.shippingSupportPolicy.count({
          where: { tenantId: t.tenantId, version: { gt: 1 } },
        }),
      ).toBe(0);
    });

    it('flags SUPPORT_OVER_LIMIT and reports applies=false out of scope', async () => {
      const t = await reader();
      const draft = {
        ...PUBLISH,
        maxPerOrderCents: null,
        botEscalation: { orderTotalAboveCents: null, supportAboveCents: 5000 },
      };
      const carrier = await http()
        .post('/shipping/support-policy/preview')
        .set(t.auth)
        .send({
          lines: [{ netUnitPriceCents: 60000, quantity: 1 }],
          shippingCostCents: 30000,
          zoneType: 'CARRIER_ONLY',
          policy: draft,
        });
      expect(carrier.body.wouldEscalateBot).toEqual({
        escalate: true,
        reasonCode: 'SUPPORT_OVER_LIMIT',
      });
      const surcharge = await http()
        .post('/shipping/support-policy/preview')
        .set(t.auth)
        .send({
          lines: [{ netUnitPriceCents: 60000, quantity: 1 }],
          shippingCostCents: 9000,
          zoneType: 'SURCHARGE',
          policy: draft,
        });
      expect(surcharge.body).toMatchObject({
        supportCents: 0,
        customerChargeCents: 9000,
        winningRule: null,
        breakdown: [
          { type: 'PER_PIECE', amountCents: 10000, applies: false },
          { type: 'FREE_FROM_TOTAL', amountCents: 0, applies: false },
        ],
        wouldEscalateBot: { escalate: false, reasonCode: null },
      });
      // T5 verify: a FREE zone (cost 0) never escalates, whatever the limits.
      const free = await http()
        .post('/shipping/support-policy/preview')
        .set(t.auth)
        .send({
          lines: [{ netUnitPriceCents: 600000, quantity: 1 }],
          shippingCostCents: 0,
          zoneType: 'FREE',
          policy: {
            ...draft,
            botEscalation: { orderTotalAboveCents: 0, supportAboveCents: 0 },
          },
        });
      expect(free.body.wouldEscalateBot).toEqual({
        escalate: false,
        reasonCode: null,
      });
    });

    it('400 SUPPORT_POLICY_INVALID for a malformed body or draft', async () => {
      const t = await reader();
      const res = await http()
        .post('/shipping/support-policy/preview')
        .set(t.auth)
        .send({ lines: [], shippingCostCents: 10, zoneType: 'DENIED' });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'SUPPORT_POLICY_INVALID',
        details: { field: 'zoneType', rule: 'OUT_OF_RANGE' },
      });
      const draft = await http()
        .post('/shipping/support-policy/preview')
        .set(t.auth)
        .send({
          lines: [],
          shippingCostCents: 10,
          zoneType: 'FREE',
          policy: { ...PUBLISH, rules: [] },
        });
      expect(draft.body).toMatchObject({
        code: 'SUPPORT_POLICY_INVALID',
        details: { field: 'policy.rules', rule: 'EMPTY' },
      });
    });
  });
});
