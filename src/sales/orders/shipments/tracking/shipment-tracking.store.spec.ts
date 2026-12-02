/**
 * pos-orders-shipping / T5 (S6) — the poller's due query must be able to use
 * the partial index `shipments_tracking_due_idx`
 * (`WHERE "status" IN ('PURCHASED', …) AND "trackingNumber" IS NOT NULL`):
 * the enum column is compared directly with the same enum literals, never
 * through a `::text` cast (which the planner cannot match to the predicate).
 */
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../../../../shared/prisma/tenant-prisma.service';
import { PrismaShipmentTrackingStore } from './shipment-tracking.store';

const INDEX_PREDICATE =
  `"status" IN ('PURCHASED', 'PICKUP_REQUESTED', 'IN_TRANSIT', ` +
  `'OUT_FOR_DELIVERY', 'EXCEPTION', 'CANCEL_REQUESTED')`;

const oneLine = (sql: Prisma.Sql) => sql.sql.replace(/\s+/g, ' ');

describe('PrismaShipmentTrackingStore — due query (partial index)', () => {
  // Called as tagged templates: rebuild the Prisma.Sql Prisma would run.
  const queryRaw = jest.fn<Promise<never[]>, [Prisma.Sql]>(() =>
    Promise.resolve([]),
  );
  const executeRaw = jest.fn<Promise<number>, [Prisma.Sql]>(() =>
    Promise.resolve(1),
  );
  const tag =
    <T>(target: jest.Mock<Promise<T>, [Prisma.Sql]>) =>
    (strings: TemplateStringsArray, ...values: unknown[]) =>
      target(Prisma.sql(strings, ...values));
  const store = new PrismaShipmentTrackingStore(
    {} as TenantPrismaService,
    {
      $queryRaw: tag(queryRaw),
      $executeRaw: tag(executeRaw),
    } as unknown as PrismaService,
  );

  beforeEach(() => {
    queryRaw.mockClear();
    executeRaw.mockClear();
  });

  it('findDue compares the enum column with the index literals (no ::text cast, no bound status params)', async () => {
    const staleBefore = new Date('2026-12-02T10:00:00Z');
    await store.findDue(['SKYDROPX', 'ENVIOS_PERROS'], staleBefore, 50);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const sql = queryRaw.mock.calls[0][0];
    const text = oneLine(sql);
    expect(text).toContain(`WHERE ${INDEX_PREDICATE}`);
    expect(text).toContain('"trackingNumber" IS NOT NULL');
    expect(text).not.toContain('"status"::text');
    // Only the providers, the stale threshold and the limit are bound.
    expect(sql.values).toEqual(['SKYDROPX', 'ENVIOS_PERROS', staleBefore, 50]);
  });

  it('claimDue uses the same literal predicate', async () => {
    const staleBefore = new Date('2026-12-02T10:00:00Z');
    const now = new Date('2026-12-02T12:00:00Z');
    await store.claimDue(
      { id: 'shp-1', tenantId: 'ten-1', provider: 'SKYDROPX' },
      staleBefore,
      now,
    );
    const text = oneLine(executeRaw.mock.calls[0][0]);
    expect(text).toContain(INDEX_PREDICATE);
    expect(text).not.toContain('"status"::text');
  });

  it('no providers → no query', async () => {
    await expect(store.findDue([], new Date(), 10)).resolves.toEqual([]);
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
