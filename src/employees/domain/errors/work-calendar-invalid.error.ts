import { InvalidArgumentError } from '../../../shared/domain/domain-error';

export type WorkCalendarInvalidCode =
  | 'WORK_CALENDAR_NO_WORKING_DAYS'
  | 'WORK_CALENDAR_INVALID_WEEKDAY'
  | 'WORK_CALENDAR_DUPLICATE_WEEKDAY'
  | 'WORK_CALENDAR_INVALID_DATE'
  | 'WORK_CALENDAR_INVALID_NAME'
  | 'WORK_CALENDAR_DUPLICATE_REST_DAY'
  | 'WORK_CALENDAR_TOO_MANY_REST_DAYS'
  | 'WORK_CALENDAR_INVALID_YEAR';

/** audit-decisions-r2 / T6 (S8) — invalid work calendar input (HTTP 400). */
export class WorkCalendarInvalidError extends InvalidArgumentError {
  constructor(message: string, code: WorkCalendarInvalidCode) {
    super(message, code);
  }
}
