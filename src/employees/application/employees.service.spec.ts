import { EmployeesService } from './employees.service';
import { EMPLOYEE_REPOSITORY } from '../domain/employee.repository';
import { EmployeeNotFoundError } from '../domain/errors/employee-not-found.error';
import { EmployeeNumberConflictError } from '../domain/errors/employee-number-conflict.error';
import { ManagerSelfReferenceError } from '../domain/errors/manager-self-reference.error';
import { ManagerCycleError } from '../domain/errors/manager-cycle.error';
import {
  BatchDeleteValidationError,
  BusinessRuleViolationError,
} from '../../shared/domain/domain-error';

function makeService(opts?: {
  withRuntimeAbility?: { can: jest.Mock };
  clsStore?: {
    userId?: string;
    tenantId?: string | null;
    isSuperAdmin?: boolean;
  };
}) {
  const employeeRepo = {
    create: jest.fn(),
    findById: jest.fn(),
    findAll: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    deleteMany: jest.fn(),
    updateStatusMany: jest.fn(),
    findSubordinates: jest.fn(),
    findManagerIdOf: jest.fn(),
  };

  const tenantPrisma = {
    getClient: jest.fn().mockReturnValue({}),
    getTenantId: jest.fn().mockReturnValue('tenant-1'),
  } as any;

  const cls = opts?.clsStore
    ? ({
        get: jest.fn().mockReturnValue(opts.clsStore),
      } as any)
    : undefined;

  const caslAbilityFactory = opts?.withRuntimeAbility
    ? ({
        createForUser: jest.fn().mockResolvedValue(opts.withRuntimeAbility),
      } as any)
    : undefined;

  const service = new EmployeesService(
    employeeRepo,
    tenantPrisma,
    cls,
    caslAbilityFactory,
  );

  return { service, employeeRepo, tenantPrisma, cls, caslAbilityFactory };
}

const now = new Date('2026-01-15T00:00:00Z');

function makeEmployeeRecord(overrides: Partial<any> = {}) {
  return {
    id: 'emp-1',
    employeeNumber: 'EMP-001',
    firstName: 'Ana',
    lastName: 'Garcia',
    email: null,
    phone: null,
    dateOfBirth: null,
    nationalId: null,
    nationalIdType: null,
    photoFileId: null,
    cvFileId: null,
    street: null,
    exteriorNumber: null,
    interiorNumber: null,
    zipCode: null,
    neighborhood: null,
    municipality: null,
    city: null,
    state: null,
    hireDate: now,
    terminationDate: null,
    terminationReason: null,
    status: 'ACTIVE',
    currentPosition: null,
    currentDepartment: null,
    currentSalaryCents: null,
    currentSalaryCurrency: 'MXN',
    currentResponsibilities: null,
    currentSchedule: null,
    contractType: 'PERMANENT',
    workModality: 'ONSITE',
    annualVacationDays: 0,
    managerId: null,
    tenantId: 'tenant-1',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('EmployeesService', () => {
  describe('create()', () => {
    it('should create an employee with status ACTIVE and return response', async () => {
      const { service, employeeRepo, tenantPrisma } = makeService();
      const created = makeEmployeeRecord();
      employeeRepo.create.mockResolvedValue(created);

      const result = await service.create({
        employeeNumber: 'EMP-001',
        firstName: 'Ana',
        lastName: 'Garcia',
        hireDate: '2026-01-15',
      });

      expect(result.employeeNumber).toBe('EMP-001');
      expect(result.firstName).toBe('Ana');
      expect(result.lastName).toBe('Garcia');
      expect(result.status).toBe('ACTIVE');
      expect(employeeRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          employeeNumber: 'EMP-001',
          firstName: 'Ana',
          lastName: 'Garcia',
          tenantId: 'tenant-1',
        }),
      );
    });

    it('should throw EmployeeNumberConflictError on duplicate within tenant', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.create.mockRejectedValue(
        new EmployeeNumberConflictError('EMP-001'),
      );

      await expect(
        service.create({
          employeeNumber: 'EMP-001',
          firstName: 'Carlos',
          lastName: 'Lopez',
          hireDate: '2026-01-15',
        }),
      ).rejects.toThrow(EmployeeNumberConflictError);
    });
  });

  describe('findOne()', () => {
    it('should return employee when found and strip salary by default', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(
        makeEmployeeRecord({ currentSalaryCents: 5000000 }),
      );

      const result = await service.findOne('emp-1');

      expect(result.id).toBe('emp-1');
      expect(result.currentSalaryCents).toBeUndefined();
      expect(result.currentSalaryCurrency).toBeUndefined();
    });

    it('should throw EmployeeNotFoundError when not found', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(null);

      await expect(service.findOne('missing')).rejects.toThrow(
        EmployeeNotFoundError,
      );
    });

    it('should keep salary fields when ability allows read:EmployeeSalary', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(
        makeEmployeeRecord({
          currentSalaryCents: 5000000,
          currentSalaryCurrency: 'MXN',
        }),
      );
      const ability = { can: jest.fn().mockReturnValue(true) } as any;

      const result = await service.findOne('emp-1', ability);

      expect(result.currentSalaryCents).toBe(5000000);
      expect(result.currentSalaryCurrency).toBe('MXN');
      expect(ability.can).toHaveBeenCalledWith('read', 'EmployeeSalary');
    });
  });

  describe('update()', () => {
    it('should reject when managerId equals the employee id (self-reference)', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(makeEmployeeRecord());

      await expect(
        service.update('emp-1', { managerId: 'emp-1' }),
      ).rejects.toThrow(ManagerSelfReferenceError);
      expect(employeeRepo.update).not.toHaveBeenCalled();
    });

    it('should patch only provided fields', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(makeEmployeeRecord());
      employeeRepo.update.mockResolvedValue(
        makeEmployeeRecord({ firstName: 'Ana Maria' }),
      );

      const result = await service.update('emp-1', { firstName: 'Ana Maria' });

      expect(employeeRepo.update).toHaveBeenCalledWith(
        'emp-1',
        expect.objectContaining({ firstName: 'Ana Maria' }),
      );
      expect(result.firstName).toBe('Ana Maria');
    });

    it('should throw EmployeeNotFoundError when target does not exist', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(null);

      await expect(
        service.update('missing', { firstName: 'X' }),
      ).rejects.toThrow(EmployeeNotFoundError);
    });

    it('AUTH-RRHH-01: persists a corrected hire date as its calendar day', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(makeEmployeeRecord());
      employeeRepo.update.mockResolvedValue(
        makeEmployeeRecord({ hireDate: new Date('2020-03-15T00:00:00Z') }),
      );

      const result = await service.update('emp-1', { hireDate: '2020-03-15' });

      expect(employeeRepo.update).toHaveBeenCalledWith('emp-1', {
        hireDate: new Date('2020-03-15T00:00:00.000Z'),
      });
      expect(result.hireDate).toBe('2020-03-15');
    });

    // AUTH-RRHH-08 — position history is the source of truth for the current
    // position, so a manual edit of position/department is recorded as a
    // change effective today (business-local), BEFORE the employee update.
    describe('position edits are recorded in the history', () => {
      afterEach(() => jest.useRealTimers());

      const setup = () => {
        const ctx = makeService({ clsStore: { userId: 'user-9' } });
        const historyCreate = jest.fn().mockResolvedValue({});
        const calls: string[] = [];
        historyCreate.mockImplementation(async () => {
          calls.push('history');
          return {};
        });
        ctx.employeeRepo.update.mockImplementation(async () => {
          calls.push('update');
          return makeEmployeeRecord({ currentPosition: 'Gerente' });
        });
        ctx.tenantPrisma.getClient.mockReturnValue({
          employeePositionHistory: { create: historyCreate },
        });
        ctx.tenantPrisma.runInTransaction = jest.fn(
          async (work: () => Promise<unknown>) => work(),
        );
        return { ...ctx, historyCreate, calls };
      };

      it('writes a history row effective today when the position changes', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-12-06T01:00:00Z'));
        const { service, employeeRepo, historyCreate, calls } = setup();
        employeeRepo.findById.mockResolvedValue(
          makeEmployeeRecord({
            currentPosition: 'Vendedor',
            currentDepartment: 'Ventas',
          }),
        );

        await service.update('emp-1', { currentPosition: ' Gerente ' });

        expect(historyCreate).toHaveBeenCalledWith({
          data: {
            employeeId: 'emp-1',
            position: 'Gerente',
            department: 'Ventas',
            effectiveFrom: new Date('2026-12-05T00:00:00Z'),
            reason: 'Edición de perfil',
            recordedByUserId: 'user-9',
            tenantId: 'tenant-1',
          },
        });
        expect(calls).toEqual(['history', 'update']);
      });

      it('does not write history when position/department are unchanged or absent', async () => {
        const { service, employeeRepo, historyCreate } = setup();
        employeeRepo.findById.mockResolvedValue(
          makeEmployeeRecord({
            currentPosition: 'Vendedor',
            currentDepartment: 'Ventas',
          }),
        );

        await service.update('emp-1', {
          currentPosition: 'Vendedor',
          currentDepartment: 'Ventas',
        });
        await service.update('emp-1', { firstName: 'Ana' });

        expect(historyCreate).not.toHaveBeenCalled();
      });
    });
  });

  describe('terminate()', () => {
    it('should set status TERMINATED with date and reason', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(makeEmployeeRecord());
      employeeRepo.update.mockResolvedValue(
        makeEmployeeRecord({
          status: 'TERMINATED',
          terminationDate: new Date('2026-06-30'),
          terminationReason: 'Resignation',
        }),
      );

      const result = await service.terminate('emp-1', {
        terminationDate: '2026-06-30',
        terminationReason: 'Resignation',
      });

      expect(employeeRepo.update).toHaveBeenCalledWith(
        'emp-1',
        expect.objectContaining({
          status: 'TERMINATED',
          terminationReason: 'Resignation',
        }),
      );
      expect(result.status).toBe('TERMINATED');
    });

    it('should reject when already terminated', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(
        makeEmployeeRecord({ status: 'TERMINATED' }),
      );

      await expect(
        service.terminate('emp-1', {
          terminationDate: '2026-06-30',
          terminationReason: 'X',
        }),
      ).rejects.toThrow(BusinessRuleViolationError);
    });
  });

  describe('reactivate()', () => {
    it('should clear terminationDate and set status ACTIVE', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(
        makeEmployeeRecord({
          status: 'TERMINATED',
          terminationDate: new Date('2026-06-30'),
          terminationReason: 'Resignation',
        }),
      );
      employeeRepo.update.mockResolvedValue(makeEmployeeRecord());

      const result = await service.reactivate('emp-1');

      expect(employeeRepo.update).toHaveBeenCalledWith('emp-1', {
        status: 'ACTIVE',
        terminationDate: null,
        terminationReason: null,
      });
      expect(result.status).toBe('ACTIVE');
    });

    it('should reject when employee is not terminated', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(makeEmployeeRecord());

      await expect(service.reactivate('emp-1')).rejects.toThrow(
        BusinessRuleViolationError,
      );
    });
  });

  // ============================================================
  // batchTerminate / batchReactivate
  // ------------------------------------------------------------
  // Inline batch-status flow — no shared orchestrator (mirrors
  // the batch-delete DTO inline pattern). Service validates
  // tenant ownership through `tenantPrisma.getClient()` then
  // delegates the actual flip to `repo.updateStatusMany`.
  // ============================================================

  describe('batchTerminate()', () => {
    it('should validate tenant ownership then flip every supplied id to TERMINATED via repo.updateStatusMany', async () => {
      const tenantClient = {
        employee: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              { id: '00000000-0000-4000-8000-000000000001' },
              { id: '00000000-0000-4000-8000-000000000002' },
            ]),
        },
      };
      const { service, employeeRepo, tenantPrisma } = makeService();
      (tenantPrisma.getClient as jest.Mock).mockReturnValue(tenantClient);
      employeeRepo.updateStatusMany.mockResolvedValue(2);

      const result = await service.batchTerminate([
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
      ]);

      expect(result).toEqual({ updated: 2 });
      expect(employeeRepo.updateStatusMany).toHaveBeenCalledWith(
        [
          '00000000-0000-4000-8000-000000000001',
          '00000000-0000-4000-8000-000000000002',
        ],
        'TERMINATED',
        undefined,
      );
      expect(tenantClient.employee.findMany).toHaveBeenCalledWith({
        where: {
          id: {
            in: [
              '00000000-0000-4000-8000-000000000001',
              '00000000-0000-4000-8000-000000000002',
            ],
          },
        },
        select: { id: true },
      });
    });

    it('should throw BatchDeleteValidationError (BATCH_DELETE_NOT_FOUND) when any id is missing from the tenant (all-or-nothing)', async () => {
      const tenantClient = {
        employee: {
          // Only one of the two ids exists in the tenant.
          findMany: jest
            .fn()
            .mockResolvedValue([
              { id: '00000000-0000-4000-8000-000000000001' },
            ]),
        },
      };
      const { service, employeeRepo, tenantPrisma } = makeService();
      (tenantPrisma.getClient as jest.Mock).mockReturnValue(tenantClient);

      await expect(
        service.batchTerminate([
          '00000000-0000-4000-8000-000000000001',
          '00000000-0000-4000-8000-000000000099',
        ]),
      ).rejects.toMatchObject({
        code: 'BATCH_DELETE_NOT_FOUND',
        offendingIds: ['00000000-0000-4000-8000-000000000099'],
      });

      expect(employeeRepo.updateStatusMany).not.toHaveBeenCalled();
    });

    it('should return 0 without touching the repo for an empty id list (no DB roundtrip)', async () => {
      const { service, employeeRepo, tenantPrisma } = makeService();
      (tenantPrisma.getClient as jest.Mock).mockReturnValue({
        employee: { findMany: jest.fn() },
      });

      const result = await service.batchTerminate([]);

      expect(result).toEqual({ updated: 0 });
      expect(employeeRepo.updateStatusMany).not.toHaveBeenCalled();
    });
  });

  describe('batchReactivate()', () => {
    it('should validate tenant ownership then flip every supplied id to ACTIVE via repo.updateStatusMany', async () => {
      const tenantClient = {
        employee: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              { id: '00000000-0000-4000-8000-000000000001' },
              { id: '00000000-0000-4000-8000-000000000002' },
            ]),
        },
      };
      const { service, employeeRepo, tenantPrisma } = makeService();
      (tenantPrisma.getClient as jest.Mock).mockReturnValue(tenantClient);
      employeeRepo.updateStatusMany.mockResolvedValue(2);

      const result = await service.batchReactivate([
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
      ]);

      expect(result).toEqual({ updated: 2 });
      expect(employeeRepo.updateStatusMany).toHaveBeenCalledWith(
        [
          '00000000-0000-4000-8000-000000000001',
          '00000000-0000-4000-8000-000000000002',
        ],
        'ACTIVE',
      );
    });

    it('should throw BatchDeleteValidationError when any id is missing from the tenant', async () => {
      const tenantClient = {
        employee: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              { id: '00000000-0000-4000-8000-000000000001' },
            ]),
        },
      };
      const { service, employeeRepo, tenantPrisma } = makeService();
      (tenantPrisma.getClient as jest.Mock).mockReturnValue(tenantClient);

      await expect(
        service.batchReactivate([
          '00000000-0000-4000-8000-000000000001',
          '00000000-0000-4000-8000-000000000099',
        ]),
      ).rejects.toMatchObject({
        code: 'BATCH_DELETE_NOT_FOUND',
        offendingIds: ['00000000-0000-4000-8000-000000000099'],
      });

      expect(employeeRepo.updateStatusMany).not.toHaveBeenCalled();
    });

    it('should return 0 without touching the repo for an empty id list', async () => {
      const { service, employeeRepo } = makeService();

      const result = await service.batchReactivate([]);

      expect(result).toEqual({ updated: 0 });
      expect(employeeRepo.updateStatusMany).not.toHaveBeenCalled();
    });
  });

  describe('findAll()', () => {
    it('should default to active status and apply pagination defaults', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findAll.mockResolvedValue({
        data: [makeEmployeeRecord()],
        total: 1,
        page: 1,
        limit: 20,
      });

      const result = await service.findAll({});

      expect(employeeRepo.findAll).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'active',
          page: 1,
          limit: 20,
        }),
      );
      expect(result.total).toBe(1);
      expect(result.data[0].currentSalaryCents).toBeUndefined();
    });
  });

  describe('manager cycle prevention', () => {
    it('should reject direct self-reference (managerId === id)', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(makeEmployeeRecord());

      await expect(
        service.update('emp-1', { managerId: 'emp-1' }),
      ).rejects.toThrow(ManagerSelfReferenceError);
      expect(employeeRepo.update).not.toHaveBeenCalled();
    });

    it('should reject 2-hop cycle: A.manager=B, set B.manager=A', async () => {
      const { service, employeeRepo } = makeService();
      // B exists and A is B's proposed manager target
      employeeRepo.findById.mockResolvedValue(
        makeEmployeeRecord({ id: 'B', managerId: null }),
      );
      // Walk from A upward: A's manager is B
      employeeRepo.findManagerIdOf
        .mockResolvedValueOnce('B') // A's manager is B
        .mockResolvedValueOnce(null); // B's manager is null (won't reach this)

      // Trying to set B's manager to A. employeeId=B, proposedManagerId=A
      // Walk: start at A -> findManagerIdOf(A) returns B -> B === employeeId(B) -> CYCLE
      await expect(service.update('B', { managerId: 'A' })).rejects.toThrow(
        ManagerCycleError,
      );
      expect(employeeRepo.update).not.toHaveBeenCalled();
    });

    it('should reject 3-hop cycle: A->B->C, set C.manager=A', async () => {
      const { service, employeeRepo } = makeService();
      // C exists
      employeeRepo.findById.mockResolvedValue(
        makeEmployeeRecord({ id: 'C', managerId: 'B' }),
      );
      // Walk from A upward: A's manager is B, B's manager is C
      employeeRepo.findManagerIdOf
        .mockResolvedValueOnce('B') // A's manager is B
        .mockResolvedValueOnce('C'); // B's manager is C -> C === employeeId -> CYCLE

      await expect(service.update('C', { managerId: 'A' })).rejects.toThrow(
        ManagerCycleError,
      );
      expect(employeeRepo.update).not.toHaveBeenCalled();
    });

    it('should allow valid manager assignment when no cycle exists', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(makeEmployeeRecord({ id: 'A' }));
      employeeRepo.findManagerIdOf.mockResolvedValue(null); // B has no manager
      employeeRepo.update.mockResolvedValue(
        makeEmployeeRecord({ id: 'A', managerId: 'B' }),
      );

      const result = await service.update('A', { managerId: 'B' });

      expect(result.managerId).toBe('B');
      expect(employeeRepo.update).toHaveBeenCalled();
    });

    it('should tolerate defensive iteration cap without infinite loop', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(
        makeEmployeeRecord({ id: 'emp-1' }),
      );
      // Simulate a very long chain that never hits employeeId
      let counter = 0;
      employeeRepo.findManagerIdOf.mockImplementation(async () => {
        counter++;
        return `manager-${counter}`;
      });
      employeeRepo.update.mockResolvedValue(
        makeEmployeeRecord({ id: 'emp-1', managerId: 'deep-manager' }),
      );

      // Should NOT throw — cap is hit but it allows the write
      const result = await service.update('emp-1', {
        managerId: 'deep-manager',
      });

      expect(result).toBeDefined();
      // findManagerIdOf should have been called exactly 50 times (cap)
      expect(employeeRepo.findManagerIdOf).toHaveBeenCalledTimes(50);
    });

    it('should reject create when managerId points to non-existent employee', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(null); // manager does not exist

      await expect(
        service.create({
          employeeNumber: 'EMP-002',
          firstName: 'Carlos',
          lastName: 'Lopez',
          hireDate: '2026-01-15',
          managerId: 'nonexistent',
        }),
      ).rejects.toThrow(EmployeeNotFoundError);
      expect(employeeRepo.create).not.toHaveBeenCalled();
    });
  });

  describe('findSubordinates()', () => {
    it('should return direct subordinates stripped of salary fields', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(
        makeEmployeeRecord({ id: 'manager-1' }),
      );
      employeeRepo.findSubordinates.mockResolvedValue([
        makeEmployeeRecord({
          id: 'sub-1',
          managerId: 'manager-1',
          currentSalaryCents: 3000000,
        }),
        makeEmployeeRecord({
          id: 'sub-2',
          managerId: 'manager-1',
          currentSalaryCents: 4000000,
        }),
      ]);

      const result = await service.findSubordinates('manager-1');

      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('sub-1');
      expect(result[1].id).toBe('sub-2');
      // Salary stripped by default (no ability passed)
      expect(result[0].currentSalaryCents).toBeUndefined();
      expect(result[1].currentSalaryCents).toBeUndefined();
    });

    it('should throw EmployeeNotFoundError when employee does not exist', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(null);

      await expect(service.findSubordinates('missing')).rejects.toThrow(
        EmployeeNotFoundError,
      );
    });
  });

  describe('remove()', () => {
    it('should call repo.delete with the id when employee exists', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(makeEmployeeRecord());
      employeeRepo.delete.mockResolvedValue(undefined);

      await service.remove('emp-1');

      expect(employeeRepo.findById).toHaveBeenCalledWith('emp-1');
      expect(employeeRepo.delete).toHaveBeenCalledWith('emp-1');
      expect(employeeRepo.delete).toHaveBeenCalledTimes(1);
    });

    it('should throw EmployeeNotFoundError when employee does not exist and not call repo.delete', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(null);

      await expect(service.remove('missing')).rejects.toThrow(
        EmployeeNotFoundError,
      );
      expect(employeeRepo.delete).not.toHaveBeenCalled();
    });

    it('should propagate repo.delete errors (e.g. FK violations surface as 500)', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(makeEmployeeRecord());
      employeeRepo.delete.mockRejectedValue(new Error('db boom'));

      await expect(service.remove('emp-1')).rejects.toThrow('db boom');
    });
  });

  describe('findManagerChain()', () => {
    it('should return ancestors in order from direct manager up to top', async () => {
      const { service, employeeRepo } = makeService();
      const empC = makeEmployeeRecord({ id: 'C', managerId: 'B' });
      const empB = makeEmployeeRecord({ id: 'B', managerId: 'A' });
      const empA = makeEmployeeRecord({ id: 'A', managerId: null });

      employeeRepo.findById
        .mockResolvedValueOnce(empC) // initial lookup of C
        .mockResolvedValueOnce(empB) // lookup B (C's manager)
        .mockResolvedValueOnce(empA); // lookup A (B's manager)

      const result = await service.findManagerChain('C');

      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('B');
      expect(result[1].id).toBe('A');
    });

    it('should return empty array when employee has no manager', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(
        makeEmployeeRecord({ id: 'top', managerId: null }),
      );

      const result = await service.findManagerChain('top');

      expect(result).toEqual([]);
    });

    it('should throw EmployeeNotFoundError when employee does not exist', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.findById.mockResolvedValue(null);

      await expect(service.findManagerChain('missing')).rejects.toThrow(
        EmployeeNotFoundError,
      );
    });
  });

  describe('BatchDeletableService — validateForBatchDeletion + executeInTransaction', () => {
    it('validateForBatchDeletion returns valid=true when all ids exist in tenant', async () => {
      const tenantClient = {
        employee: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              { id: '00000000-0000-4000-8000-000000000001' },
              { id: '00000000-0000-4000-8000-000000000002' },
            ]),
        },
      };
      const { service, tenantPrisma } = makeService();
      (tenantPrisma.getClient as jest.Mock).mockReturnValue(tenantClient);

      const result = await service.validateForBatchDeletion([
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
      ]);

      expect(result).toEqual({ valid: true });
      expect(tenantClient.employee.findMany).toHaveBeenCalledWith({
        where: {
          id: {
            in: [
              '00000000-0000-4000-8000-000000000001',
              '00000000-0000-4000-8000-000000000002',
            ],
          },
        },
        select: { id: true },
      });
    });

    it('validateForBatchDeletion returns valid=false with offendingIds + BATCH_DELETE_NOT_FOUND when some ids are missing', async () => {
      const tenantClient = {
        employee: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              { id: '00000000-0000-4000-8000-000000000001' },
            ]),
        },
      };
      const { service, tenantPrisma } = makeService();
      (tenantPrisma.getClient as jest.Mock).mockReturnValue(tenantClient);

      const result = await service.validateForBatchDeletion([
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000099',
      ]);

      expect(result.valid).toBe(false);
      expect(result.code).toBe('BATCH_DELETE_NOT_FOUND');
      expect(result.offendingIds).toEqual([
        '00000000-0000-4000-8000-000000000099',
      ]);
      expect(result.reason).toContain('00000000-0000-4000-8000-000000000099');
    });

    it('validateForBatchDeletion returns valid=true for an empty list (no DB roundtrip)', async () => {
      const tenantClient = {
        employee: { findMany: jest.fn() },
      };
      const { service, tenantPrisma } = makeService();
      (tenantPrisma.getClient as jest.Mock).mockReturnValue(tenantClient);

      const result = await service.validateForBatchDeletion([]);

      expect(result).toEqual({ valid: true });
      expect(tenantClient.employee.findMany).not.toHaveBeenCalled();
    });

    it('executeInTransaction delegates to repo.deleteMany and returns its count', async () => {
      const { service, employeeRepo } = makeService();
      employeeRepo.deleteMany.mockResolvedValue(5);

      const deleted = await service.executeInTransaction([
        '00000000-0000-4000-8000-000000000001',
      ]);

      expect(deleted).toBe(5);
      expect(employeeRepo.deleteMany).toHaveBeenCalledWith([
        '00000000-0000-4000-8000-000000000001',
      ]);
    });

    it('executeInTransaction short-circuits to 0 for an empty list (no repo call)', async () => {
      const { service, employeeRepo } = makeService();

      const deleted = await service.executeInTransaction([]);

      expect(deleted).toBe(0);
      expect(employeeRepo.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('runtime ability resolution', () => {
    it('should build ability from CLS + factory when no override passed and strip salary if permission missing', async () => {
      const denyingAbility = { can: jest.fn().mockReturnValue(false) };
      const { service, employeeRepo, caslAbilityFactory } = makeService({
        withRuntimeAbility: denyingAbility,
        clsStore: {
          userId: 'user-1',
          tenantId: 'tenant-1',
          isSuperAdmin: false,
        },
      });
      employeeRepo.findById.mockResolvedValue(
        makeEmployeeRecord({ currentSalaryCents: 5000000 }),
      );

      const result = await service.findOne('emp-1');

      expect(caslAbilityFactory!.createForUser).toHaveBeenCalledWith('user-1', {
        tenantId: 'tenant-1',
        isSuperAdmin: false,
      });
      expect(denyingAbility.can).toHaveBeenCalledWith('read', 'EmployeeSalary');
      expect(result.currentSalaryCents).toBeUndefined();
    });

    it('should keep salary fields when CLS-built ability grants read:EmployeeSalary', async () => {
      const allowingAbility = { can: jest.fn().mockReturnValue(true) };
      const { service, employeeRepo } = makeService({
        withRuntimeAbility: allowingAbility,
        clsStore: {
          userId: 'user-1',
          tenantId: 'tenant-1',
          isSuperAdmin: false,
        },
      });
      employeeRepo.findById.mockResolvedValue(
        makeEmployeeRecord({
          currentSalaryCents: 5000000,
          currentSalaryCurrency: 'MXN',
        }),
      );

      const result = await service.findOne('emp-1');

      expect(allowingAbility.can).toHaveBeenCalledWith(
        'read',
        'EmployeeSalary',
      );
      expect(result.currentSalaryCents).toBe(5000000);
      expect(result.currentSalaryCurrency).toBe('MXN');
    });

    it('should default to most-restrictive when CLS context lacks userId', async () => {
      const { service, employeeRepo } = makeService({
        clsStore: { isSuperAdmin: false }, // no userId
      });
      employeeRepo.findById.mockResolvedValue(
        makeEmployeeRecord({ currentSalaryCents: 5000000 }),
      );

      const result = await service.findOne('emp-1');

      expect(result.currentSalaryCents).toBeUndefined();
    });

    it('should prefer explicit ability override over CLS-built one', async () => {
      const clsAbility = { can: jest.fn().mockReturnValue(false) };
      const overrideAbility = { can: jest.fn().mockReturnValue(true) };
      const { service, employeeRepo } = makeService({
        withRuntimeAbility: clsAbility,
        clsStore: { userId: 'user-1', tenantId: 't', isSuperAdmin: false },
      });
      employeeRepo.findById.mockResolvedValue(
        makeEmployeeRecord({ currentSalaryCents: 5000000 }),
      );

      const result = await service.findOne('emp-1', overrideAbility as any);

      expect(overrideAbility.can).toHaveBeenCalledWith(
        'read',
        'EmployeeSalary',
      );
      expect(clsAbility.can).not.toHaveBeenCalled();
      expect(result.currentSalaryCents).toBe(5000000);
    });
  });
});
