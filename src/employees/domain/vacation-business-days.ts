/**
 * D21 / AUTH-RRHH-09 — vacations are counted in business days.
 *
 * A vacation day is a day the employee would have worked: by default Monday to
 * Friday, minus the mandatory rest days of the Ley Federal del Trabajo
 * (art. 74). Pure calendar arithmetic on UTC date parts: time-off dates are
 * calendar dates (`YYYY-MM-DD`, persisted at UTC midnight), so host timezone
 * cannot shift them.
 *
 * `workingWeekdays` uses JS weekday numbers (0 = Sunday … 6 = Saturday). The
 * Employee model has no structured work schedule (`currentSchedule` is free
 * text); the sucursal work calendar (`work-calendar.ts`, S8) supplies the
 * working weekdays and company rest days, Monday–Friday by default.
 *
 * `mexicanStatutoryHolidayEntries` is the single source of the LFT art. 74
 * holidays (counting and the work-calendar endpoint both read it).
 */

export const DEFAULT_WORKING_WEEKDAYS: readonly number[] = [1, 2, 3, 4, 5];

export interface BusinessDayOptions {
  workingWeekdays?: readonly number[];
  /** Extra non-working dates (`YYYY-MM-DD`), added to the statutory ones. */
  extraHolidays?: readonly string[];
  /** Extra non-working dates computed per year (e.g. recurring rest days). */
  extraHolidaysForYear?: (year: number) => readonly string[];
}

const DAY_MS = 86_400_000;
const pad = (n: number) => String(n).padStart(2, '0');
const iso = (year: number, month: number, day: number) =>
  `${year}-${pad(month)}-${pad(day)}`;

/** Day of month of the n-th Monday of `month` (1-based) in `year`. */
function nthMonday(year: number, month: number, n: number): number {
  const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const firstMonday = 1 + ((8 - firstWeekday) % 7);
  return firstMonday + (n - 1) * 7;
}

export interface StatutoryHoliday {
  /** `YYYY-MM-DD`. */
  date: string;
  name: string;
}

/**
 * LFT art. 74 mandatory rest days for `year`, in date order. Election days
 * (fr. IX) are excluded — they are not fixed in advance; a sucursal can add
 * them as company rest days. 1 October applies every six years (presidential
 * transmission: 2024, 2030, …).
 */
export function mexicanStatutoryHolidayEntries(
  year: number,
): StatutoryHoliday[] {
  const days: StatutoryHoliday[] = [
    { date: iso(year, 1, 1), name: 'Año Nuevo' },
    {
      date: iso(year, 2, nthMonday(year, 2, 1)),
      name: 'Día de la Constitución',
    },
    {
      date: iso(year, 3, nthMonday(year, 3, 3)),
      name: 'Natalicio de Benito Juárez',
    },
    { date: iso(year, 5, 1), name: 'Día del Trabajo' },
    { date: iso(year, 9, 16), name: 'Día de la Independencia' },
  ];
  if (year >= 2024 && (year - 2024) % 6 === 0) {
    days.push({
      date: iso(year, 10, 1),
      name: 'Transmisión del Poder Ejecutivo Federal',
    });
  }
  days.push(
    {
      date: iso(year, 11, nthMonday(year, 11, 3)),
      name: 'Día de la Revolución',
    },
    { date: iso(year, 12, 25), name: 'Navidad' },
  );
  return days;
}

/** Dates only (`YYYY-MM-DD`) of {@link mexicanStatutoryHolidayEntries}. */
export function mexicanStatutoryHolidays(year: number): string[] {
  return mexicanStatutoryHolidayEntries(year).map((h) => h.date);
}

function toUtcMidnight(value: Date | string): number {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  }
  const date = new Date(value);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/** Business days in the inclusive range `[start, end]`; 0 when inverted. */
export function countVacationBusinessDays(
  start: Date | string,
  end: Date | string,
  options: BusinessDayOptions = {},
): number {
  const from = toUtcMidnight(start);
  const to = toUtcMidnight(end);
  if (Number.isNaN(from) || Number.isNaN(to) || to < from) return 0;

  const workingWeekdays = new Set(
    options.workingWeekdays ?? DEFAULT_WORKING_WEEKDAYS,
  );
  const holidaysByYear = new Map<number, Set<string>>();
  const extra = new Set(options.extraHolidays ?? []);
  const isHoliday = (date: Date) => {
    const year = date.getUTCFullYear();
    let set = holidaysByYear.get(year);
    if (!set) {
      set = new Set([
        ...mexicanStatutoryHolidays(year),
        ...(options.extraHolidaysForYear?.(year) ?? []),
      ]);
      holidaysByYear.set(year, set);
    }
    const key = iso(year, date.getUTCMonth() + 1, date.getUTCDate());
    return set.has(key) || extra.has(key);
  };

  let count = 0;
  for (let t = from; t <= to; t += DAY_MS) {
    const date = new Date(t);
    if (workingWeekdays.has(date.getUTCDay()) && !isHoliday(date)) count += 1;
  }
  return count;
}
