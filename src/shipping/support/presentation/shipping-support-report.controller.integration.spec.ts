/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/**
 * shipping-support-policy / T3 (S4; contract §4.3, §11.1 Q5, §12.5) —
 * `GET /shipping/support-policy/report` against REAL PostgreSQL through the
 * real JWT → TenantContext → Permissions chain: bot sales (quote row) and
 * POS orders (selected option / own-route block inside the quote JSON, NOT
 * the headline columns), every rule group, cancelled / drafts / pickup
 * excluded, business-timezone day boundary, 403, tenant isolation.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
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
import { ShippingSupportReportService } from '../application/shipping-support-report.service';
import { ShippingSupportReportController } from './shipping-support-report.controller';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;
const SECRET = 'shipping-support-report-it-secret';
const jwt = new JwtService({
  secret: SECRET,
  signOptions: { expiresIn: '1h' },
});

/** A priced charge as the engine stores it (with or without snapshot). */
interface Charge {
  costCents: number;
  creditCents: number;
  customerChargeCents: number;
  winningRule?: string | null;
  /** false → written before the policy existed (no snapshot keys). */
  snapshot?: boolean;
  insuranceCostCents?: number | null;
  /** T5 verify: a staff-approved bot quote with its computed support. */
  override?: { computedSupportCents: number };
  /** Stored breakdown rows (default none). */
  breakdown?: unknown[];
}

function snapshotKeys(charge: Charge) {
  if (charge.snapshot === false) return {};
  return {
    supportPolicyId: 'policy-1',
    supportPolicyVersion: 2,
    supportBreakdown: {
      breakdown: charge.breakdown ?? [],
      winningRule: charge.winningRule ?? null,
      cappedBy: null,
      freeShippingRemainingCents: null,
      ...(charge.override
        ? {
            override: 'SHIPPING_CHARGE_REVIEW',
            computedSupportCents: charge.override.computedSupportCents,
          }
        : {}),
    },
  };
}

const json = (value: unknown) => value as Prisma.InputJsonValue;

// Mexico City is UTC−6 all year (no DST since 2022).
const DEC1_LOCAL_NOON = new Date('2026-12-01T18:00:00Z');
const DEC1_LOCAL_2330 = new Date('2026-12-02T05:30:00Z');
const DEC2_LOCAL_0000 = new Date('2026-12-02T06:00:00Z');
const DEC2_LOCAL_NOON = new Date('2026-12-02T18:00:00Z');

describeDb('GET /shipping/support-policy/report (PostgreSQL)', () => {
  let db: PrismaClient;
  let app: INestApplication;
  const tenants: string[] = [];
  const users: string[] = [];

  beforeAll(async () => {
    normalizeTestDatabaseUrl(
      process.env.DATABASE_URL,
      '[shipping-support-report]',
    );
    db = new PrismaClient();
    const moduleRef = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'jwt' }),
        ClsModule.forRoot({ global: true, middleware: { mount: true } }),
        DatabaseModule,
      ],
      controllers: [ShippingSupportReportController],
      providers: [
        ShippingSupportReportService,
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
      data: { id: tenantId, name: 'Report IT', slug: `rep-${tenantId}` },
    });
    await db.user.create({
      data: {
        id: userId,
        email: `${userId}@support-report.invalid`,
        name: 'Gerente',
        hashedPassword: 'not-a-login-hash',
      },
    });
    const role = await db.role.create({
      data: { tenantId, name: `Report ${userId}` },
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
      email: `${userId}@support-report.invalid`,
      tenantId,
      tenantSlug: `rep-${tenantId}`,
      isSuperAdmin: false,
    });
    return { tenantId, userId, auth: { Authorization: `Bearer ${token}` } };
  }

  type Tenant = Awaited<ReturnType<typeof seedTenant>>;

  function quoteBase(tenantId: string) {
    return {
      tenantId,
      tokenHash: randomBytes(32).toString('hex'),
      lines: json([]),
      destination: json({}),
      zone: json({}),
      expiresAt: new Date('2027-01-01T00:00:00Z'),
    };
  }

  /** A bot (ONLINE) sale backed by a BOT quote row. */
  async function botSale(
    t: Tenant,
    charge: Charge,
    opts: { confirmedAt?: Date; status?: 'CONFIRMED' | 'CANCELED' } = {},
  ) {
    const snap = snapshotKeys(charge);
    const quote = await db.shippingQuote.create({
      data: {
        ...quoteBase(t.tenantId),
        source: 'BOT',
        phoneCountryCode: '52',
        phone: '5512345678',
        // Own-route surcharge: no carrier/box columns needed by the shape CHECK.
        zoneType: 'SURCHARGE',
        costCents: charge.costCents,
        creditCents: charge.creditCents,
        customerChargeCents: charge.customerChargeCents,
        ...('supportPolicyId' in snap
          ? {
              supportPolicyId: snap.supportPolicyId,
              supportPolicyVersion: snap.supportPolicyVersion,
              supportBreakdown: json(snap.supportBreakdown),
            }
          : {}),
      },
    });
    const status = opts.status ?? 'CONFIRMED';
    return db.sale.create({
      data: {
        tenantId: t.tenantId,
        userId: t.userId,
        channel: 'ONLINE',
        status,
        confirmedAt: opts.confirmedAt ?? DEC1_LOCAL_NOON,
        ...(status === 'CANCELED' ? { canceledAt: DEC1_LOCAL_NOON } : {}),
        fulfillmentMode: 'DELIVERY',
        shippingChargeCents: charge.customerChargeCents,
        shippingQuoteRecordId: quote.id,
      },
    });
  }

  /**
   * A POS order whose selection is `selected` (an option or the own-route
   * block) inside a quote whose HEADLINE columns are deliberately different
   * (a decoy): the report must read the selected option.
   */
  async function posOrder(
    t: Tenant,
    selected: Charge,
    opts: {
      ownRoute?: boolean;
      chargedCents?: number;
      insuranceToCustomer?: boolean;
      adjustment?: boolean | 'CHARGE' | 'OPTION_CHANGE';
      confirmedAt?: Date;
      status?: 'CONFIRMED' | 'DRAFT';
    } = {},
  ) {
    const insurance =
      opts.insuranceToCustomer && selected.insuranceCostCents
        ? selected.insuranceCostCents
        : 0;
    const computed = selected.customerChargeCents + insurance;
    const sale = await db.sale.create({
      data: {
        tenantId: t.tenantId,
        userId: t.userId,
        channel: 'POS',
        status: opts.status ?? 'CONFIRMED',
        confirmedAt:
          opts.status === 'DRAFT'
            ? null
            : (opts.confirmedAt ?? DEC1_LOCAL_NOON),
        deliveryMethod: opts.ownRoute ? 'OWN_ROUTE' : 'CARRIER',
        fulfillmentMode: 'DELIVERY',
      },
    });
    const decoy = {
      costCents: 99999,
      creditCents: 77777,
      customerChargeCents: 22222,
      winningRule: 'FIXED_PER_ORDER',
    };
    const option = (optionId: string, charge: Charge) => ({
      optionId,
      provider: 'SKYDROPX',
      carrier: 'dhl',
      service: 'express',
      etaDays: 2,
      costCents: charge.costCents,
      insuranceCostCents: charge.insuranceCostCents ?? null,
      creditCents: charge.creditCents,
      customerChargeCents: charge.customerChargeCents,
      recommended: optionId === 'opt_1',
      ...snapshotKeys(charge),
    });
    const ownRouteBlock = (charge: Charge) => ({
      costCents: charge.costCents,
      creditCents: charge.creditCents,
      customerChargeCents: charge.customerChargeCents,
      ...snapshotKeys(charge),
    });
    const decoySnap = snapshotKeys(decoy);
    const quote = await db.shippingQuote.create({
      data: {
        ...quoteBase(t.tenantId),
        source: 'POS',
        saleId: sale.id,
        options: json(
          opts.ownRoute
            ? [option('opt_1', decoy)]
            : [option('opt_1', decoy), option('opt_2', selected)],
        ),
        ownRoute: json(
          opts.ownRoute ? ownRouteBlock(selected) : ownRouteBlock(decoy),
        ),
        costCents: decoy.costCents,
        creditCents: decoy.creditCents,
        customerChargeCents: decoy.customerChargeCents,
        supportPolicyId: decoySnap.supportPolicyId,
        supportPolicyVersion: decoySnap.supportPolicyVersion,
        supportBreakdown: json(decoySnap.supportBreakdown),
      },
    });
    const charged = opts.chargedCents ?? computed;
    await db.sale.update({
      where: { id: sale.id },
      data: {
        shippingQuoteRecordId: quote.id,
        selectedShippingOptionId: opts.ownRoute ? 'own_route' : 'opt_2',
        shippingChargeComputedCents: computed,
        shippingChargeCents: charged,
        shippingInsuranceChargedToCustomer: opts.insuranceToCustomer ?? null,
      },
    });
    if (opts.adjustment) {
      await db.saleShippingChargeAdjustment.create({
        data: {
          tenantId: t.tenantId,
          saleId: sale.id,
          kind:
            opts.adjustment === 'OPTION_CHANGE' ? 'OPTION_CHANGE' : 'CHARGE',
          previousCents:
            opts.adjustment === 'OPTION_CHANGE' ? charged : computed,
          newCents: charged,
          computedCents: computed,
          reason: 'Cliente frecuente',
          userId: t.userId,
        },
      });
    }
    return sale;
  }

  const http = () => request(app.getHttpServer() as Server);
  const reader = () => seedTenant([['ShippingSupport', 'read']]);
  const report = (t: Tenant, query: string) =>
    http().get(`/shipping/support-policy/report?${query}`).set(t.auth);
  interface ReportBody {
    groups: Array<{ key: string; orders: number }>;
  }
  const groupsOf = (body: unknown) => (body as ReportBody).groups;
  const groupOf = (body: unknown, key: string) =>
    groupsOf(body).find((g) => g.key === key);

  describe('permissions and validation', () => {
    it('403 without read:ShippingSupport; 401 without a token', async () => {
      const t = await seedTenant([['Shipment', 'read']]);
      expect((await report(t, 'from=2026-12-01&to=2026-12-02')).status).toBe(
        403,
      );
      expect(
        (
          await http().get(
            '/shipping/support-policy/report?from=2026-12-01&to=2026-12-02',
          )
        ).status,
      ).toBe(401);
    });

    it('manage:ShippingSupport also reads it', async () => {
      const t = await seedTenant([['ShippingSupport', 'manage']]);
      const res = await report(t, 'from=2026-12-01&to=2026-12-02');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it.each([
      ['to=2026-12-02', 'from', 'REQUIRED'],
      ['from=2026-12-01', 'to', 'REQUIRED'],
      ['from=2026-12-1&to=2026-12-02', 'from', 'INVALID_DATE'],
      ['from=2026-12-01&from=2026-12-02&to=2026-12-03', 'from', 'INVALID_DATE'],
      ['from=2026-12-02&to=2026-12-02', 'to', 'NOT_AFTER_FROM'],
      ['from=2026-01-01&to=2027-01-03', 'to', 'OUT_OF_RANGE'],
      ['from=2026-12-01&to=2026-12-02&groupBy=week', 'groupBy', 'OUT_OF_RANGE'],
    ])('%s → 400 %s %s', async (query, field, rule) => {
      const t = await reader();
      const res = await report(t, query);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        statusCode: 400,
        error: 'SUPPORT_REPORT_INVALID',
        code: 'SUPPORT_REPORT_INVALID',
        details: { field, rule },
      });
    });
  });

  describe('grouping', () => {
    let t: Tenant;

    beforeAll(async () => {
      t = await reader();
      // Bot, PER_PIECE: cost 30000, support 24000, charged 6000.
      await botSale(t, {
        costCents: 30000,
        creditCents: 24000,
        customerChargeCents: 6000,
        winningRule: 'PER_PIECE',
      });
      // Bot, priced before the policy (no snapshot): LEGACY.
      await botSale(t, {
        costCents: 20000,
        creditCents: 12000,
        customerChargeCents: 8000,
        snapshot: false,
      });
      // Bot, cancelled: excluded.
      await botSale(
        t,
        {
          costCents: 50000,
          creditCents: 50000,
          customerChargeCents: 0,
          winningRule: 'FREE_FROM_TOTAL',
        },
        { status: 'CANCELED' },
      );
      // POS carrier option 2, FREE_FROM_TOTAL, insured (customer pays 1500).
      await posOrder(
        t,
        {
          costCents: 25000,
          creditCents: 25000,
          customerChargeCents: 0,
          winningRule: 'FREE_FROM_TOTAL',
          insuranceCostCents: 1500,
        },
        { insuranceToCustomer: true },
      );
      // POS carrier, PERCENT_OF_COST, manager charged 0 instead of 10000.
      await posOrder(
        t,
        {
          costCents: 20000,
          creditCents: 10000,
          customerChargeCents: 10000,
          winningRule: 'PERCENT_OF_COST',
        },
        { chargedCents: 0, adjustment: true },
      );
      // POS own route, support 0: NO_SUPPORT; manager charged MORE (+500).
      await posOrder(
        t,
        {
          costCents: 8000,
          creditCents: 0,
          customerChargeCents: 8000,
          winningRule: null,
        },
        { ownRoute: true, chargedCents: 8500, adjustment: true },
      );
      // POS, the sale charge (4000) differs from the option (5000) without an
      // audit row: the report takes the sale → charged 4000, manual 1000.
      await posOrder(
        t,
        {
          costCents: 10000,
          creditCents: 5000,
          customerChargeCents: 5000,
          winningRule: 'FIXED_PER_ORDER',
        },
        { chargedCents: 4000 },
        // Confirmed on Dec 2 local.
      ).then((sale) =>
        db.sale.update({
          where: { id: sale.id },
          data: { confirmedAt: DEC2_LOCAL_NOON },
        }),
      );
      // POS draft: excluded.
      await posOrder(
        t,
        {
          costCents: 9000,
          creditCents: 9000,
          customerChargeCents: 0,
          winningRule: 'FREE_FROM_TOTAL',
        },
        { status: 'DRAFT' },
      );
      // POS own route in a FREE zone (cost 0): nothing to support, excluded.
      await posOrder(
        t,
        {
          costCents: 0,
          creditCents: 0,
          customerChargeCents: 0,
          winningRule: null,
        },
        { ownRoute: true },
      );
      // POS counter sale without shipping: excluded.
      await db.sale.create({
        data: {
          tenantId: t.tenantId,
          userId: t.userId,
          channel: 'POS',
          status: 'CONFIRMED',
          confirmedAt: DEC1_LOCAL_NOON,
        },
      });
    });

    const all = 'from=2026-12-01&to=2026-12-03';
    const expectedTotals = {
      orders: 6,
      costCents: 30000 + 20000 + 25000 + 20000 + 8000 + 10000,
      supportCents: 24000 + 12000 + 25000 + 10000 + 0 + 5000,
      // 6000 + 8000 + (1500 − 1500 insurance) + 0 + 8500 + 4000
      chargedCents: 6000 + 8000 + 0 + 0 + 8500 + 4000,
      manualAdjustmentCents: 10000 - 500 + 1000,
    };

    it('rule: every group, the selected POS option (not the headline), totals once', async () => {
      const res = await report(t, `${all}&groupBy=rule`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        from: '2026-12-01',
        to: '2026-12-03',
        groupBy: 'rule',
        timeZone: 'America/Mexico_City',
      });
      expect(res.body.groups).toEqual([
        {
          key: 'PER_PIECE',
          orders: 1,
          costCents: 30000,
          supportCents: 24000,
          chargedCents: 6000,
          manualAdjustmentCents: 0,
        },
        {
          key: 'FREE_FROM_TOTAL',
          orders: 1,
          costCents: 25000,
          supportCents: 25000,
          chargedCents: 0,
          manualAdjustmentCents: 0,
        },
        {
          key: 'PERCENT_OF_COST',
          orders: 1,
          costCents: 20000,
          supportCents: 10000,
          chargedCents: 0,
          manualAdjustmentCents: 10000,
        },
        {
          key: 'FIXED_PER_ORDER',
          orders: 1,
          costCents: 10000,
          supportCents: 5000,
          chargedCents: 4000,
          manualAdjustmentCents: 1000,
        },
        {
          key: 'NO_SUPPORT',
          orders: 1,
          costCents: 8000,
          supportCents: 0,
          chargedCents: 8500,
          manualAdjustmentCents: -500,
        },
        {
          key: 'LEGACY',
          orders: 1,
          costCents: 20000,
          supportCents: 12000,
          chargedCents: 8000,
          manualAdjustmentCents: 0,
        },
        {
          key: 'MANUAL_ADJUSTMENT',
          orders: 3,
          costCents: 38000,
          supportCents: 15000,
          chargedCents: 12500,
          manualAdjustmentCents: 10500,
        },
      ]);
      expect(res.body.totals).toEqual(expectedTotals);
    });

    it('channel: POS vs CHATBOT', async () => {
      const res = await report(t, `${all}&groupBy=channel`);
      expect(res.status).toBe(200);
      expect(groupOf(res.body, 'CHATBOT')).toMatchObject({
        orders: 2,
        costCents: 50000,
        supportCents: 36000,
        chargedCents: 14000,
        manualAdjustmentCents: 0,
      });
      expect(groupOf(res.body, 'POS')).toMatchObject({
        orders: 4,
        costCents: 63000,
        supportCents: 40000,
        chargedCents: 12500,
        manualAdjustmentCents: 10500,
      });
      expect(res.body.totals).toEqual(expectedTotals);
    });

    it('day (default groupBy): local dates, dense', async () => {
      const res = await report(t, all);
      expect(res.status).toBe(200);
      expect(res.body.groupBy).toBe('day');
      expect(groupsOf(res.body).map((g) => g.key)).toEqual([
        '2026-12-01',
        '2026-12-02',
      ]);
      expect(groupOf(res.body, '2026-12-01').orders).toBe(5);
      expect(groupOf(res.body, '2026-12-02')).toEqual({
        key: '2026-12-02',
        orders: 1,
        costCents: 10000,
        supportCents: 5000,
        chargedCents: 4000,
        manualAdjustmentCents: 1000,
      });
      expect(res.body.totals).toEqual(expectedTotals);
    });

    it('another tenant sees none of these orders', async () => {
      const other = await reader();
      await botSale(other, {
        costCents: 1000,
        creditCents: 1000,
        customerChargeCents: 0,
        winningRule: 'FIXED_PER_ORDER',
      });
      const res = await report(other, `${all}&groupBy=channel`);
      expect(res.body.totals).toEqual({
        orders: 1,
        costCents: 1000,
        supportCents: 1000,
        chargedCents: 0,
        manualAdjustmentCents: 0,
      });
      // And this tenant does not see the other one's order.
      const mine = await report(t, `${all}&groupBy=channel`);
      expect(mine.body.totals).toEqual(expectedTotals);
    });
  });

  it('T2/T3 verify D1: a charged order changed to another option (OPTION_CHANGE, charge kept) reports the real charged shipping', async () => {
    const t = await reader();
    // Charged 15000 shipping + 2000 insurance for the first option; then
    // changed to opt_2 (cost 30000, support 24000, customer charge 6000):
    // the sale keeps 17000.
    await posOrder(
      t,
      {
        costCents: 30000,
        creditCents: 24000,
        customerChargeCents: 6000,
        winningRule: 'PER_PIECE',
        insuranceCostCents: 2000,
      },
      {
        insuranceToCustomer: true,
        chargedCents: 17000,
        adjustment: 'OPTION_CHANGE',
      },
    );
    const res = await report(t, 'from=2026-12-01&to=2026-12-02&groupBy=rule');
    expect(res.status).toBe(200);
    const changed = {
      orders: 1,
      costCents: 30000,
      supportCents: 24000,
      chargedCents: 15000,
      manualAdjustmentCents: -9000,
    };
    expect(res.body.totals).toEqual(changed);
    expect(groupOf(res.body, 'PER_PIECE')).toEqual({
      key: 'PER_PIECE',
      ...changed,
    });
    expect(groupOf(res.body, 'MANUAL_ADJUSTMENT')).toEqual({
      key: 'MANUAL_ADJUSTMENT',
      ...changed,
    });
  });

  it('T5 verify: a staff-approved bot quote counts in MANUAL_ADJUSTMENT (computed charge − charged), in its computed rule group', async () => {
    const t = await reader();
    // Policy PER_PIECE 24000 of 30000; staff approved charge 5000.
    await botSale(t, {
      costCents: 30000,
      creditCents: 25000,
      customerChargeCents: 5000,
      winningRule: 'PER_PIECE',
      override: { computedSupportCents: 24000 },
    });
    const res = await report(t, 'from=2026-12-01&to=2026-12-02&groupBy=rule');
    expect(res.status).toBe(200);
    const approved = {
      orders: 1,
      costCents: 30000,
      supportCents: 24000,
      chargedCents: 5000,
      manualAdjustmentCents: 1000,
    };
    expect(res.body.totals).toEqual(approved);
    expect(groupOf(res.body, 'PER_PIECE')).toEqual({
      key: 'PER_PIECE',
      ...approved,
    });
    expect(groupOf(res.body, 'MANUAL_ADJUSTMENT')).toEqual({
      key: 'MANUAL_ADJUSTMENT',
      ...approved,
    });
  });

  it('L16: breakdown rows with and without the rule parameters report alike', async () => {
    const t = await reader();
    // Pre-L16 snapshot: rows without `rule`.
    await botSale(t, {
      costCents: 30000,
      creditCents: 24000,
      customerChargeCents: 6000,
      winningRule: 'PER_PIECE',
      breakdown: [{ type: 'PER_PIECE', amountCents: 24000, applies: true }],
    });
    // L16 snapshot: rows with `rule`.
    await posOrder(t, {
      costCents: 20000,
      creditCents: 12000,
      customerChargeCents: 8000,
      winningRule: 'PER_PIECE',
      breakdown: [
        {
          type: 'PER_PIECE',
          amountCents: 12000,
          applies: true,
          rule: {
            amountCents: 12000,
            minUnitPriceCents: 50000,
            qualifyingUnits: 1,
          },
        },
      ],
    });
    const res = await report(t, 'from=2026-12-01&to=2026-12-02&groupBy=rule');
    expect(res.status).toBe(200);
    const both = {
      orders: 2,
      costCents: 50000,
      supportCents: 36000,
      chargedCents: 14000,
      manualAdjustmentCents: 0,
    };
    expect(res.body.totals).toEqual(both);
    expect(groupOf(res.body, 'PER_PIECE')).toEqual({
      key: 'PER_PIECE',
      ...both,
    });
  });

  it('L8 «B»: FREE preset with the insurance charged → charged shipping 0 (not negative)', async () => {
    const t = await reader();
    // FREE keeps only the insurance the customer pays (2500).
    await posOrder(
      t,
      {
        costCents: 20000,
        creditCents: 10000,
        customerChargeCents: 10000,
        winningRule: 'PERCENT_OF_COST',
        insuranceCostCents: 2500,
      },
      { insuranceToCustomer: true, chargedCents: 2500, adjustment: 'CHARGE' },
    );
    const res = await report(t, 'from=2026-12-01&to=2026-12-02&groupBy=rule');
    expect(res.status).toBe(200);
    expect(res.body.totals).toEqual({
      orders: 1,
      costCents: 20000,
      supportCents: 10000,
      chargedCents: 0,
      manualAdjustmentCents: 10000,
    });
    expect(groupOf(res.body, 'MANUAL_ADJUSTMENT')!.orders).toBe(1);
  });

  it('business-timezone boundary: 23:30 local stays on its day, 00:00 local opens the next', async () => {
    const t = await reader();
    const charge = {
      costCents: 10000,
      creditCents: 4000,
      customerChargeCents: 6000,
      winningRule: 'PER_PIECE',
    };
    await botSale(t, charge, { confirmedAt: DEC1_LOCAL_2330 });
    await botSale(t, charge, { confirmedAt: DEC2_LOCAL_0000 });

    const dec1 = await report(t, 'from=2026-12-01&to=2026-12-02');
    expect(dec1.body.groups).toEqual([
      {
        key: '2026-12-01',
        orders: 1,
        costCents: 10000,
        supportCents: 4000,
        chargedCents: 6000,
        manualAdjustmentCents: 0,
      },
    ]);
    expect(dec1.body.totals.orders).toBe(1);

    const both = await report(t, 'from=2026-12-01&to=2026-12-03');
    expect(groupsOf(both.body).map((g) => [g.key, g.orders])).toEqual([
      ['2026-12-01', 1],
      ['2026-12-02', 1],
    ]);
  });
});
