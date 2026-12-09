/**
 * bulk-selling / T1 (S1, S3, S6) — pure helpers for bulk («granel») products:
 * integer base units (grams / millilitres) with `quantityScale` 1000.
 */
import {
  BULK_SCALE,
  BulkQuantityError,
  displayUnitFor,
  gramsForAmount,
  isBulkUnit,
  lineTotal,
  parseKg,
  quantityDisplay,
  shortageDisplayFields,
  toDisplay,
} from './bulk-quantity';

describe('bulk-quantity helpers', () => {
  describe('toDisplay', () => {
    it.each([
      [400, 1000, '0.400'],
      [0, 1000, '0.000'],
      [1, 1000, '0.001'],
      [1000, 1000, '1.000'],
      [12345, 1000, '12.345'],
      [2147483647, 1000, '2147483.647'],
      [-400, 1000, '-0.400'],
      [-1500, 1000, '-1.500'],
    ])('renders %d at scale %d as %s', (qty, scale, expected) => {
      expect(toDisplay(qty, scale)).toBe(expected);
    });

    it('keeps integer products as the plain integer (scale 1)', () => {
      expect(toDisplay(7, 1)).toBe('7');
      expect(toDisplay(0, 1)).toBe('0');
      expect(toDisplay(-3, 1)).toBe('-3');
    });

    it('rejects a non-integer quantity or an unknown scale', () => {
      expect(() => toDisplay(1.5, 1000)).toThrow(RangeError);
      expect(() => toDisplay(1, 10)).toThrow(RangeError);
    });
  });

  describe('parseKg', () => {
    it.each([
      ['0.4', 400],
      ['0.400', 400],
      ['1', 1000],
      ['1.5', 1500],
      ['0.001', 1],
      ['12.345', 12345],
      ['0', 0],
      ['2147483.647', 2147483647],
    ])('parses %s as %d base units', (value, expected) => {
      expect(parseKg(value)).toBe(expected);
    });

    it('rejects more than three decimals', () => {
      expect(() => parseKg('0.0001')).toThrow(BulkQuantityError);
      try {
        parseKg('1.2345');
      } catch (error) {
        expect((error as BulkQuantityError).code).toBe('TOO_MANY_DECIMALS');
      }
    });

    it.each(['', ' 1', '-1', '.4', '1.', '01', 'abc', '1e3', '1,5', '+1'])(
      'rejects malformed %p',
      (value) => {
        expect(() => parseKg(value)).toThrow(BulkQuantityError);
      },
    );

    it('rejects values beyond the integer column range', () => {
      expect(() => parseKg('2147483.648')).toThrow(BulkQuantityError);
    });
  });

  describe('lineTotal (half-up)', () => {
    it.each([
      // price per kg cents, grams, total cents
      [8000, 400, 3200],
      [8000, 1000, 8000],
      [999, 1, 1], // 0.999 → 1
      [499, 1, 0], // 0.499 → 0
      [500, 1, 1], // 0.5 → 1 (half-up)
      [12345, 333, 4111], // 4110.885 → 4111
      [0, 400, 0],
      [8000, 0, 0],
    ])('price %d × %d g = %d', (price, grams, expected) => {
      expect(lineTotal(price, grams)).toBe(expected);
    });

    it('is exact for large values (no float drift)', () => {
      expect(lineTotal(999_999_999, 2_000_000_000)).toBe(1_999_999_998_000_000);
    });

    it('rejects negative or fractional inputs', () => {
      expect(() => lineTotal(-1, 1)).toThrow(RangeError);
      expect(() => lineTotal(1, 1.5)).toThrow(RangeError);
    });
  });

  describe('gramsForAmount (floor, never over-promise)', () => {
    it.each([
      [2000, 8000, 250], // $20 at $80/kg = 250 g
      [2000, 7000, 285], // 285.71 → 285
      [100, 8000, 12], // 12.5 → 12
      [8000, 8000, 1000],
      [0, 8000, 0],
    ])('%d cents at %d/kg = %d g', (cents, price, expected) => {
      expect(gramsForAmount(cents, price)).toBe(expected);
    });

    it('the resulting line total never exceeds the amount asked', () => {
      for (const [cents, price] of [
        [2000, 7000],
        [1999, 333],
        [5, 12345],
      ]) {
        const grams = gramsForAmount(cents, price);
        expect(lineTotal(price, grams)).toBeLessThanOrEqual(cents);
      }
    });

    it('rejects a non-positive price per kg', () => {
      expect(() => gramsForAmount(2000, 0)).toThrow(RangeError);
      expect(() => gramsForAmount(2000, -5)).toThrow(RangeError);
    });
  });

  describe('units and display fields', () => {
    it('only KILOGRAMO and LITRO can be sold in bulk', () => {
      expect(isBulkUnit('KILOGRAMO')).toBe(true);
      expect(isBulkUnit('LITRO')).toBe(true);
      for (const unit of ['GRAMO', 'UNIDAD', 'METRO', 'CAJA']) {
        expect(isBulkUnit(unit)).toBe(false);
      }
    });

    it('displayUnit is kg / l for bulk products and null otherwise', () => {
      expect(displayUnitFor('KILOGRAMO', true)).toBe('kg');
      expect(displayUnitFor('LITRO', true)).toBe('l');
      expect(displayUnitFor('KILOGRAMO', false)).toBeNull();
      expect(displayUnitFor('UNIDAD', false)).toBeNull();
    });

    it('quantityDisplay defaults to the integer when the scale is missing', () => {
      expect(quantityDisplay(5, undefined)).toBe('5');
      expect(quantityDisplay(5, BULK_SCALE)).toBe('0.005');
    });
  });

  describe('shortageDisplayFields (bulk-procurement-read-gaps)', () => {
    it('reads kg / l at scale 1000 with 3 decimals', () => {
      expect(shortageDisplayFields('KILOGRAMO', 1000, 1250, 250)).toEqual({
        quantityScale: 1000,
        displayUnit: 'kg',
        requiredDisplay: '1.250',
        availableDisplay: '0.250',
      });
      expect(shortageDisplayFields('LITRO', 1000, 500, 0)).toEqual({
        quantityScale: 1000,
        displayUnit: 'l',
        requiredDisplay: '0.500',
        availableDisplay: '0.000',
      });
    });
    it('keeps integer products as scale 1, no unit, plain integers', () => {
      expect(shortageDisplayFields('KILOGRAMO', 1, 5, 1)).toEqual({
        quantityScale: 1,
        displayUnit: null,
        requiredDisplay: '5',
        availableDisplay: '1',
      });
      expect(shortageDisplayFields('UNIDAD', 1, 3, 0)).toEqual({
        quantityScale: 1,
        displayUnit: null,
        requiredDisplay: '3',
        availableDisplay: '0',
      });
    });
  });
});
