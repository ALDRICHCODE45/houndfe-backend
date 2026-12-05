/**
 * audit COT-04 — a date-only expiry («válida hasta el 20 de diciembre») means
 * the END of that day in the sucursal time zone, so the system, the editor
 * and the PDF agree on the same local day.
 */
import { resolveQuotationExpiry } from './quotation-expiry';

describe('resolveQuotationExpiry (COT-04)', () => {
  it('maps a date-only value to 23:59:59.999 of that day in America/Mexico_City', () => {
    expect(resolveQuotationExpiry('2026-12-20').toISOString()).toBe(
      '2026-12-21T05:59:59.999Z',
    );
  });

  it('keeps a full instant exactly as sent', () => {
    expect(
      resolveQuotationExpiry('2026-12-21T05:59:59.999Z').toISOString(),
    ).toBe('2026-12-21T05:59:59.999Z');
    expect(
      resolveQuotationExpiry('2026-12-20T00:00:00.000Z').toISOString(),
    ).toBe('2026-12-20T00:00:00.000Z');
  });

  it('honours another zone when given', () => {
    expect(resolveQuotationExpiry('2026-07-01', 'UTC').toISOString()).toBe(
      '2026-07-01T23:59:59.999Z',
    );
  });
});
