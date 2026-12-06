import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import {
  MAX_COMPANY_REST_DAYS,
  MAX_REST_DAY_NAME_LENGTH,
} from '../domain/work-calendar';

/**
 * audit-decisions-r2 / T6 (S8) — shape only. The calendar rules (at least
 * one working day, 1–7, real dates, no duplicates) live in
 * `normalizeWorkCalendar` and answer 400 with a `WORK_CALENDAR_*` code.
 */
export class CompanyRestDayDto {
  /** `YYYY-MM-DD`. */
  @IsString()
  date: string;

  @IsString()
  @MaxLength(MAX_REST_DAY_NAME_LENGTH)
  name: string;

  @IsOptional()
  @IsBoolean()
  recurring?: boolean;
}

export class UpdateWorkCalendarDto {
  /** ISO weekdays: 1 = Monday … 7 = Sunday. */
  @IsArray()
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  workingDays: number[];

  @IsArray()
  @ArrayMaxSize(MAX_COMPANY_REST_DAYS)
  @ValidateNested({ each: true })
  @Type(() => CompanyRestDayDto)
  companyRestDays: CompanyRestDayDto[];
}
