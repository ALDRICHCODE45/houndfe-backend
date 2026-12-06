import {
  DEFAULT_WORK_CALENDAR,
  companyRestDatesForYear,
  countCalendarWorkingDays,
  normalizeWorkCalendar,
  type WorkCalendar,
} from './work-calendar';
import { mexicanStatutoryHolidayEntries } from './vacation-business-days';
import { WorkCalendarInvalidError } from './errors/work-calendar-invalid.error';

// audit-decisions-r2 / T6 (S8) — per-sucursal work calendar.
describe('mexicanStatutoryHolidayEntries (LFT art. 74, single source)', () => {
  it('2030 (presidential transmission year) lists 1 Oct with every movable Monday', () => {
    expect(mexicanStatutoryHolidayEntries(2030)).toEqual([
      { date: '2030-01-01', name: 'Año Nuevo' },
      { date: '2030-02-04', name: 'Día de la Constitución' },
      { date: '2030-03-18', name: 'Natalicio de Benito Juárez' },
      { date: '2030-05-01', name: 'Día del Trabajo' },
      { date: '2030-09-16', name: 'Día de la Independencia' },
      { date: '2030-10-01', name: 'Transmisión del Poder Ejecutivo Federal' },
      { date: '2030-11-18', name: 'Día de la Revolución' },
      { date: '2030-12-25', name: 'Navidad' },
    ]);
  });

  it('2027 (no transmission) has 7 days and no 1 Oct', () => {
    const dates = mexicanStatutoryHolidayEntries(2027).map((h) => h.date);
    expect(dates).toEqual([
      '2027-01-01',
      '2027-02-01',
      '2027-03-15',
      '2027-05-01',
      '2027-09-16',
      '2027-11-15',
      '2027-12-25',
    ]);
  });

  it('1 Oct repeats every six years from 2024', () => {
    const hasOct1 = (y: number) =>
      mexicanStatutoryHolidayEntries(y).some((h) => h.date === `${y}-10-01`);
    expect([2024, 2030, 2036].every(hasOct1)).toBe(true);
    expect([2025, 2026, 2029, 2031].some(hasOct1)).toBe(false);
  });
});

describe('DEFAULT_WORK_CALENDAR', () => {
  it('keeps the D21 behaviour: Monday–Friday, no company rest days', () => {
    expect(DEFAULT_WORK_CALENDAR).toEqual({
      workingDays: [1, 2, 3, 4, 5],
      companyRestDays: [],
    });
  });
});

describe('countCalendarWorkingDays', () => {
  const monSat: WorkCalendar = {
    workingDays: [1, 2, 3, 4, 5, 6],
    companyRestDays: [
      { date: '2026-12-24', name: 'Nochebuena', recurring: false },
    ],
  };

  it('default calendar gives the same count as D21 (14–25 Dec 2026 = 9)', () => {
    expect(countCalendarWorkingDays('2026-12-14', '2026-12-25')).toBe(9);
  });

  it('skips a weekend, a statutory holiday and a company rest day', () => {
    // 21 Dec (Mon) … 27 Dec (Sun) 2026, Mon–Sat:
    // 21, 22, 23 count; 24 company rest; 25 holiday; 26 (Sat) counts; 27 Sun off → 4
    expect(countCalendarWorkingDays('2026-12-21', '2026-12-27', monSat)).toBe(
      4,
    );
  });

  it('uses ISO weekdays: 7 is Sunday', () => {
    const sundayOnly: WorkCalendar = { workingDays: [7], companyRestDays: [] };
    // 13 Dec 2026 is a Sunday; 14 is Monday
    expect(
      countCalendarWorkingDays('2026-12-13', '2026-12-14', sundayOnly),
    ).toBe(1);
  });

  it('a recurring rest day applies from its year onwards, not before', () => {
    const cal: WorkCalendar = {
      workingDays: [1, 2, 3, 4, 5],
      companyRestDays: [
        { date: '2027-12-24', name: 'Nochebuena', recurring: true },
      ],
    };
    // 24 Dec 2026 is a Thursday (before the rule starts) → counts
    expect(countCalendarWorkingDays('2026-12-24', '2026-12-24', cal)).toBe(1);
    // 24 Dec 2027 (Fri) and 24 Dec 2029 (Mon) → rest
    expect(countCalendarWorkingDays('2027-12-24', '2027-12-24', cal)).toBe(0);
    expect(countCalendarWorkingDays('2029-12-24', '2029-12-24', cal)).toBe(0);
  });

  it('crosses years with company rest days on both sides', () => {
    const cal: WorkCalendar = {
      workingDays: [1, 2, 3, 4, 5],
      companyRestDays: [
        { date: '2026-12-31', name: 'Fin de año', recurring: false },
        { date: '2027-01-04', name: 'Inventario', recurring: false },
      ],
    };
    // 28 Dec 2026 (Mon) … 5 Jan 2027 (Tue): 28,29,30 + 5 Jan = 4
    // (31 Dec company, 1 Jan statutory, 2–3 weekend, 4 Jan company)
    expect(countCalendarWorkingDays('2026-12-28', '2027-01-05', cal)).toBe(4);
  });
});

describe('companyRestDatesForYear', () => {
  it('expands recurring days into the requested year and keeps one-offs of that year', () => {
    const cal: WorkCalendar = {
      workingDays: [1, 2, 3, 4, 5],
      companyRestDays: [
        { date: '2026-12-12', name: 'Virgen de Guadalupe', recurring: true },
        { date: '2027-04-02', name: 'Viernes Santo', recurring: false },
        { date: '2028-04-14', name: 'Viernes Santo', recurring: false },
      ],
    };
    expect(companyRestDatesForYear(cal, 2027)).toEqual([
      { date: '2027-04-02', name: 'Viernes Santo', recurring: false },
      { date: '2027-12-12', name: 'Virgen de Guadalupe', recurring: true },
    ]);
    expect(companyRestDatesForYear(cal, 2025)).toEqual([]);
  });

  it('a recurring 29 Feb only lands on leap years', () => {
    const cal: WorkCalendar = {
      workingDays: [1, 2, 3, 4, 5],
      companyRestDays: [
        { date: '2028-02-29', name: 'Bisiesto', recurring: true },
      ],
    };
    expect(companyRestDatesForYear(cal, 2029)).toEqual([]);
    expect(companyRestDatesForYear(cal, 2032)).toEqual([
      { date: '2032-02-29', name: 'Bisiesto', recurring: true },
    ]);
  });
});

describe('normalizeWorkCalendar (PUT validation)', () => {
  const codeOf = (input: unknown): string | undefined => {
    try {
      normalizeWorkCalendar(input as any);
      return undefined;
    } catch (e) {
      expect(e).toBeInstanceOf(WorkCalendarInvalidError);
      return (e as WorkCalendarInvalidError).code;
    }
  };

  it('sorts working days, trims names and defaults recurring to false', () => {
    expect(
      normalizeWorkCalendar({
        workingDays: [6, 1, 3, 2, 5, 4],
        companyRestDays: [
          { date: '2027-05-03', name: '  Santa Cruz ' },
          { date: '2027-01-02', name: 'Puente', recurring: false },
        ],
      }),
    ).toEqual({
      workingDays: [1, 2, 3, 4, 5, 6],
      companyRestDays: [
        { date: '2027-01-02', name: 'Puente', recurring: false },
        { date: '2027-05-03', name: 'Santa Cruz', recurring: false },
      ],
    });
  });

  it('requires at least one working day', () => {
    expect(codeOf({ workingDays: [], companyRestDays: [] })).toBe(
      'WORK_CALENDAR_NO_WORKING_DAYS',
    );
  });

  it('rejects weekdays outside 1–7 and duplicated weekdays', () => {
    expect(codeOf({ workingDays: [0, 1], companyRestDays: [] })).toBe(
      'WORK_CALENDAR_INVALID_WEEKDAY',
    );
    expect(codeOf({ workingDays: [1, 8], companyRestDays: [] })).toBe(
      'WORK_CALENDAR_INVALID_WEEKDAY',
    );
    expect(codeOf({ workingDays: [1.5], companyRestDays: [] })).toBe(
      'WORK_CALENDAR_INVALID_WEEKDAY',
    );
    expect(codeOf({ workingDays: [1, 1, 2], companyRestDays: [] })).toBe(
      'WORK_CALENDAR_DUPLICATE_WEEKDAY',
    );
  });

  it('rejects impossible or malformed dates', () => {
    for (const date of ['2027-02-30', '2027-13-01', '2027-1-5', 'mañana']) {
      expect(
        codeOf({
          workingDays: [1],
          companyRestDays: [{ date, name: 'X', recurring: false }],
        }),
      ).toBe('WORK_CALENDAR_INVALID_DATE');
    }
  });

  it('rejects an empty name', () => {
    expect(
      codeOf({
        workingDays: [1],
        companyRestDays: [{ date: '2027-01-02', name: '   ' }],
      }),
    ).toBe('WORK_CALENDAR_INVALID_NAME');
  });

  it('rejects duplicated rest days, including a one-off covered by a recurring one', () => {
    expect(
      codeOf({
        workingDays: [1],
        companyRestDays: [
          { date: '2027-01-02', name: 'A' },
          { date: '2027-01-02', name: 'B' },
        ],
      }),
    ).toBe('WORK_CALENDAR_DUPLICATE_REST_DAY');
    expect(
      codeOf({
        workingDays: [1],
        companyRestDays: [
          { date: '2026-12-12', name: 'Guadalupe', recurring: true },
          { date: '2030-12-12', name: 'Guadalupe', recurring: true },
        ],
      }),
    ).toBe('WORK_CALENDAR_DUPLICATE_REST_DAY');
    expect(
      codeOf({
        workingDays: [1],
        companyRestDays: [
          { date: '2026-12-12', name: 'Guadalupe', recurring: true },
          { date: '2027-12-12', name: 'Guadalupe 2027', recurring: false },
        ],
      }),
    ).toBe('WORK_CALENDAR_DUPLICATE_REST_DAY');
  });

  it('accepts a one-off dated before the recurring rule starts', () => {
    expect(
      codeOf({
        workingDays: [1],
        companyRestDays: [
          { date: '2027-12-12', name: 'Guadalupe', recurring: true },
          { date: '2026-12-12', name: 'Guadalupe 2026', recurring: false },
        ],
      }),
    ).toBeUndefined();
  });
});
