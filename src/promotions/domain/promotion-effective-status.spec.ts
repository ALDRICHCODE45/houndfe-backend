import { derivePromotionEffectiveStatus } from './promotion-effective-status';
import { Promotion, type PromotionProps } from './promotion.entity';

// Business-day boundaries as persisted for America/Mexico_City (UTC-6):
// window "2026-12-01 .. 2026-12-25" → 06:00Z start, 05:59:59.999Z end.
const START = new Date('2026-12-01T06:00:00.000Z');
const END = new Date('2026-12-26T05:59:59.999Z');

function facts(
  overrides: Partial<{
    manuallyEnded: boolean;
    startDate: Date | null;
    endDate: Date | null;
  }> = {},
) {
  return { manuallyEnded: false, startDate: START, endDate: END, ...overrides };
}

describe('derivePromotionEffectiveStatus', () => {
  it.each([
    ['one ms before local start', new Date(START.getTime() - 1), 'SCHEDULED'],
    ['exactly at local start', START, 'ACTIVE'],
    ['inside the window', new Date('2026-12-04T18:00:00.000Z'), 'ACTIVE'],
    ['exactly at local end-of-day', END, 'ACTIVE'],
    ['one ms after local end-of-day', new Date(END.getTime() + 1), 'ENDED'],
  ])('%s → %s', (_label, now, expected) => {
    expect(derivePromotionEffectiveStatus(facts(), now)).toBe(expected);
  });

  it('open bounds are always ACTIVE', () => {
    expect(
      derivePromotionEffectiveStatus(
        facts({ startDate: null, endDate: null }),
        new Date('2030-01-01T00:00:00.000Z'),
      ),
    ).toBe('ACTIVE');
  });

  it('manuallyEnded wins over every date window', () => {
    for (const now of [
      new Date(START.getTime() - 1),
      START,
      END,
      new Date(END.getTime() + 1),
    ]) {
      expect(
        derivePromotionEffectiveStatus(facts({ manuallyEnded: true }), now),
      ).toBe('ENDED');
    }
  });
});

describe('Promotion entity uses the shared rule (stale persisted status)', () => {
  function hydrate(overrides: Partial<PromotionProps>): Promotion {
    return Promotion.fromPersistence({
      id: 'p',
      title: 'P',
      type: 'ORDER_DISCOUNT',
      method: 'AUTOMATIC',
      status: 'ACTIVE',
      manuallyEnded: false,
      startDate: START,
      endDate: END,
      customerScope: 'ALL',
      discountType: 'PERCENTAGE',
      discountValue: 10,
      minPurchaseAmountCents: null,
      appliesTo: null,
      buyQuantity: null,
      getQuantity: null,
      getDiscountPercent: null,
      buyTargetType: null,
      getTargetType: null,
      createdAt: new Date('2026-11-01T00:00:00.000Z'),
      updatedAt: new Date('2026-11-01T00:00:00.000Z'),
      targetItems: [],
      customers: [],
      priceLists: [],
      daysOfWeek: [],
      ...overrides,
    });
  }

  const TODAY = new Date('2026-12-04T18:00:00.000Z');

  it('stored SCHEDULED inside its window reads ACTIVE in the API response', () => {
    const promo = hydrate({ status: 'SCHEDULED' });
    expect(promo.getEffectiveStatus(TODAY)).toBe('ACTIVE');
    expect(promo.toResponse(TODAY).status).toBe('ACTIVE');
  });

  it('stored ACTIVE past its endDate reads ENDED in the API response', () => {
    const promo = hydrate({
      status: 'ACTIVE',
      startDate: new Date('2026-11-01T06:00:00.000Z'),
      endDate: new Date('2026-11-26T05:59:59.999Z'),
    });
    expect(promo.toResponse(TODAY).status).toBe('ENDED');
  });

  it('stored ENDED without the manual flag follows the dates', () => {
    expect(hydrate({ status: 'ENDED' }).toResponse(TODAY).status).toBe(
      'ACTIVE',
    );
  });

  it('agrees with derivePromotionEffectiveStatus for every stored status', () => {
    for (const status of ['ACTIVE', 'SCHEDULED', 'ENDED'] as const) {
      for (const manuallyEnded of [true, false]) {
        const promo = hydrate({ status, manuallyEnded });
        expect(promo.getEffectiveStatus(TODAY)).toBe(
          derivePromotionEffectiveStatus(
            { manuallyEnded, startDate: START, endDate: END },
            TODAY,
          ),
        );
      }
    }
  });

  it('recomputeStatus() writes the shared rule into the compatibility column', () => {
    const promo = hydrate({ status: 'SCHEDULED' });
    promo.recomputeStatus(TODAY);
    expect(promo.status).toBe('ACTIVE');
  });
});
