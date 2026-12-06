/**
 * audit-decisions-r2 / T6 (S8) — per-sucursal work calendar.
 *
 * «Vacaciones (D21): días laborales configurables por sucursal (ej. lunes a
 * sábado) + días de descanso propios de la empresa sumados a los feriados de
 * la LFT art. 74.»
 *
 * - `workingDays`: ISO weekdays (1 = Monday … 7 = Sunday). Default Monday–
 *   Friday, the behaviour D21 shipped with.
 * - `companyRestDays`: the sucursal's own rest days. A one-off applies on its
 *   date; a `recurring` one applies on the same month/day every year from the
 *   year of its `date` onwards (29 Feb only on leap years).
 * - The LFT art. 74 holidays (`vacation-business-days.ts`) always apply on
 *   top; they are not configurable.
 *
 * Pure: no I/O, UTC calendar dates only.
 */
import { countVacationBusinessDays } from './vacation-business-days';
import { WorkCalendarInvalidError } from './errors/work-calendar-invalid.error';

export interface CompanyRestDay {
  /** `YYYY-MM-DD`. For a recurring day, the first year it applies. */
  date: string;
  name: string;
  recurring: boolean;
}

export interface WorkCalendar {
  /** ISO weekdays, ascending, unique. */
  workingDays: number[];
  /** Sorted by date. */
  companyRestDays: CompanyRestDay[];
}

export interface WorkCalendarInput {
  workingDays: unknown[];
  companyRestDays: Array<{ date: unknown; name: unknown; recurring?: unknown }>;
}

export const DEFAULT_WORKING_DAYS: readonly number[] = [1, 2, 3, 4, 5];

export const DEFAULT_WORK_CALENDAR: Readonly<WorkCalendar> = Object.freeze({
  workingDays: [...DEFAULT_WORKING_DAYS],
  companyRestDays: [],
});

export const MAX_COMPANY_REST_DAYS = 200;
export const MAX_REST_DAY_NAME_LENGTH = 80;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date written as `YYYY-MM-DD`. */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === mo - 1 &&
    date.getUTCDate() === d
  );
}

const isIsoWeekday = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 1 &&
  value <= 7;

const yearOf = (date: string) => Number(date.slice(0, 4));
const monthDayOf = (date: string) => date.slice(5);

/** Validate and normalize PUT input. Throws {@link WorkCalendarInvalidError}. */
export function normalizeWorkCalendar(input: WorkCalendarInput): WorkCalendar {
  const weekdays = input.workingDays ?? [];
  if (weekdays.length === 0) {
    throw new WorkCalendarInvalidError(
      'Elige al menos un día laboral.',
      'WORK_CALENDAR_NO_WORKING_DAYS',
    );
  }
  for (const day of weekdays) {
    if (!isIsoWeekday(day)) {
      throw new WorkCalendarInvalidError(
        `Día laboral inválido: ${String(day)}. Usa 1 (lunes) a 7 (domingo).`,
        'WORK_CALENDAR_INVALID_WEEKDAY',
      );
    }
  }
  const workingDays = [...new Set(weekdays as number[])].sort((a, b) => a - b);
  if (workingDays.length !== weekdays.length) {
    throw new WorkCalendarInvalidError(
      'Hay días laborales repetidos.',
      'WORK_CALENDAR_DUPLICATE_WEEKDAY',
    );
  }

  const rawRestDays = input.companyRestDays ?? [];
  if (rawRestDays.length > MAX_COMPANY_REST_DAYS) {
    throw new WorkCalendarInvalidError(
      `Se permiten como máximo ${MAX_COMPANY_REST_DAYS} días de descanso.`,
      'WORK_CALENDAR_TOO_MANY_REST_DAYS',
    );
  }
  const companyRestDays: CompanyRestDay[] = rawRestDays.map((raw) => {
    if (!isCalendarDate(raw.date)) {
      throw new WorkCalendarInvalidError(
        `Fecha inválida: ${String(raw.date)}. Usa AAAA-MM-DD.`,
        'WORK_CALENDAR_INVALID_DATE',
      );
    }
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (name.length === 0 || name.length > MAX_REST_DAY_NAME_LENGTH) {
      throw new WorkCalendarInvalidError(
        `El día de descanso del ${raw.date} necesita un nombre de 1 a ${MAX_REST_DAY_NAME_LENGTH} caracteres.`,
        'WORK_CALENDAR_INVALID_NAME',
      );
    }
    return { date: raw.date, name, recurring: raw.recurring === true };
  });

  // Two entries are duplicates when they can fall on the same calendar day.
  for (let i = 0; i < companyRestDays.length; i++) {
    for (let j = i + 1; j < companyRestDays.length; j++) {
      if (restDaysOverlap(companyRestDays[i], companyRestDays[j])) {
        const [a, b] = [companyRestDays[i], companyRestDays[j]];
        throw new WorkCalendarInvalidError(
          `Días de descanso repetidos: «${a.name}» (${a.date}) y «${b.name}» (${b.date}).`,
          'WORK_CALENDAR_DUPLICATE_REST_DAY',
        );
      }
    }
  }

  companyRestDays.sort((a, b) => a.date.localeCompare(b.date));
  return { workingDays, companyRestDays };
}

function restDaysOverlap(a: CompanyRestDay, b: CompanyRestDay): boolean {
  if (!a.recurring && !b.recurring) return a.date === b.date;
  if (monthDayOf(a.date) !== monthDayOf(b.date)) return false;
  if (a.recurring && b.recurring) return true;
  const [rule, oneOff] = a.recurring ? [a, b] : [b, a];
  return yearOf(oneOff.date) >= yearOf(rule.date);
}

/**
 * Lenient read of a stored row: keeps only well-formed values, so a hand-
 * edited or legacy row never breaks counting. An empty weekday set falls
 * back to the default.
 */
export function workCalendarFromStored(
  workingDays: unknown,
  companyRestDays: unknown,
): WorkCalendar {
  const days = Array.isArray(workingDays)
    ? [...new Set(workingDays.filter(isIsoWeekday))].sort((a, b) => a - b)
    : [];
  const rest = Array.isArray(companyRestDays)
    ? companyRestDays
        .filter(
          (r): r is { date: string; name: unknown; recurring?: unknown } =>
            r !== null && typeof r === 'object' && isCalendarDate(r.date),
        )
        .map((r) => ({
          date: r.date,
          name: typeof r.name === 'string' ? r.name : '',
          recurring: r.recurring === true,
        }))
        .sort((a, b) => a.date.localeCompare(b.date))
    : [];
  return {
    workingDays: days.length > 0 ? days : [...DEFAULT_WORKING_DAYS],
    companyRestDays: rest,
  };
}

/** The company rest days that fall in `year`, sorted by date. */
export function companyRestDatesForYear(
  calendar: WorkCalendar,
  year: number,
): CompanyRestDay[] {
  const out: CompanyRestDay[] = [];
  for (const day of calendar.companyRestDays) {
    if (!day.recurring) {
      if (yearOf(day.date) === year) out.push({ ...day });
      continue;
    }
    if (year < yearOf(day.date)) continue;
    const date = `${String(year).padStart(4, '0')}-${monthDayOf(day.date)}`;
    if (isCalendarDate(date)) out.push({ ...day, date });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Days of `[start, end]` (inclusive) that are working days of the calendar
 * and neither an LFT art. 74 holiday nor a company rest day.
 */
export function countCalendarWorkingDays(
  start: Date | string,
  end: Date | string,
  calendar: WorkCalendar = DEFAULT_WORK_CALENDAR,
): number {
  return countVacationBusinessDays(start, end, {
    // ISO 1–7 → JS 0–6 (Sunday: 7 → 0).
    workingWeekdays: calendar.workingDays.map((d) => d % 7),
    extraHolidaysForYear: (year) =>
      companyRestDatesForYear(calendar, year).map((d) => d.date),
  });
}
