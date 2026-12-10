/**
 * Branch sales summary aggregate against real PostgreSQL
 * (branch-analytics-summary / bas-2b).
 *
 * The adapter derives both boundaries in SQL with
 * `<date>::timestamp AT TIME ZONE 'America/Mexico_City'` and reads the
 * half-open range `[from, to)`. Running the real statement lets Postgres — not
 * a hardcoded offset — prove the semantics this suite pins down:
 *
 *   - Summer 2021 used the Mexico City DST offset (-05:00), so local midnight
 *     2021-07-01 is 05:00Z; 2026 is standard time (-06:00), so local midnight
 *     2026-07-01 is 06:00Z.
 *   - Only current-tenant CONFIRMED sales with `confirmedAt` inside the range
 *     feed gross/net/collected/debt/count/average-ticket.
 *   - Tendered `sale_payments` rows are never a metric input.
 *   - Settlement flow follows `settledAt`; pending obligations follow refund
 *     `createdAt` against the ALL-TIME settlement ledger, ignoring the cached
 *     `SaleRefund.settledCents` counter.
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { ClsService } from 'nestjs-cls';
import {
  BASELINE_TENANT_ID,
  disconnectIntegrationPrisma,
  resetAndSeedBaseline,
} from '../../../test/integration/reset-db';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { PrismaBranchSalesSummaryRepository } from './prisma-branch-sales-summary.repository';

const SKIP_INTEGRATION =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const describeIfDb = SKIP_INTEGRATION ? describe.skip : describe;

/** Summer 2021: DST offset -05:00, so local midnight 2021-07-01 is 05:00Z. */
const DST_SUMMER_2021 = { from: '2021-07-01', to: '2021-07-02' } as const;
/** 2026: standard offset -06:00, so local midnight 2026-07-01 is 06:00Z. */
const STANDARD_2026 = { from: '2026-07-01', to: '2026-07-02' } as const;
const EMPTY_2030 = { from: '2030-01-01', to: '2030-01-02' } as const;

type SaleStatusLiteral = 'DRAFT' | 'CONFIRMED' | 'CANCELED';

/** `[confirmedAt ISO|null, subtotal, total, paid, debt, status?, tenantId?]` */
type SaleRow = [
  string | null,
  number,
  number,
  number,
  number,
  SaleStatusLiteral?,
  string?,
];

/** `[amountCents, createdAt ISO, cachedSettledCents?, tenantId?]` */
type RefundRow = [number, string, number?, string?];

describeIfDb(
  'PrismaBranchSalesSummaryRepository.aggregate (Integration - Real DB)',
  () => {
    let prisma: PrismaClient;
    let userId: string;

    beforeAll(async () => {
      prisma = new PrismaClient();
      await prisma.$connect();
    });

    // Reset before every case so each starts from the baseline tenant alone,
    // and so a mid-test failure cannot leak rows into the next one.
    beforeEach(async () => {
      await resetAndSeedBaseline();
      userId = await seedUser();
    });

    afterAll(async () => {
      await resetAndSeedBaseline();
      await prisma.$disconnect();
      await disconnectIntegrationPrisma();
    });

    function createRepository(tenantId: string) {
      const store = new Map<string, unknown>([
        ['tenantId', tenantId],
        ['isSuperAdmin', false],
      ]);
      const cls = {
        get: (key: string) => store.get(key),
        set: (key: string, value: unknown) => {
          store.set(key, value);
        },
      } as unknown as ClsService<TenantClsStore>;
      const tenantPrisma = new TenantPrismaService(
        prisma as unknown as ConstructorParameters<
          typeof TenantPrismaService
        >[0],
        cls,
      );
      return new PrismaBranchSalesSummaryRepository(tenantPrisma);
    }

    async function seedUser(): Promise<string> {
      const id = randomUUID();
      await prisma.user.create({
        data: {
          id,
          email: `analytics-${id}@test.local`,
          hashedPassword: 'test',
          name: 'Analytics Fixture',
          isActive: true,
        },
      });
      return id;
    }

    async function seedForeignTenant(): Promise<string> {
      const id = randomUUID();
      await prisma.tenant.create({
        data: { id, name: 'Foreign Branch', slug: `foreign-${id}` },
      });
      return id;
    }

    async function seedSale([
      at,
      subtotalCents,
      totalCents,
      paidCents,
      debtCents,
      status = 'CONFIRMED',
      tenantId = BASELINE_TENANT_ID,
    ]: SaleRow): Promise<string> {
      const id = randomUUID();
      await prisma.sale.create({
        data: {
          id,
          userId,
          tenantId,
          status,
          channel: 'POS',
          deliveryStatus: 'DELIVERED',
          paymentStatus: paidCents > 0 ? 'PAID' : 'CREDIT',
          subtotalCents,
          totalCents,
          paidCents,
          debtCents,
          discountCents: 0,
          confirmedAt: at === null ? null : new Date(at),
        },
      });
      return id;
    }

    async function seedRefund(
      saleId: string,
      [
        amountCents,
        createdAt,
        settledCents = 0,
        tenantId = BASELINE_TENANT_ID,
      ]: RefundRow,
    ): Promise<string> {
      const id = randomUUID();
      await prisma.saleRefund.create({
        data: {
          id,
          tenantId,
          saleId,
          method: 'CASH',
          amountCents,
          settledCents,
          reason: 'CUSTOMER_REQUEST',
          status: 'PENDING',
          createdAt: new Date(createdAt),
        },
      });
      return id;
    }

    /** Ledger row; `tenantId` must match the refund's composite FK. */
    async function seedSettlement(
      saleRefundId: string,
      amountCents: number,
      settledAt: string,
      tenantId = BASELINE_TENANT_ID,
    ): Promise<void> {
      await prisma.saleRefundSettlement.create({
        data: {
          id: randomUUID(),
          tenantId,
          saleRefundId,
          amountCents,
          method: 'CASH',
          settledAt: new Date(settledAt),
        },
      });
    }

    it('proves DST-aware boundaries, CONFIRMED-only accounting, and tenant isolation', async () => {
      const foreignId = await seedForeignTenant();
      const repo = createRepository(BASELINE_TENANT_ID);
      const lower = '2021-07-01T05:00:00.000Z';
      const mid = '2021-07-01T18:00:00.000Z';
      const upper = '2021-07-02T05:00:00.000Z';
      const before = '2021-07-01T04:59:59.999Z';

      // Counted: the lower boundary (05:00Z is local midnight under 2021 DST)
      // plus a mid-range sale. Net totals 100 + 51 = 151, so the average ticket
      // must round 75.5 up to 76.
      const boundarySaleId = await seedSale([lower, 100, 100, 80, 20]);
      await seedSale([mid, 51, 51, 51, 0]);
      // D22 — a confirmed-then-canceled sale is a return: its products count
      // in gross and come back out as `returnsCents` (net unaffected).
      await seedSale([mid, 6000, 600, 600, 0, 'CANCELED']);

      // Tendered cash is never a metric input, however large.
      await prisma.salePayment.create({
        data: {
          id: randomUUID(),
          saleId: boundarySaleId,
          userId,
          tenantId: BASELINE_TENANT_ID,
          method: 'CASH',
          amountCents: 2_000_000_000,
        },
      });

      // One exclusion reason each: exclusive upper boundary, before-range,
      // DRAFT, canceled-never-confirmed, missing `confirmedAt`, foreign tenant.
      const ignored: SaleRow[] = [
        [upper, 9000, 900, 900, 0],
        [before, 8000, 800, 800, 0],
        [mid, 7000, 700, 700, 0, 'DRAFT'],
        [null, 6500, 650, 650, 0, 'CANCELED'],
        [null, 5000, 500, 500, 0],
        [mid, 4000, 400, 400, 0, 'CONFIRMED', foreignId],
      ];
      for (const row of ignored) {
        await seedSale(row);
      }

      await expect(repo.aggregate(DST_SUMMER_2021)).resolves.toEqual({
        grossSalesCents: 6151,
        discountsCents: 0,
        returnsCents: 6000,
        netSalesCents: 151,
        shippingCents: 0,
        collectedCents: 131,
        outstandingDebtCents: 20,
        saleCount: 2,
        averageTicketCents: 76,
        settledRefundsCents: 0,
        pendingRefundObligationsCents: 0,
      });
    });

    it('proves settledAt flow, ledger-authoritative obligations, and refund date bases', async () => {
      const foreignId = await seedForeignTenant();
      const repo = createRepository(BASELINE_TENANT_ID);
      const host = await seedSale([null, 99_999, 99_999, 99_999, 0, 'DRAFT']);
      const foreignHost = await seedSale([
        null,
        77_777,
        77_777,
        77_777,
        0,
        'DRAFT',
        foreignId,
      ]);

      // partialId is partially settled (400 + 300 of 1000 -> 300 pending);
      // fullId is fully settled by the ledger while its cached counter reads 0;
      // corruptId's cached counter claims 800 settled while the ledger holds
      // only 300, so its derived balance must be 500.
      const partialId = await seedRefund(host, [
        1000,
        '2026-07-01T12:00:00.000Z',
      ]);
      const fullId = await seedRefund(host, [500, '2026-07-01T13:00:00.000Z']);
      const corruptId = await seedRefund(host, [
        800,
        '2026-07-01T14:00:00.000Z',
        800,
      ]);
      // Created exactly at the exclusive upper boundary -> never an obligation.
      const upperId = await seedRefund(host, [
        4000,
        '2026-07-02T06:00:00.000Z',
      ]);
      // Created before the range but settled inside it: the settlement is flow,
      // the 650 remaining obligation is not.
      const beforeId = await seedRefund(host, [
        900,
        '2026-06-30T09:00:00.000Z',
      ]);
      const foreignRefundId = await seedRefund(foreignHost, [
        5000,
        '2026-07-01T15:00:00.000Z',
        0,
        foreignId,
      ]);

      // Inside-range flow: the exact lower boundary plus one mid-range
      // settlement. Only these two contribute 550.
      await seedSettlement(beforeId, 250, '2026-07-01T06:00:00.000Z');
      await seedSettlement(partialId, 300, '2026-07-01T23:00:00.000Z');
      // Outside-range ledger rows: before the range and the exclusive upper
      // boundary. They still count in the all-time obligation ledger.
      await seedSettlement(partialId, 400, '2026-06-15T12:00:00.000Z');
      await seedSettlement(fullId, 500, '2026-06-16T12:00:00.000Z');
      await seedSettlement(corruptId, 300, '2026-06-17T12:00:00.000Z');
      await seedSettlement(upperId, 5000, '2026-07-02T06:00:00.000Z');
      await seedSettlement(
        foreignRefundId,
        9000,
        '2026-07-01T07:00:00.000Z',
        foreignId,
      );

      await expect(repo.aggregate(STANDARD_2026)).resolves.toEqual({
        grossSalesCents: 0,
        discountsCents: 0,
        returnsCents: 0,
        netSalesCents: 0,
        shippingCents: 0,
        collectedCents: 0,
        outstandingDebtCents: 0,
        saleCount: 0,
        averageTicketCents: 0,
        settledRefundsCents: 550,
        pendingRefundObligationsCents: 800,
      });
    });

    // D22 / AUTH-RRHH-10 — gross = products (pre-discount subtotal),
    // net = gross − discounts − returns, shipping on its own line.
    it('D22: gross = products, net = gross − discounts − returns, shipping apart', async () => {
      const repo = createRepository(BASELINE_TENANT_ID);
      const mid = '2026-07-01T18:00:00.000Z';
      const seed = async (
        subtotalCents: number,
        discountCents: number,
        shippingChargeCents: number,
        paidCents: number,
        status: SaleStatusLiteral = 'CONFIRMED',
      ) => {
        const totalCents = subtotalCents - discountCents + shippingChargeCents;
        await prisma.sale.create({
          data: {
            id: randomUUID(),
            userId,
            tenantId: BASELINE_TENANT_ID,
            status,
            channel: 'POS',
            deliveryStatus: 'DELIVERED',
            paymentStatus: paidCents >= totalCents ? 'PAID' : 'CREDIT',
            subtotalCents,
            discountCents,
            shippingChargeCents,
            // CHECK sales_shipping_charge_requires_approval (no FK).
            shippingApprovalId:
              shippingChargeCents > 0 ? `approval-${randomUUID()}` : null,
            totalCents,
            paidCents,
            debtCents: totalCents - paidCents,
            confirmedAt: new Date(mid),
          },
        });
      };
      await seed(10_000, 1_000, 500, 9_500); // total 9 500 (incl. 500 shipping)
      await seed(5_000, 0, 0, 3_000); // total 5 000, debt 2 000
      await seed(2_000, 200, 300, 2_100, 'CANCELED'); // returned after confirm

      const result = await repo.aggregate(STANDARD_2026);

      expect(result).toEqual({
        grossSalesCents: 17_000,
        discountsCents: 1_200,
        returnsCents: 1_800,
        netSalesCents: 14_000,
        shippingCents: 500,
        collectedCents: 12_500,
        outstandingDebtCents: 2_000,
        saleCount: 2,
        averageTicketCents: 7_000,
        settledRefundsCents: 0,
        pendingRefundObligationsCents: 0,
      });
      expect(result.netSalesCents).toBe(
        result.grossSalesCents - result.discountsCents - result.returnsCents,
      );
      expect(result.netSalesCents).toBeLessThanOrEqual(result.grossSalesCents);
    });

    // bot-sale-cancel / T4 (doc 74 §8.3) — a store credit payout is a
    // refund row without sale: neither a settled sale refund nor an
    // obligation of the sales summary (the store credit was already counted
    // when it was credited).
    it('ignores store credit payouts (pending and settled)', async () => {
      const repo = createRepository(BASELINE_TENANT_ID);
      const customerId = randomUUID();
      await prisma.customer.create({
        data: { id: customerId, tenantId: BASELINE_TENANT_ID, firstName: 'P' },
      });
      const pendingId = randomUUID();
      const settledId = randomUUID();
      for (const id of [pendingId, settledId]) {
        await prisma.saleRefund.create({
          data: {
            id,
            tenantId: BASELINE_TENANT_ID,
            origin: 'STORE_CREDIT_PAYOUT',
            saleId: null,
            customerId,
            method: 'TRANSFER',
            amountCents: 1000,
            reason: 'OTHER',
            destinationType: 'BANK_TRANSFER',
            destinationClabe: '012180001234567899',
            destinationHolderName: 'Titular',
            createdAt: new Date('2026-07-01T12:00:00.000Z'),
          },
        });
      }
      await seedSettlement(settledId, 1000, '2026-07-01T23:00:00.000Z');

      await expect(repo.aggregate(STANDARD_2026)).resolves.toMatchObject({
        settledRefundsCents: 0,
        pendingRefundObligationsCents: 0,
      });
    });

    // bot-sale-cancel / T4 follow-up D3 — money paid with store credit is
    // not new money (it was counted when the customer first paid): the
    // STORE_CREDIT payments of a sale come out of `collectedCents`, while
    // gross/net/debt/count stay as they are.
    it('D3: collectedCents excludes the amounts paid with store credit', async () => {
      const repo = createRepository(BASELINE_TENANT_ID);
      const mid = '2026-07-01T18:00:00.000Z';
      // 1 000 total: 600 store credit + 400 cash → collected 400.
      const mixedId = await seedSale([mid, 1000, 1000, 1000, 0]);
      // 500 total fully paid with store credit → collected 0.
      const creditOnlyId = await seedSale([mid, 500, 500, 500, 0]);
      // 300 total, cash only → collected 300.
      const cashId = await seedSale([mid, 300, 300, 300, 0]);
      // A canceled sale paid with store credit never counted as collected.
      const canceledId = await seedSale([mid, 200, 200, 200, 0, 'CANCELED']);
      const pay = async (
        saleId: string,
        method: 'CASH' | 'STORE_CREDIT',
        amountCents: number,
      ) =>
        prisma.salePayment.create({
          data: {
            id: randomUUID(),
            saleId,
            userId,
            tenantId: BASELINE_TENANT_ID,
            method,
            amountCents,
          },
        });
      await pay(mixedId, 'STORE_CREDIT', 600);
      await pay(mixedId, 'CASH', 400);
      await pay(creditOnlyId, 'STORE_CREDIT', 500);
      await pay(cashId, 'CASH', 300);
      await pay(canceledId, 'STORE_CREDIT', 200);

      await expect(repo.aggregate(STANDARD_2026)).resolves.toMatchObject({
        grossSalesCents: 2000,
        returnsCents: 200,
        netSalesCents: 1800,
        collectedCents: 700,
        outstandingDebtCents: 0,
        saleCount: 3,
      });
    });

    it('returns all metrics as zero for an empty range', async () => {
      const repo = createRepository(BASELINE_TENANT_ID);

      await expect(repo.aggregate(EMPTY_2030)).resolves.toEqual({
        grossSalesCents: 0,
        discountsCents: 0,
        returnsCents: 0,
        netSalesCents: 0,
        shippingCents: 0,
        collectedCents: 0,
        outstandingDebtCents: 0,
        saleCount: 0,
        averageTicketCents: 0,
        settledRefundsCents: 0,
        pendingRefundObligationsCents: 0,
      });
    });
  },
);
