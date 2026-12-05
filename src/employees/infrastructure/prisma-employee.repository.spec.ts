import { PrismaEmployeeRepository } from './prisma-employee.repository';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';

type PrismaRepoMock = {
  employee: {
    findMany: jest.Mock<Promise<unknown[]>, [Record<string, unknown>]>;
    count: jest.Mock<Promise<number>, [Record<string, unknown>]>;
    findUnique: jest.Mock<Promise<unknown | null>, [{ where: { id: string } }]>;
    create: jest.Mock<Promise<unknown>, [Record<string, unknown>]>;
    update: jest.Mock<Promise<unknown>, [Record<string, unknown>]>;
    delete: jest.Mock<Promise<void>, [{ where: { id: string } }]>;
    deleteMany: jest.Mock<
      Promise<{ count: number }>,
      [Record<string, unknown>]
    >;
  };
  $transaction: jest.Mock;
};

function makePrisma(): PrismaRepoMock {
  return {
    employee: {
      findMany: jest
        .fn<Promise<unknown[]>, [Record<string, unknown>]>()
        .mockResolvedValue([]),
      count: jest
        .fn<Promise<number>, [Record<string, unknown>]>()
        .mockResolvedValue(0),
      findUnique: jest
        .fn<Promise<unknown | null>, [{ where: { id: string } }]>()
        .mockResolvedValue(null),
      create: jest
        .fn<Promise<unknown>, [Record<string, unknown>]>()
        .mockResolvedValue({}),
      update: jest
        .fn<Promise<unknown>, [Record<string, unknown>]>()
        .mockResolvedValue({}),
      delete: jest
        .fn<Promise<void>, [{ where: { id: string } }]>()
        .mockResolvedValue(undefined),
      deleteMany: jest
        .fn<Promise<{ count: number }>, [Record<string, unknown>]>()
        .mockResolvedValue({ count: 0 }),
    },
    $transaction: jest.fn(),
  };
}

function makeTenantPrismaMock() {
  const client = makePrisma();
  const tenantPrisma: Pick<TenantPrismaService, 'getClient'> & {
    client: PrismaRepoMock;
  } = {
    getClient: jest.fn().mockReturnValue(client),
    client,
  };

  return tenantPrisma;
}

describe('PrismaEmployeeRepository', () => {
  describe('deleteMany()', () => {
    it('passes the id list into prisma.employee.deleteMany', async () => {
      const tenantPrisma = makeTenantPrismaMock();
      const prisma = tenantPrisma.client;
      prisma.employee.deleteMany.mockResolvedValue({ count: 3 });
      const repo = new PrismaEmployeeRepository(
        tenantPrisma as TenantPrismaService,
      );

      const deleted = await repo.deleteMany(['a', 'b', 'c']);

      expect(deleted).toBe(3);
      expect(prisma.employee.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['a', 'b', 'c'] } },
      });
    });

    it('short-circuits to 0 for an empty list (no DB roundtrip)', async () => {
      const tenantPrisma = makeTenantPrismaMock();
      const prisma = tenantPrisma.client;
      const repo = new PrismaEmployeeRepository(
        tenantPrisma as TenantPrismaService,
      );

      const deleted = await repo.deleteMany([]);

      expect(deleted).toBe(0);
      expect(prisma.employee.deleteMany).not.toHaveBeenCalled();
    });

    it('returns the count of rows actually removed', async () => {
      const tenantPrisma = makeTenantPrismaMock();
      const prisma = tenantPrisma.client;
      prisma.employee.deleteMany.mockResolvedValue({ count: 0 });
      const repo = new PrismaEmployeeRepository(
        tenantPrisma as TenantPrismaService,
      );

      const deleted = await repo.deleteMany(['non-existent']);

      expect(deleted).toBe(0);
    });

    it('uses tenantPrisma.getClient() so the ambient CLS tx wraps the delete', async () => {
      const tenantPrisma = makeTenantPrismaMock();
      const repo = new PrismaEmployeeRepository(
        tenantPrisma as TenantPrismaService,
      );

      await repo.deleteMany(['x']);

      expect(tenantPrisma.getClient).toHaveBeenCalled();
    });
  });

  // AUTH-RRHH-07 — «Luis Andrade» must find Luis Andrade (each word may match
  // first name, last name or employee number; every word must match).
  describe('findAll() search by full name', () => {
    type Row = { firstName: string; lastName: string; employeeNumber: string };
    const rows: Row[] = [
      { firstName: 'Luis', lastName: 'Andrade', employeeNumber: 'EMP-1' },
      { firstName: 'Luisa', lastName: 'Pérez', employeeNumber: 'EMP-2' },
      {
        firstName: 'Audit',
        lastName: 'Colaborador 1',
        employeeNumber: 'AUD-RRHH-1',
      },
    ];

    // Minimal evaluator for the Prisma where subset used by the search.
    const matches = (row: Row, where: any): boolean => {
      if (!where) return true;
      return Object.entries(where).every(([key, cond]: [string, any]) => {
        if (key === 'AND') return cond.every((w: any) => matches(row, w));
        if (key === 'OR') return cond.some((w: any) => matches(row, w));
        if (key in row && cond && typeof cond.contains === 'string') {
          return (row as any)[key]
            .toLowerCase()
            .includes(cond.contains.toLowerCase());
        }
        return true; // filters unrelated to search
      });
    };

    const search = async (term: string) => {
      const tenantPrisma = makeTenantPrismaMock();
      const repo = new PrismaEmployeeRepository(
        tenantPrisma as TenantPrismaService,
      );
      await repo.findAll({ search: term });
      const where = tenantPrisma.client.employee.findMany.mock.calls[0][0]
        .where as any;
      expect(tenantPrisma.client.employee.count.mock.calls[0][0].where).toEqual(
        where,
      );
      return rows.filter((r) => matches(r, where)).map((r) => r.firstName);
    };

    it('finds by first name + last name', async () => {
      expect(await search('Luis Andrade')).toEqual(['Luis']);
      expect(await search('  andrade   luis ')).toEqual(['Luis']);
    });

    it('finds a multi-word last name and keeps single-word search', async () => {
      expect(await search('Audit Colaborador 1')).toEqual(['Audit']);
      expect(await search('Luis')).toEqual(['Luis', 'Luisa']);
      expect(await search('AUD-RRHH-1')).toEqual(['Audit']);
    });

    it('returns nothing when one word does not match', async () => {
      expect(await search('Luis Gómez')).toEqual([]);
    });

    it('ignores a blank search', async () => {
      expect(await search('   ')).toEqual(['Luis', 'Luisa', 'Audit']);
    });
  });

  // AUTH-RRHH-08 — reads resolve the current position from the latest
  // EFFECTIVE history row (business-local today), so a future-dated change
  // shows up on its date without a job, and never before.
  describe('effective position overlay', () => {
    afterEach(() => jest.useRealTimers());

    const effectiveInclude = {
      positionHistory: {
        where: { effectiveFrom: { lte: new Date('2026-12-05T00:00:00Z') } },
        orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
        take: 1,
        select: { position: true, department: true },
      },
    };

    it('findById overlays the latest effective history row and hides the join', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-06T01:00:00Z'));
      const tenantPrisma = makeTenantPrismaMock();
      tenantPrisma.client.employee.findUnique.mockResolvedValue({
        id: 'e1',
        currentPosition: 'Cajero', // stale column written by the old code
        currentDepartment: 'Tienda Centro',
        positionHistory: [{ position: 'Vendedor', department: null }],
      });
      const repo = new PrismaEmployeeRepository(
        tenantPrisma as TenantPrismaService,
      );

      const emp = await repo.findById('e1');

      expect(tenantPrisma.client.employee.findUnique).toHaveBeenCalledWith({
        where: { id: 'e1' },
        include: effectiveInclude,
      });
      expect(emp).toEqual({
        id: 'e1',
        currentPosition: 'Vendedor',
        currentDepartment: null,
      });
    });

    it('keeps the column when no history row is effective yet', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-06T01:00:00Z'));
      const tenantPrisma = makeTenantPrismaMock();
      tenantPrisma.client.employee.findMany.mockResolvedValue([
        {
          id: 'e2',
          currentPosition: 'Vendedor',
          currentDepartment: 'Ventas',
          positionHistory: [],
        },
      ]);
      const repo = new PrismaEmployeeRepository(
        tenantPrisma as TenantPrismaService,
      );

      const result = await repo.findAll({});

      expect(
        tenantPrisma.client.employee.findMany.mock.calls[0][0].include,
      ).toEqual(effectiveInclude);
      expect(result.data).toEqual([
        { id: 'e2', currentPosition: 'Vendedor', currentDepartment: 'Ventas' },
      ]);
    });

    it('findSubordinates overlays too', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-05T18:00:00Z'));
      const tenantPrisma = makeTenantPrismaMock();
      tenantPrisma.client.employee.findMany.mockResolvedValue([
        {
          id: 'e3',
          currentPosition: null,
          currentDepartment: null,
          positionHistory: [{ position: 'Cajero', department: 'Centro' }],
        },
      ]);
      const repo = new PrismaEmployeeRepository(
        tenantPrisma as TenantPrismaService,
      );

      const subs = await repo.findSubordinates('m1');

      expect(subs).toEqual([
        { id: 'e3', currentPosition: 'Cajero', currentDepartment: 'Centro' },
      ]);
    });
  });
});
