/**
 * audit-decisions-r2 / T6 (S8) — per-sucursal work calendar settings.
 *
 * The tenant is always the caller's own (CLS, via `TenantPrismaService`);
 * there is no tenant path parameter. `TenantWorkCalendar` is NOT in the
 * TENANT_SCOPED_MODELS allowlist (src/shared is out of this unit's scope),
 * so every query carries an explicit `tenantId` — it is the primary key.
 */
import { Inject, Injectable, Optional } from '@nestjs/common';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { hrTodayUtcDate } from '../domain/hr-calendar';
import {
  mexicanStatutoryHolidayEntries,
  type StatutoryHoliday,
} from '../domain/vacation-business-days';
import {
  DEFAULT_WORK_CALENDAR,
  companyRestDatesForYear,
  normalizeWorkCalendar,
  workCalendarFromStored,
  type CompanyRestDay,
  type WorkCalendar,
  type WorkCalendarInput,
} from '../domain/work-calendar';
import { WorkCalendarInvalidError } from '../domain/errors/work-calendar-invalid.error';

const MIN_YEAR = 2000;
const MAX_YEAR = 2100;

function assertYear(year: number | undefined): void {
  if (year !== undefined && (year < MIN_YEAR || year > MAX_YEAR)) {
    throw new WorkCalendarInvalidError(
      `Año fuera de rango: ${year}. Usa ${MIN_YEAR}–${MAX_YEAR}.`,
      'WORK_CALENDAR_INVALID_YEAR',
    );
  }
}

interface TenantWorkCalendarRow {
  tenantId: string;
  workingDays: number[];
  companyRestDays: unknown;
  updatedById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Minimal view of the generated `tenantWorkCalendar` delegate, so this unit
 * type-checks without regenerating the Prisma client in a shared checkout.
 * Shapes match `model TenantWorkCalendar` in prisma/schema.prisma.
 */
interface TenantWorkCalendarDelegate {
  findUnique(args: {
    where: { tenantId: string };
  }): Promise<TenantWorkCalendarRow | null>;
  upsert(args: {
    where: { tenantId: string };
    create: {
      tenantId: string;
      workingDays: number[];
      companyRestDays: CompanyRestDay[];
      updatedById: string;
    };
    update: {
      workingDays: number[];
      companyRestDays: CompanyRestDay[];
      updatedById: string;
    };
  }): Promise<TenantWorkCalendarRow>;
}

/** Optional clock override (tests); production uses `new Date()`. */
export const WORK_CALENDAR_CLOCK = Symbol('WORK_CALENDAR_CLOCK');

/** What the time-off service needs: the calendar of the current tenant. */
export interface WorkCalendarReader {
  getCalendar(): Promise<WorkCalendar>;
}

export interface WorkCalendarResponse extends WorkCalendar {
  /** True when the sucursal never saved a calendar (defaults in use). */
  isDefault: boolean;
  /** Year the two computed lists below belong to. */
  year: number;
  /** LFT art. 74 holidays of `year` (read-only, always applied). */
  statutoryHolidays: StatutoryHoliday[];
  /** `companyRestDays` that fall in `year` (recurring ones expanded). */
  companyRestDaysInYear: CompanyRestDay[];
  updatedAt: string | null;
}

@Injectable()
export class WorkCalendarService implements WorkCalendarReader {
  private readonly now: () => Date;

  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    @Optional() @Inject(WORK_CALENDAR_CLOCK) now?: () => Date,
  ) {
    this.now = now ?? (() => new Date());
  }

  /** Calendar of the current tenant (defaults when none is saved). */
  async getCalendar(): Promise<WorkCalendar> {
    const row = await this.find();
    return row ? this.fromRow(row) : this.defaults();
  }

  async get(year?: number): Promise<WorkCalendarResponse> {
    assertYear(year);
    const row = await this.find();
    return this.toResponse(row, year);
  }

  async put(
    input: WorkCalendarInput,
    actorUserId: string,
    year?: number,
  ): Promise<WorkCalendarResponse> {
    assertYear(year);
    const calendar = normalizeWorkCalendar(input);
    const tenantId = this.tenantPrisma.getTenantId();
    const data = {
      workingDays: calendar.workingDays,
      companyRestDays: calendar.companyRestDays,
      updatedById: actorUserId,
    };
    const row = await this.delegate().upsert({
      where: { tenantId },
      create: { tenantId, ...data },
      update: data,
    });
    return this.toResponse(row, year);
  }

  private find(): Promise<TenantWorkCalendarRow | null> {
    const tenantId = this.tenantPrisma.getTenantId();
    return this.delegate().findUnique({ where: { tenantId } });
  }

  private delegate(): TenantWorkCalendarDelegate {
    return (
      this.tenantPrisma.getClient() as unknown as {
        tenantWorkCalendar: TenantWorkCalendarDelegate;
      }
    ).tenantWorkCalendar;
  }

  private fromRow(row: TenantWorkCalendarRow): WorkCalendar {
    return workCalendarFromStored(row.workingDays, row.companyRestDays);
  }

  private defaults(): WorkCalendar {
    return {
      workingDays: [...DEFAULT_WORK_CALENDAR.workingDays],
      companyRestDays: [],
    };
  }

  private toResponse(
    row: TenantWorkCalendarRow | null,
    year?: number,
  ): WorkCalendarResponse {
    const calendar = row ? this.fromRow(row) : this.defaults();
    const targetYear = year ?? hrTodayUtcDate(this.now()).getUTCFullYear();
    return {
      isDefault: row === null,
      workingDays: calendar.workingDays,
      companyRestDays: calendar.companyRestDays,
      year: targetYear,
      statutoryHolidays: mexicanStatutoryHolidayEntries(targetYear),
      companyRestDaysInYear: companyRestDatesForYear(calendar, targetYear),
      updatedAt: row ? new Date(row.updatedAt).toISOString() : null,
    };
  }
}
