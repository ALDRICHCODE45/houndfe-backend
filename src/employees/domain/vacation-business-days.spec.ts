import {
  countVacationBusinessDays,
  mexicanStatutoryHolidays,
} from './vacation-business-days';

// D21 / AUTH-RRHH-09 — vacations are counted in business days.
describe('mexicanStatutoryHolidays (LFT art. 74)', () => {
  it('lists the fixed and «Monday» holidays for 2026', () => {
    expect(mexicanStatutoryHolidays(2026)).toEqual([
      '2026-01-01',
      '2026-02-02', // first Monday of February
      '2026-03-16', // third Monday of March
      '2026-05-01',
      '2026-09-16',
      '2026-11-16', // third Monday of November
      '2026-12-25',
    ]);
  });

  it('adds 1 October only in presidential transmission years', () => {
    expect(mexicanStatutoryHolidays(2030)).toContain('2030-10-01');
    expect(mexicanStatutoryHolidays(2027)).not.toContain('2027-10-01');
  });
});

describe('countVacationBusinessDays', () => {
  it('audit case: 14–25 Dec 2026 is 9 days (weekend and 25 Dec excluded)', () => {
    expect(countVacationBusinessDays('2026-12-14', '2026-12-25')).toBe(9);
  });

  it('audit case: 7–9 Dec 2026 (Mon–Wed) is 3 days', () => {
    expect(countVacationBusinessDays('2026-12-07', '2026-12-09')).toBe(3);
  });

  it('accepts Date values stored at UTC midnight', () => {
    expect(
      countVacationBusinessDays(
        new Date('2026-12-14T00:00:00.000Z'),
        new Date('2026-12-25T00:00:00.000Z'),
      ),
    ).toBe(9);
  });

  it('a weekend-only range is 0 days; a single weekday is 1', () => {
    expect(countVacationBusinessDays('2026-12-12', '2026-12-13')).toBe(0);
    expect(countVacationBusinessDays('2026-12-10', '2026-12-10')).toBe(1);
  });

  it('crosses years and skips 1 Jan', () => {
    // 28 Dec 2026 (Mon) … 1 Jan 2027 (Fri, holiday) → 4
    expect(countVacationBusinessDays('2026-12-28', '2027-01-01')).toBe(4);
  });

  it('honours custom working weekdays (e.g. Mon–Sat)', () => {
    expect(
      countVacationBusinessDays('2026-12-14', '2026-12-25', {
        workingWeekdays: [1, 2, 3, 4, 5, 6],
      }),
    ).toBe(10);
  });

  it('returns 0 for an inverted range', () => {
    expect(countVacationBusinessDays('2026-12-09', '2026-12-07')).toBe(0);
  });
});
