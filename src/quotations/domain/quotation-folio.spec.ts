/**
 * global-search T1 (S5) — quotation folio format `C-YYYYMM-NNNNNN`.
 *
 * Mirrors the sale folio (`A-YYYYMM-000123`, PrismaSaleRepository
 * `allocateNextFolio`): the period is the UTC calendar month of the
 * creation instant and the number is a per-tenant, per-month sequence
 * zero-padded to six digits.
 */
import {
  QUOTATION_FOLIO_PREFIX,
  formatQuotationFolio,
  quotationFolioPeriod,
  quotationFolioSearchSuffix,
} from './quotation-folio';

describe('quotation folio', () => {
  it('formats C-YYYYMM-NNNNNN with a six-digit zero-padded number', () => {
    expect(QUOTATION_FOLIO_PREFIX).toBe('C');
    expect(formatQuotationFolio('202612', 45)).toBe('C-202612-000045');
    expect(formatQuotationFolio('202701', 1)).toBe('C-202701-000001');
  });

  it('never truncates a number past six digits', () => {
    expect(formatQuotationFolio('202612', 1_234_567)).toBe('C-202612-1234567');
  });

  it('rejects a non-positive or fractional sequence number', () => {
    expect(() => formatQuotationFolio('202612', 0)).toThrow();
    expect(() => formatQuotationFolio('202612', 1.5)).toThrow();
  });

  it('derives the period from the UTC month (same clock as sale folios)', () => {
    expect(quotationFolioPeriod(new Date('2026-12-04T10:00:00.000Z'))).toBe(
      '202612',
    );
    // 18:30 on Dec 31 in Mexico City is already January in UTC.
    expect(quotationFolioPeriod(new Date('2027-01-01T00:30:00.000Z'))).toBe(
      '202701',
    );
  });

  it('rolls over at the UTC month boundary', () => {
    expect(quotationFolioPeriod(new Date('2026-12-31T23:59:59.999Z'))).toBe(
      '202612',
    );
    expect(quotationFolioPeriod(new Date('2027-01-01T00:00:00.000Z'))).toBe(
      '202701',
    );
    expect(quotationFolioPeriod(new Date('2026-02-28T23:59:59.999Z'))).toBe(
      '202602',
    );
    expect(quotationFolioPeriod(new Date('2026-03-01T00:00:00.000Z'))).toBe(
      '202603',
    );
  });

  describe('search suffix (numeric-only query → sequence suffix)', () => {
    it('pads a purely numeric query to the six-digit sequence suffix', () => {
      expect(quotationFolioSearchSuffix('45')).toBe('000045');
      expect(quotationFolioSearchSuffix(' 000045 ')).toBe('000045');
    });

    it('strips extra leading zeros so 7+ digit queries still match', () => {
      expect(quotationFolioSearchSuffix('0000045')).toBe('000045');
      expect(quotationFolioSearchSuffix('0001234567')).toBe('1234567');
      expect(quotationFolioSearchSuffix('0')).toBe('000000');
    });

    it('returns null for any non-numeric query', () => {
      expect(quotationFolioSearchSuffix('C-202612-000045')).toBeNull();
      expect(quotationFolioSearchSuffix('María')).toBeNull();
      expect(quotationFolioSearchSuffix('')).toBeNull();
    });
  });
});
