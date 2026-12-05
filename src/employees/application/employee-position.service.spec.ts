import { EmployeePositionService } from './employee-position.service';
import { EmployeeNotFoundError } from '../domain/errors/employee-not-found.error';

function makeService() {
  const employeeRepo = {
    create: jest.fn(),
    findById: jest.fn(),
    findAll: jest.fn(),
    update: jest.fn(),
  };

  const positionHistoryCreate = jest.fn();
  const positionHistoryFindMany = jest.fn();
  const positionHistoryFindFirst = jest.fn();
  const employeeUpdate = jest.fn();

  const prismaClient = {
    employeePositionHistory: {
      create: positionHistoryCreate,
      findMany: positionHistoryFindMany,
      findFirst: positionHistoryFindFirst,
    },
    employee: {
      update: employeeUpdate,
    },
  };

  const tenantPrisma = {
    getClient: jest.fn().mockReturnValue(prismaClient),
    getTenantId: jest.fn().mockReturnValue('tenant-1'),
    runInTransaction: jest.fn(async (work: () => Promise<unknown>) => work()),
  } as any;

  const service = new EmployeePositionService(employeeRepo, tenantPrisma);

  return {
    service,
    employeeRepo,
    tenantPrisma,
    prismaClient,
    positionHistoryCreate,
    positionHistoryFindMany,
    positionHistoryFindFirst,
    employeeUpdate,
  };
}

describe('EmployeePositionService', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  describe('addPositionChange()', () => {
    it('should throw EmployeeNotFoundError when employee not found', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(null);

      await expect(
        service.addPositionChange(
          'missing',
          {
            position: 'Senior Dev',
            effectiveFrom: '2026-06-01',
            reason: 'Promotion',
          },
          'user-1',
        ),
      ).rejects.toThrow(EmployeeNotFoundError);
    });

    it('applies an already-effective change to Employee.currentPosition/currentDepartment inside one transaction', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-05T18:00:00Z'));
      const {
        service,
        employeeRepo,
        tenantPrisma,
        positionHistoryCreate,
        positionHistoryFindFirst,
        employeeUpdate,
      } = makeService();
      employeeRepo.findById.mockResolvedValue({ id: 'emp-1' });
      const historyRow = {
        id: 'hist-1',
        position: 'Senior Dev',
        department: 'Engineering',
        effectiveFrom: new Date('2026-12-05T00:00:00Z'),
      };
      positionHistoryCreate.mockResolvedValue(historyRow);
      positionHistoryFindFirst.mockResolvedValue(historyRow);

      const result = await service.addPositionChange(
        'emp-1',
        {
          position: 'Senior Dev',
          department: 'Engineering',
          effectiveFrom: '2026-12-05',
          reason: 'Promotion',
        },
        'user-1',
      );

      expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(1);
      expect(positionHistoryCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          employeeId: 'emp-1',
          position: 'Senior Dev',
          department: 'Engineering',
          effectiveFrom: new Date('2026-12-05T00:00:00Z'),
          recordedByUserId: 'user-1',
          tenantId: 'tenant-1',
        }),
      });
      expect(employeeUpdate).toHaveBeenCalledWith({
        where: { id: 'emp-1' },
        data: {
          currentPosition: 'Senior Dev',
          currentDepartment: 'Engineering',
        },
      });
      expect(result).toEqual({ ...historyRow, scheduled: false });
    });

    // AUTH-RRHH-08 — 19:00 in Mexico City on 5 Dec is already 6 Dec in UTC;
    // a change effective 6 Dec must still wait for the local 6 Dec.
    it('does NOT apply a future-dated change today (business-local date) and flags it scheduled', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-06T01:00:00Z'));
      const {
        service,
        employeeRepo,
        positionHistoryCreate,
        positionHistoryFindFirst,
        employeeUpdate,
      } = makeService();
      employeeRepo.findById.mockResolvedValue({ id: 'emp-1' });
      const historyRow = {
        id: 'hist-2',
        position: 'Cajero',
        department: 'Tienda Centro',
        effectiveFrom: new Date('2026-12-06T00:00:00Z'),
      };
      positionHistoryCreate.mockResolvedValue(historyRow);
      positionHistoryFindFirst.mockResolvedValue(null); // nothing effective yet

      const result = await service.addPositionChange('emp-1', {
        position: 'Cajero',
        department: 'Tienda Centro',
        effectiveFrom: '2026-12-06',
        reason: 'Cambio de puesto',
      });

      expect(positionHistoryFindFirst).toHaveBeenCalledWith({
        where: {
          employeeId: 'emp-1',
          effectiveFrom: { lte: new Date('2026-12-05T00:00:00Z') },
        },
        orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
      });
      expect(employeeUpdate).not.toHaveBeenCalled();
      expect(result.scheduled).toBe(true);
    });

    it('keeps the latest effective position when a retroactive older change is recorded', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-05T18:00:00Z'));
      const {
        service,
        employeeRepo,
        positionHistoryCreate,
        positionHistoryFindFirst,
        employeeUpdate,
      } = makeService();
      employeeRepo.findById.mockResolvedValue({ id: 'emp-1' });
      positionHistoryCreate.mockResolvedValue({
        id: 'old',
        position: 'Auxiliar',
        department: null,
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      });
      positionHistoryFindFirst.mockResolvedValue({
        id: 'newer',
        position: 'Gerente',
        department: null,
        effectiveFrom: new Date('2026-11-01T00:00:00Z'),
      });

      await service.addPositionChange('emp-1', {
        position: 'Auxiliar',
        effectiveFrom: '2026-01-01',
        reason: 'Captura retroactiva',
      });

      expect(employeeUpdate).toHaveBeenCalledWith({
        where: { id: 'emp-1' },
        data: { currentPosition: 'Gerente', currentDepartment: null },
      });
    });
  });

  describe('listPositionHistory()', () => {
    it('returns rows ordered by effectiveFrom desc with a scheduled flag', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-05T18:00:00Z'));
      const { service, employeeRepo, positionHistoryFindMany } = makeService();
      employeeRepo.findById.mockResolvedValue({ id: 'emp-1' });

      const rows = [
        {
          id: 'h3',
          effectiveFrom: new Date('2026-12-06T00:00:00Z'),
          position: 'Cajero',
        },
        {
          id: 'h2',
          effectiveFrom: new Date('2026-06-01T00:00:00Z'),
          position: 'Senior Dev',
        },
      ];
      positionHistoryFindMany.mockResolvedValue(rows);

      const result = await service.listPositionHistory('emp-1');

      expect(positionHistoryFindMany).toHaveBeenCalledWith({
        where: { employeeId: 'emp-1' },
        orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
      });
      expect(result).toEqual([
        { ...rows[0], scheduled: true },
        { ...rows[1], scheduled: false },
      ]);
    });

    it('should throw EmployeeNotFoundError when employee does not exist', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(null);

      await expect(service.listPositionHistory('missing')).rejects.toThrow(
        EmployeeNotFoundError,
      );
    });
  });
});
