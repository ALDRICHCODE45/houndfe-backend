/**
 * PrismaEmployeeRepository against real PostgreSQL.
 *
 *  - AUTH-RRHH-07: `search` splits on whitespace and every word must match
 *    first name, last name or employee number («Luis Andrade»).
 *  - AUTH-RRHH-08: reads resolve the current position from the latest
 *    position-history row effective on the business-local today; a future
 *    change is not visible until its date.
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
import { PrismaEmployeeRepository } from './prisma-employee.repository';

const SKIP_INTEGRATION =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const describeIfDb = SKIP_INTEGRATION ? describe.skip : describe;

describeIfDb('PrismaEmployeeRepository (Integration - Real DB)', () => {
  let prisma: PrismaClient;
  let repo: PrismaEmployeeRepository;

  beforeAll(async () => {
    prisma = new PrismaClient();
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetAndSeedBaseline();
    const store = new Map<string, unknown>([
      ['tenantId', BASELINE_TENANT_ID],
      ['isSuperAdmin', false],
    ]);
    const cls = {
      get: (key: string) => store.get(key),
      set: (key: string, value: unknown) => {
        store.set(key, value);
      },
    } as unknown as ClsService<TenantClsStore>;
    repo = new PrismaEmployeeRepository(
      new TenantPrismaService(
        prisma as unknown as ConstructorParameters<
          typeof TenantPrismaService
        >[0],
        cls,
      ),
    );
  });

  afterEach(() => jest.useRealTimers());

  afterAll(async () => {
    await resetAndSeedBaseline();
    await prisma.$disconnect();
    await disconnectIntegrationPrisma();
  });

  async function seedEmployee(
    firstName: string,
    lastName: string,
    employeeNumber: string,
    currentPosition: string | null = null,
  ): Promise<string> {
    const id = randomUUID();
    await prisma.employee.create({
      data: {
        id,
        tenantId: BASELINE_TENANT_ID,
        employeeNumber,
        firstName,
        lastName,
        hireDate: new Date('2020-01-01T00:00:00Z'),
        currentPosition,
      },
    });
    return id;
  }

  it('AUTH-RRHH-07: finds by first + last name together', async () => {
    await seedEmployee('Luis', 'Andrade', 'EMP-1');
    await seedEmployee('Luisa', 'Pérez', 'EMP-2');
    await seedEmployee('Audit', 'Colaborador 1', 'AUD-RRHH-1');

    const names = async (search: string) =>
      (await repo.findAll({ search, status: 'all' })).data.map(
        (e: { firstName: string }) => e.firstName,
      );

    expect(await names('Luis Andrade')).toEqual(['Luis']);
    expect(await names('andrade LUIS')).toEqual(['Luis']);
    expect(await names('Audit Colaborador 1')).toEqual(['Audit']);
    expect(await names('Luis Gómez')).toEqual([]);
    expect((await repo.findAll({ search: 'Luis Andrade' })).total).toBe(1);
  });

  it('AUTH-RRHH-08: a future-dated position is not current until its local date', async () => {
    const id = await seedEmployee('Ana', 'López', 'EMP-9', 'Vendedor');
    await prisma.employeePositionHistory.create({
      data: {
        employeeId: id,
        tenantId: BASELINE_TENANT_ID,
        position: 'Cajero',
        department: 'Tienda Centro',
        effectiveFrom: new Date('2026-12-06T00:00:00Z'),
        reason: 'Cambio de puesto',
      },
    });

    // 19:00 on 5 Dec in Mexico City (already 6 Dec in UTC).
    jest
      .useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
      .setSystemTime(new Date('2026-12-06T01:00:00Z'));
    const before = (await repo.findById(id)) as Record<string, unknown>;
    expect(before).toMatchObject({ currentPosition: 'Vendedor' });
    expect(before).not.toHaveProperty('positionHistory');

    // 6 Dec, 00:30 in Mexico City.
    jest.setSystemTime(new Date('2026-12-06T06:30:00Z'));
    expect(await repo.findById(id)).toMatchObject({
      currentPosition: 'Cajero',
      currentDepartment: 'Tienda Centro',
    });
    const listed = await repo.findAll({ status: 'all' });
    expect(listed.data[0]).toMatchObject({ currentPosition: 'Cajero' });
  });
});
