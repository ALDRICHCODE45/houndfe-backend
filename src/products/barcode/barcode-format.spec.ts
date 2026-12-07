/**
 * barcode-assignment / T1 (S2) — the accepted barcode formats of
 * PATCH /products/:id[/variants/:variantId]/barcode.
 *
 *  - Surrounding whitespace is trimmed.
 *  - Digits only, length 8 / 12 / 13 / 14 → EAN-8 / UPC-A / EAN-13 / GTIN-14,
 *    the GS1 check digit must match.
 *  - Anything else made of printable ASCII (0x20–0x7E, Code128 style),
 *    1..48 characters → `FREE` («libre»), including digit strings of other
 *    lengths (internal codes).
 *  - Control characters, non-ASCII, empty and > 48 characters are rejected.
 */
import {
  BARCODE_MAX_LENGTH,
  barcodeLockKey,
  barcodeTwins,
  parseBarcode,
} from './barcode-format';

describe('parseBarcode', () => {
  it.each([
    ['96385074', 'EAN_8'],
    ['036000291452', 'UPC_A'],
    ['4006381333931', 'EAN_13'],
    ['0012345678905', 'EAN_13'],
    ['10012345678902', 'GTIN_14'],
  ])('accepts %s as %s (valid check digit)', (code, format) => {
    expect(parseBarcode(code)).toEqual({ ok: true, value: code, format });
  });

  it.each([
    ['96385075'],
    ['036000291453'],
    ['4006381333932'],
    ['10012345678903'],
    ['7501234567890'],
  ])('rejects %s: wrong GS1 check digit', (code) => {
    expect(parseBarcode(code)).toEqual({ ok: false, reason: 'CHECKSUM' });
  });

  it('trims surrounding whitespace (spaces, tabs, new lines)', () => {
    expect(parseBarcode(' \t4006381333931\n ')).toEqual({
      ok: true,
      value: '4006381333931',
      format: 'EAN_13',
    });
    expect(parseBarcode('  ABC-123  ')).toEqual({
      ok: true,
      value: 'ABC-123',
      format: 'FREE',
    });
  });

  it.each([
    ['ABC-123'],
    ['CROQ 01/A'],
    ['1234'],
    ['123456789'],
    ['x'],
    ['~!@#$%^&*()_+{}|:"<>?'],
  ])('accepts %s as FREE (printable ASCII, Code128 style)', (code) => {
    expect(parseBarcode(code)).toEqual({ ok: true, value: code, format: 'FREE' });
  });

  it('accepts exactly 48 characters and rejects 49', () => {
    expect(BARCODE_MAX_LENGTH).toBe(48);
    expect(parseBarcode('A'.repeat(48))).toEqual({
      ok: true,
      value: 'A'.repeat(48),
      format: 'FREE',
    });
    expect(parseBarcode('A'.repeat(49))).toEqual({
      ok: false,
      reason: 'TOO_LONG',
    });
  });

  it.each([[''], ['   '], ['\t\n']])('rejects %j as EMPTY', (code) => {
    expect(parseBarcode(code)).toEqual({ ok: false, reason: 'EMPTY' });
  });

  it.each([['AB\tC'], ['AB\nC'], ['AB\u0000C'], ['AB\u007fC'], ['AB\u001bC']])(
    'rejects internal control characters (%j)',
    (code) => {
      expect(parseBarcode(code)).toEqual({
        ok: false,
        reason: 'CONTROL_CHARACTER',
      });
    },
  );

  it.each([['CAFÉ-1'], ['ñ123'], ['12 34'], ['😀']])(
    'rejects non-ASCII (%j)',
    (code) => {
      expect(parseBarcode(code)).toEqual({ ok: false, reason: 'NON_ASCII' });
    },
  );
});

describe('barcodeTwins / barcodeLockKey (UPC-A ↔ EAN-13, as GET /search exact)', () => {
  it('a 12-digit UPC-A and its 13-digit EAN-13 (one leading zero) are twins', () => {
    expect(barcodeTwins('036000291452')).toEqual([
      '036000291452',
      '0036000291452',
    ]);
    expect(barcodeTwins('0036000291452')).toEqual([
      '0036000291452',
      '036000291452',
    ]);
    expect(barcodeTwins('4006381333931')).toEqual(['4006381333931']);
    expect(barcodeTwins('ABC')).toEqual(['ABC']);
  });

  it('twins share one lock key; different codes do not', () => {
    expect(barcodeLockKey('t1', '036000291452')).toBe(
      barcodeLockKey('t1', '0036000291452'),
    );
    expect(barcodeLockKey('t1', 'ABC')).not.toBe(barcodeLockKey('t1', 'ABD'));
    expect(barcodeLockKey('t1', 'ABC')).not.toBe(barcodeLockKey('t2', 'ABC'));
  });
});
