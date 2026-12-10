import {
  formatTicketMethod,
  formatTicketQuantity,
  perUnitSuffix,
  ticketLineGrossCents,
  ticketLineVariant,
  softBreakLongTokens,
} from './ticket-format';

describe('ticket-format', () => {
  describe('formatTicketQuantity', () => {
    it.each([
      [1, '1'],
      [12, '12'],
      [2.5, '2.5'],
      [1.5, '1.5'],
      [0.25, '0.25'],
    ])('prints %p as %p', (quantity, expected) => {
      expect(formatTicketQuantity(quantity)).toBe(expected);
    });

    // bulk-selling / T2 (S6) — by-weight lines are grams with scale 1000.
    it.each([
      [400, 'kg', '0.400 kg'],
      [1250, 'l', '1.250 l'],
      [5, 'kg', '0.005 kg'],
      [12000, 'kg', '12.000 kg'],
    ])('prints %p g (scale 1000, %p) as %p', (quantity, unit, expected) => {
      expect(
        formatTicketQuantity(quantity, {
          quantityScale: 1000,
          displayUnit: unit,
        }),
      ).toBe(expected);
    });

    it('scale 1 (units, packs) keeps the plain integer', () => {
      expect(
        formatTicketQuantity(2, { quantityScale: 1, displayUnit: null }),
      ).toBe('2');
    });
  });

  describe('bulk line helpers (bulk-selling / T2)', () => {
    it('gross amount: round(price per kg × g / 1000) half-up; unit × qty at scale 1', () => {
      expect(ticketLineGrossCents(10000, 400, 1000)).toBe(4000);
      expect(ticketLineGrossCents(12345, 333, 1000)).toBe(4111);
      expect(ticketLineGrossCents(7000, 285, 1000)).toBe(1995);
      expect(ticketLineGrossCents(1000, 3, 1)).toBe(3000);
      expect(ticketLineGrossCents(1000, 3, undefined)).toBe(3000);
    });

    it('price suffix «/kg» only on by-weight lines', () => {
      expect(perUnitSuffix({ quantityScale: 1000, displayUnit: 'kg' })).toBe(
        '/kg',
      );
      expect(perUnitSuffix({ quantityScale: 1, displayUnit: 'kg' })).toBe('');
      expect(perUnitSuffix(undefined)).toBe('');
    });

    it('variant slot carries the presentation name', () => {
      expect(ticketLineVariant(null, 'Bolsa 400 g')).toBe('Bolsa 400 g');
      expect(ticketLineVariant('Pollo', 'Bolsa 400 g')).toBe(
        'Pollo · Bolsa 400 g',
      );
      expect(ticketLineVariant('Pollo', null)).toBe('Pollo');
      expect(ticketLineVariant(null, null)).toBeNull();
    });
  });

  describe('formatTicketMethod', () => {
    it('maps the base codes and leaves unknown ones as-is', () => {
      expect(formatTicketMethod('cash')).toBe('Efectivo');
      expect(formatTicketMethod('CARD')).toBe('Tarjeta');
      expect(formatTicketMethod('TRANSFER')).toBe('Transferencia');
      expect(formatTicketMethod('CRYPTO')).toBe('CRYPTO');
    });

    it('labels the D31 vales and otro methods (never the raw code)', () => {
      expect(formatTicketMethod('VOUCHER')).toBe('Vales');
      expect(formatTicketMethod('voucher')).toBe('Vales');
      expect(formatTicketMethod('OTHER')).toBe('Otro');
      expect(formatTicketMethod('other')).toBe('Otro');
    });

    // bot-sale-cancel / T4 follow-up D2 — the store credit tender.
    it('labels STORE_CREDIT «Saldo a favor» (never the raw code)', () => {
      expect(formatTicketMethod('STORE_CREDIT')).toBe('Saldo a favor');
      expect(formatTicketMethod('store_credit')).toBe('Saldo a favor');
    });
  });

  describe('softBreakLongTokens', () => {
    it('leaves ordinary names (words under 18 chars) untouched', () => {
      const name =
        'Croquetas Premium Adulto Raza Grande Pollo y Arroz Hipoalergénico';

      expect(softBreakLongTokens(name)).toBe(name);
    });

    it('adds invisible break points inside a long unbroken token', () => {
      const token = 'X'.repeat(50);
      const result = softBreakLongTokens(`Caja ${token}`);

      expect(result).toContain('\u00AD');
      expect(result.replace(/\u00AD/g, '')).toBe(`Caja ${token}`);
      for (const part of result.split(/[\s\u00AD]/)) {
        expect(part.length).toBeLessThanOrEqual(12);
      }
    });
  });
});
