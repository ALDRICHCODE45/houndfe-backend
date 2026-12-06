/**
 * audit-decisions-r2 / T6 (S8) — the per-sucursal work calendar against real
 * PostgreSQL, through the real `TenantPrismaService` (tenant-extended client,
 * `TenantWorkCalendar` in TENANT_SCOPED_MODELS):
 *
 *  - PUT then GET round trip (and the stored row);
 *  - tenant isolation: sucursal B cannot read or overwrite A's calendar;
 *  - a vacation request's `businessDays` counted with a saved Monday–Saturday
 *    calendar plus a company rest day, on top of the LFT art. 74 holidays.
 *
 * The harness `globalSetup` runs `prisma migrate deploy` on the guarded test
 * database, so the `tenant_work_calendars` migration is applied there.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import type { ClsService } from 'nestjs-cls';
import {
  BASELINE_TENANT_ID,
  disconnectIntegrationPrisma,
  resetAndSeedBaseline,
} from '../../../test/integration/reset-db';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { PrismaEmployeeRepository } from '../infrastructure/prisma-employee.repository';
import { EmployeeTimeOffService } from './employee-time-off.service';
import { WorkCalendarService } from './work-calendar.service';

const SKIP_INTEGRATION =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const describeIfDb = SKIP_INTEGRATION ? describe.skip : describe;

const TENANT_A = BASELINE_TENANT_ID;
const TENANT_B = '00000000-0000-0000-0000-0000000006b2';
const NOW = new Date('2027-02-15T18:00:00.000Z');

const MONDAY_TO_SATURDAY = [1, 2, 3, 4, 5, 6];
const REST_DAY = {
  date: '2027-03-10',
  name: 'Aniversario de la empresa',
  recurring: false,
};

describeIfDb('WorkCalendarService (PostgreSQL integration)', () => {
  let prisma: PrismaClient;
  let tenantPrisma: TenantPrismaService;
  let calendars: WorkCalendarService;
  const store = new Map<string, unknown>();
  const cls = {
    get: (key: string) => store.get(key),
    set: (key: string, value: unknown) => {
      store.set(key, value);
    },
  } as unknown as ClsService<TenantClsStore>;

  const asTenant = (tenantId: string): void => {
    store.set('tenantId', tenantId);
    store.set('isSuperAdmin', false);
  };

  beforeAll(async () => {
    prisma = new PrismaClient();
    await prisma.$connect();
    tenantPrisma = new TenantPrismaService(
      prisma as unknown as ConstructorParameters<typeof TenantPrismaService>[0],
      cls,
    );
    calendars = new WorkCalendarService(tenantPrisma, () => NOW);
  });

  beforeEach(async () => {
    await resetAndSeedBaseline();
    await prisma.tenant.create({
      data: { id: TENANT_B, name: 'Sucursal B', slug: 'work-calendar-b' },
    });
    store.clear();
    asTenant(TENANT_A);
  });

  afterAll(async () => {
    await resetAndSeedBaseline();
    await prisma.$disconnect();
    await disconnectIntegrationPrisma();
  });

  it('PUT then GET round-trips the calendar and stores one row per sucursal', async () => {
    const actor = randomUUID();

    await expect(calendars.get()).resolves.toMatchObject({
      isDefault: true,
      workingDays: [1, 2, 3, 4, 5],
      companyRestDays: [],
      year: 2027,
      updatedAt: null,
    });

    const saved = await calendars.put(
      {
        workingDays: [6, 1, 2, 3, 4, 5],
        companyRestDays: [REST_DAY],
      },
      actor,
    );
    expect(saved).toMatchObject({
      isDefault: false,
      workingDays: MONDAY_TO_SATURDAY,
      companyRestDays: [REST_DAY],
      companyRestDaysInYear: [REST_DAY],
    });

    const read = await calendars.get(2027);
    expect(read).toEqual(saved);
    expect(read.updatedAt).not.toBeNull();

    const rows = await prisma.tenantWorkCalendar.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: TENANT_A,
      workingDays: MONDAY_TO_SATURDAY,
      companyRestDays: [REST_DAY],
      updatedById: actor,
    });

    // A second PUT updates the same row (upsert on the tenantId key).
    await calendars.put(
      { workingDays: [1, 2, 3, 4], companyRestDays: [] },
      actor,
    );
    await expect(calendars.get()).resolves.toMatchObject({
      isDefault: false,
      workingDays: [1, 2, 3, 4],
      companyRestDays: [],
    });
    await expect(prisma.tenantWorkCalendar.count()).resolves.toBe(1);
  });

  it('sucursal B cannot read or overwrite the calendar of sucursal A', async () => {
    const actorA = randomUUID();
    const actorB = randomUUID();
    await calendars.put(
      { workingDays: MONDAY_TO_SATURDAY, companyRestDays: [REST_DAY] },
      actorA,
    );

    asTenant(TENANT_B);
    await expect(calendars.get()).resolves.toMatchObject({
      isDefault: true,
      workingDays: [1, 2, 3, 4, 5],
      companyRestDays: [],
    });

    // The scoped client injects B's tenantId even when A's key is named.
    const client = tenantPrisma.getClient();
    await expect(
      client.tenantWorkCalendar.findUnique({ where: { tenantId: TENANT_A } }),
    ).resolves.toBeNull();
    await expect(client.tenantWorkCalendar.findMany()).resolves.toEqual([]);
    const crossUpdate = await client.tenantWorkCalendar
      .update({
        where: { tenantId: TENANT_A },
        data: { workingDays: [7] },
      })
      .catch((e: unknown) => e);
    expect(crossUpdate).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect((crossUpdate as Prisma.PrismaClientKnownRequestError).code).toBe(
      'P2025',
    );

    // B's PUT creates B's own row and leaves A's untouched.
    await calendars.put(
      { workingDays: [1, 2, 3], companyRestDays: [] },
      actorB,
    );
    await expect(calendars.get()).resolves.toMatchObject({
      isDefault: false,
      workingDays: [1, 2, 3],
    });

    const rowA = await prisma.tenantWorkCalendar.findUnique({
      where: { tenantId: TENANT_A },
    });
    expect(rowA).toMatchObject({
      workingDays: MONDAY_TO_SATURDAY,
      companyRestDays: [REST_DAY],
      updatedById: actorA,
    });
    const rowB = await prisma.tenantWorkCalendar.findUnique({
      where: { tenantId: TENANT_B },
    });
    expect(rowB).toMatchObject({ workingDays: [1, 2, 3], updatedById: actorB });

    asTenant(TENANT_A);
    await expect(calendars.get()).resolves.toMatchObject({
      workingDays: MONDAY_TO_SATURDAY,
      companyRestDays: [REST_DAY],
    });
  });

  it('counts vacation businessDays with a saved Monday–Saturday calendar plus a company rest day', async () => {
    const employeeId = randomUUID();
    await prisma.employee.create({
      data: {
        id: employeeId,
        tenantId: TENANT_A,
        employeeNumber: 'WC-001',
        firstName: 'Lucía',
        lastName: 'Ramírez',
        hireDate: new Date('2020-01-01T00:00:00Z'),
        annualVacationDays: 14,
      },
    });
    const timeOff = new EmployeeTimeOffService(
      new PrismaEmployeeRepository(tenantPrisma),
      tenantPrisma,
      undefined,
      undefined,
      undefined,
      undefined,
      calendars,
    );

    // 2027-03-01 (Mon) … 2027-03-15 (Mon): 15 days − 2 Sundays (7, 14)
    // − 15 Mar (LFT art. 74, third Monday of March) − 10 Mar (company rest
    // day) = 11. The Monday–Friday default would give 10.
    const range = { startDate: '2027-03-01', endDate: '2027-03-15' };
    const listDays = async () => {
      const list = await timeOff.listForEmployee(employeeId, {});
      expect(list.data).toHaveLength(1);
      return (list.data[0] as { businessDays: number }).businessDays;
    };

    await timeOff.request(employeeId, { type: 'VACATION', ...range } as never);
    await expect(listDays()).resolves.toBe(10);

    await calendars.put(
      { workingDays: MONDAY_TO_SATURDAY, companyRestDays: [REST_DAY] },
      randomUUID(),
    );
    await expect(listDays()).resolves.toBe(11);
    await expect(
      timeOff.getVacationBalance(employeeId, 2027),
    ).resolves.toMatchObject({ entitlement: 14, pending: 11, available: 3 });

    // Another sucursal's calendar does not change A's count.
    asTenant(TENANT_B);
    await calendars.put(
      { workingDays: [1], companyRestDays: [] },
      randomUUID(),
    );
    asTenant(TENANT_A);
    await expect(listDays()).resolves.toBe(11);
  });
});
