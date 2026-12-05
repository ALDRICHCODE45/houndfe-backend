import { Inject, Injectable } from '@nestjs/common';
import type { IEmployeeRepository } from '../domain/employee.repository';
import { EMPLOYEE_REPOSITORY } from '../domain/employee.repository';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { AddPositionChangeDto } from '../dto/add-position-change.dto';
import { EmployeeNotFoundError } from '../domain/errors/employee-not-found.error';
import {
  hrTodayUtcDate,
  isScheduled,
  toUtcCalendarDate,
} from '../domain/hr-calendar';

/** Latest effective row first: by `effectiveFrom`, ties by recording time. */
export const POSITION_HISTORY_ORDER = [
  { effectiveFrom: 'desc' as const },
  { createdAt: 'desc' as const },
];

@Injectable()
export class EmployeePositionService {
  constructor(
    @Inject(EMPLOYEE_REPOSITORY)
    private readonly employeeRepo: IEmployeeRepository,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  /**
   * Records a position change. AUTH-RRHH-08: the employee's current position
   * only changes when the change is effective (business-local today or
   * earlier); a future-dated change is stored as `scheduled: true` and becomes
   * the current position on its date (reads resolve the latest effective row,
   * see PrismaEmployeeRepository).
   */
  async addPositionChange(
    employeeId: string,
    dto: AddPositionChangeDto,
    recordedByUserId?: string,
  ) {
    const employee = await this.employeeRepo.findById(employeeId);
    if (!employee) throw new EmployeeNotFoundError(employeeId);

    const today = hrTodayUtcDate();

    return this.tenantPrisma.runInTransaction(async () => {
      const prisma = this.tenantPrisma.getClient();
      const tenantId = this.tenantPrisma.getTenantId();

      const historyRow = await prisma.employeePositionHistory.create({
        data: {
          employeeId,
          position: dto.position,
          department: dto.department ?? null,
          effectiveFrom: toUtcCalendarDate(dto.effectiveFrom),
          reason: dto.reason,
          recordedByUserId: recordedByUserId ?? null,
          tenantId,
        },
      });

      const effective = await prisma.employeePositionHistory.findFirst({
        where: { employeeId, effectiveFrom: { lte: today } },
        orderBy: POSITION_HISTORY_ORDER,
      });
      if (effective) {
        await prisma.employee.update({
          where: { id: employeeId },
          data: {
            currentPosition: effective.position,
            currentDepartment: effective.department ?? null,
          },
        });
      }

      return {
        ...historyRow,
        scheduled: isScheduled(historyRow.effectiveFrom),
      };
    });
  }

  async listPositionHistory(employeeId: string) {
    const employee = await this.employeeRepo.findById(employeeId);
    if (!employee) throw new EmployeeNotFoundError(employeeId);

    const prisma = this.tenantPrisma.getClient();
    const rows = await prisma.employeePositionHistory.findMany({
      where: { employeeId },
      orderBy: POSITION_HISTORY_ORDER,
    });
    return rows.map((row) => ({
      ...row,
      scheduled: isScheduled(row.effectiveFrom),
    }));
  }
}
