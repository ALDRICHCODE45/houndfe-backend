import {
  approxAgeToBirth,
  derivePetAge,
  isRealIsoDate,
  petAgeLabel,
} from './customer-pet-age';

describe('petAgeLabel (contract §1.2)', () => {
  it.each([
    [0, 'menos de 1 mes'],
    [1, '1 mes'],
    [10, '10 meses'],
    [11, '11 meses'],
    [12, '1 año'],
    [13, '1 año 1 mes'],
    [16, '1 año 4 meses'],
    [24, '2 años'],
    [25, '2 años 1 mes'],
    [36, '3 años'],
    [47, '3 años 11 meses'],
    [180, '15 años'],
  ])('%i months → «%s»', (months, label) => {
    expect(petAgeLabel(months, 'EXACT')).toBe(label);
  });

  it('prefixes «~» (never «aprox») for MONTH precision', () => {
    expect(petAgeLabel(10, 'MONTH')).toBe('~10 meses');
    expect(petAgeLabel(36, 'MONTH')).toBe('~3 años');
    expect(petAgeLabel(16, 'MONTH')).toBe('~1 año 4 meses');
    expect(petAgeLabel(10, 'MONTH')).not.toMatch(/aprox/i);
  });

  // audit-fixes CLIENTES-08: «Edad aproximada: 3 años» is stored as January 1
  // of (year − 3) with YEAR precision; the label must stay in whole years
  // («~3 años»), never «~3 años 11 meses» in December.
  it.each([
    [12, '~1 año'],
    [16, '~1 año'],
    [36, '~3 años'],
    [47, '~3 años'],
    [180, '~15 años'],
  ])('YEAR precision: %i months → «%s» (whole years only)', (months, label) => {
    expect(petAgeLabel(months, 'YEAR')).toBe(label);
  });

  it('YEAR precision under one year is «menos de 1 año» (no months, no «~»)', () => {
    expect(petAgeLabel(0, 'YEAR')).toBe('menos de 1 año');
    expect(petAgeLabel(11, 'YEAR')).toBe('menos de 1 año');
  });

  it('never prefixes «menos de 1 mes»', () => {
    expect(petAgeLabel(0, 'MONTH')).toBe('menos de 1 mes');
    expect(petAgeLabel(0, 'EXACT')).toBe('menos de 1 mes');
  });
});

describe('derivePetAge', () => {
  it('is null/null without a birth date', () => {
    expect(derivePetAge(null, null, '2026-11-23')).toEqual({
      ageMonths: null,
      ageLabel: null,
    });
  });

  it.each([
    // [birthDate, today, months]
    ['2026-11-23', '2026-11-23', 0],
    ['2026-10-24', '2026-11-23', 0],
    ['2026-10-23', '2026-11-23', 1],
    ['2026-01-01', '2026-11-23', 10],
    ['2025-11-23', '2026-11-23', 12],
    ['2025-11-24', '2026-11-23', 11],
    ['2024-03-15', '2026-11-23', 32],
    ['2024-03-31', '2024-04-30', 0],
    ['2020-02-29', '2026-02-28', 71],
  ])('%s on %s is %i whole months', (birth, today, months) => {
    expect(derivePetAge(birth, 'EXACT', today).ageMonths).toBe(months);
  });

  it('combines months and label with the precision prefix', () => {
    expect(derivePetAge('2026-01-01', 'MONTH', '2026-11-23')).toEqual({
      ageMonths: 10,
      ageLabel: '~10 meses',
    });
    expect(derivePetAge('2024-03-15', 'EXACT', '2026-11-23')).toEqual({
      ageMonths: 32,
      ageLabel: '2 años 8 meses',
    });
  });

  it('clamps a date later than today to 0 months instead of a negative age', () => {
    expect(derivePetAge('2026-12-01', 'EXACT', '2026-11-23').ageMonths).toBe(0);
  });
});

describe('approxAgeToBirth (contract §1.2 table)', () => {
  const today = '2026-11-23';

  it('{ months: 10 } → first day of (today − 10 months), MONTH', () => {
    expect(approxAgeToBirth({ months: 10 }, today)).toEqual({
      birthDate: '2026-01-01',
      birthDatePrecision: 'MONTH',
    });
  });

  it('{ years: 3 } → January 1 of (current year − 3), YEAR', () => {
    expect(approxAgeToBirth({ years: 3 }, today)).toEqual({
      birthDate: '2023-01-01',
      birthDatePrecision: 'YEAR',
    });
  });

  it('{ years: 1, months: 4 } → first day of (today − 16 months), MONTH', () => {
    expect(approxAgeToBirth({ years: 1, months: 4 }, today)).toEqual({
      birthDate: '2025-07-01',
      birthDatePrecision: 'MONTH',
    });
  });

  it('crosses the year boundary going back', () => {
    expect(approxAgeToBirth({ months: 11 }, '2026-03-10')).toEqual({
      birthDate: '2025-04-01',
      birthDatePrecision: 'MONTH',
    });
    expect(approxAgeToBirth({ months: 2 }, '2026-01-31')).toEqual({
      birthDate: '2025-11-01',
      birthDatePrecision: 'MONTH',
    });
  });

  it('{ months: 0 } is the first day of the current month', () => {
    expect(approxAgeToBirth({ months: 0 }, today)).toEqual({
      birthDate: '2026-11-01',
      birthDatePrecision: 'MONTH',
    });
  });

  it('{ years: 0 } is January 1 of the current year (YEAR)', () => {
    expect(approxAgeToBirth({ years: 0 }, today)).toEqual({
      birthDate: '2026-01-01',
      birthDatePrecision: 'YEAR',
    });
  });

  it('CLIENTES-08: { years: 3 } entered in December reads «~3 años»', () => {
    const y = approxAgeToBirth({ years: 3 }, '2026-12-05');
    expect(
      derivePetAge(y.birthDate, y.birthDatePrecision, '2026-12-05'),
    ).toEqual({ ageMonths: 47, ageLabel: '~3 años' });
  });

  it('round-trips: the converted date yields the age that was asked for', () => {
    const b = approxAgeToBirth({ years: 1, months: 4 }, today);
    expect(derivePetAge(b.birthDate, b.birthDatePrecision, today)).toEqual({
      ageMonths: 16,
      ageLabel: '~1 año 4 meses',
    });
    const m = approxAgeToBirth({ months: 10 }, today);
    expect(
      derivePetAge(m.birthDate, m.birthDatePrecision, today).ageLabel,
    ).toBe('~10 meses');
  });
});

describe('isRealIsoDate', () => {
  it.each([
    ['2024-03-15', true],
    ['2024-02-29', true],
    ['2023-02-29', false],
    ['2024-13-01', false],
    ['2024-00-10', false],
    ['2024-3-5', false],
    ['2024-03-15T00:00:00Z', false],
    ['', false],
    ['hoy', false],
  ])('%s → %s', (value, ok) => {
    expect(isRealIsoDate(value)).toBe(ok);
  });
});
