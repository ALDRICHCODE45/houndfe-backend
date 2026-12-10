/** OI-2 / S3 adapter unit tests: captured `$queryRaw` shape + malformed guards. */
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { ANALYTICS_TIME_ZONE } from '../domain/analytics.constants';
import { BRANCH_SALES_TIMESERIES_CONTRACT_ERROR_CODE } from '../domain/branch-sales-timeseries.repository';
import { PrismaBranchSalesTimeseriesRepository } from './prisma-branch-sales-timeseries.repository';

const TENANT = 'tenant-1';
const FROM = '2026-01-01';
const TO = '2026-01-03';
const ROW = {
  date: '2026-01-01',
  grossSalesCents: 113n,
  discountsCents: 10n,
  returnsCents: 3n,
  shippingCents: 7n,
  collectedCents: 156n,
  outstandingDebtCents: 68n,
  saleCount: 3n,
};

function makeRepo(rows: unknown[]) {
  const calls: { text: string; values: unknown[] }[] = [];
  const $queryRaw = (strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ text: strings.join('__VALUE__'), values });
    return Promise.resolve(rows);
  };
  const tenantPrisma = {
    getClient: () => ({ $queryRaw: jest.fn($queryRaw) }),
    getTenantId: () => TENANT,
  };
  return {
    repo: new PrismaBranchSalesTimeseriesRepository(
      tenantPrisma as unknown as TenantPrismaService,
    ),
    calls,
  };
}

async function run(rows: unknown[] = [ROW]) {
  const harness = makeRepo(rows);
  const result = await harness.repo.findDailyAggregates({ from: FROM, to: TO });
  return { ...harness, result };
}

describe('PrismaBranchSalesTimeseriesRepository.findDailyAggregates', () => {
  it('maps every row to safe integers, keeping the SQL date, and stays sparse', async () => {
    const { result } = await run();
    expect(Object.entries(result[0])).toEqual([
      ['date', '2026-01-01'],
      ['grossSalesCents', 113],
      ['discountsCents', 10],
      ['returnsCents', 3],
      ['netSalesCents', 100], // D22: gross − discounts − returns
      ['shippingCents', 7],
      ['collectedCents', 156],
      ['outstandingDebtCents', 68],
      ['saleCount', 3],
    ]);
    const { result: empty } = await run([]);
    expect(empty).toEqual([]);
  });
  it('scopes by tenant once, normalizes both sides to UTC, and reads the confirmed cohort (D22: incl. later-canceled)', async () => {
    const { calls } = await run();
    const { text, values } = calls[0];
    expect(calls).toHaveLength(1);
    // T4 follow-up D3 — + the store credit payments subquery.
    expect(values.filter((v) => v === TENANT)).toHaveLength(2);
    expect(values.filter((v) => v === ANALYTICS_TIME_ZONE)).toHaveLength(3);
    expect(values).toEqual(expect.arrayContaining([FROM, TO]));
    expect(text.match(/\(?"tenantId" = /g)).toHaveLength(2);
    expect(text).toMatch(/sp\."method" = 'STORE_CREDIT'/);
    expect(text.match(/::date::timestamp AT TIME ZONE /g)).toHaveLength(2);
    expect(text.match(/AT TIME ZONE 'UTC'/g)).toHaveLength(3);
    expect(text.match(/\) AT TIME ZONE 'UTC'\)/g)).toHaveLength(2);
    expect(text.match(/"confirmedAt" >= |"confirmedAt" < /g)).toHaveLength(2);
    expect(text).toMatch(/to_char\(.*'YYYY-MM-DD'\)/);
    expect(text).toMatch(/"status" IN \('CONFIRMED', 'CANCELED'\)/);
    expect(text).toMatch(
      /SUM\("subtotalCents" - "discountCents"\)\s+FILTER \(WHERE "status" = 'CANCELED'\)/,
    );
    expect(text).toMatch(/COUNT\(\*\) FILTER \(WHERE "status" = 'CONFIRMED'\)/);
    expect(text).not.toMatch(/"totalCents"/);
    expect(text).toMatch(/"confirmedAt" IS NOT NULL/);
    expect(text).not.toMatch(
      /AVG|average|sale_refunds|sale_refund_settlements/,
    );
    // `sale_payments` only for the STORE_CREDIT tender (D3).
    expect(text.match(/"sale_payments"/g)).toHaveLength(1);
    expect(ANALYTICS_TIME_ZONE).toBe('America/Mexico_City');
  });

  it.each([undefined, null, '113', 1.5])(
    'rejects a malformed metric (%p) with the stable code',
    async (malformed) => {
      const failure = run([{ ...ROW, discountsCents: malformed }]);
      await expect(failure).rejects.toMatchObject({
        code: BRANCH_SALES_TIMESERIES_CONTRACT_ERROR_CODE,
      });
    },
  );

  it('rejects an out-of-range aggregate and a malformed date', async () => {
    const huge = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
    for (const bad of [{ saleCount: huge }, { date: '2026-1-1' }]) {
      await expect(run([{ ...ROW, ...bad }])).rejects.toMatchObject({
        code: BRANCH_SALES_TIMESERIES_CONTRACT_ERROR_CODE,
      });
    }
  });
});
