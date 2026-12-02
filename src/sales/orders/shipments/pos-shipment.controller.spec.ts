/**
 * pos-orders-shipping / T4 verify D3 — the PDF `Content-Disposition` never
 * carries a quote, CR/LF or any byte outside `[A-Za-z0-9_.-]`, whatever the
 * service hands over (defense in depth over `safeNamePart`).
 */
import { pdfDisposition } from './pos-shipment.controller';

describe('pdfDisposition', () => {
  it('keeps a clean filename', () => {
    expect(pdfDisposition('guia-TN1-thermal_4x6.pdf')).toBe(
      'inline; filename="guia-TN1-thermal_4x6.pdf"',
    );
  });

  it('drops quotes, CR/LF, semicolons, spaces and slashes', () => {
    const header = pdfDisposition('guia-"x"\r\nSet-Cookie: a=1;/../b.pdf');
    expect(header).toBe('inline; filename="guia-xSet-Cookiea1..b.pdf"');
    expect(header).not.toMatch(/[\r\n]/);
    expect(header.match(/"/g)).toHaveLength(2);
  });

  it('an empty result falls back to documento.pdf', () => {
    expect(pdfDisposition('"\r\n')).toBe('inline; filename="documento.pdf"');
  });
});
