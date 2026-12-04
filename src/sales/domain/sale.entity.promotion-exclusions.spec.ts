/**
 * pos-manager-approval / T2 (S4) — promotion exclusions on the Sale
 * aggregate. A veto (`vetoedPromotionIds`) may carry who excluded it, why and
 * when, plus the promotion title/scope for the draft banner («Quitaste
 * "Regalo de bienvenida"…» with undo). Legacy and quotation-sourced vetoes
 * carry no actor/reason. DRAFT responses list them as `excludedPromotions`.
 */
import { Sale } from './sale.entity';

const at = new Date('2026-12-05T16:00:00.000Z');

function draft(): Sale {
  return Sale.create({ id: 'sale-1', userId: 'cashier' });
}

describe('Sale — promotion exclusions (T2)', () => {
  it('records the exclusion detail when a veto is added with one', () => {
    const sale = draft();
    sale.addVetoedPromotion('promo-1', {
      title: 'Regalo de bienvenida',
      scope: 'ORDER',
      excludedBy: { id: 'manager', name: 'Gerente' },
      reason: 'Cliente no aplica',
      excludedAt: at,
    });

    expect(sale.vetoedPromotionIds).toEqual(['promo-1']);
    expect(sale.promotionExclusions).toEqual([
      {
        promotionId: 'promo-1',
        title: 'Regalo de bienvenida',
        scope: 'ORDER',
        excludedBy: { id: 'manager', name: 'Gerente' },
        reason: 'Cliente no aplica',
        excludedAt: at,
      },
    ]);
  });

  it('a veto without detail (legacy / quotation-sourced) has null fields', () => {
    const sale = draft();
    sale.addVetoedPromotion('promo-q');
    expect(sale.promotionExclusions).toEqual([
      {
        promotionId: 'promo-q',
        title: null,
        scope: null,
        excludedBy: null,
        reason: null,
        excludedAt: null,
      },
    ]);
  });

  it('re-vetoing keeps the FIRST exclusion detail', () => {
    const sale = draft();
    sale.addVetoedPromotion('promo-1', {
      title: 'A',
      scope: 'LINE',
      excludedBy: { id: 'u1', name: 'Uno' },
      reason: 'primero',
      excludedAt: at,
    });
    sale.addVetoedPromotion('promo-1', {
      title: 'A',
      scope: 'LINE',
      excludedBy: { id: 'u2', name: 'Dos' },
      reason: 'segundo',
      excludedAt: new Date(),
    });
    expect(sale.promotionExclusions).toHaveLength(1);
    expect(sale.promotionExclusions[0].reason).toBe('primero');
  });

  it('removing the veto drops its detail (a later re-veto starts fresh)', () => {
    const sale = draft();
    sale.addVetoedPromotion('promo-1', {
      title: 'A',
      scope: 'LINE',
      excludedBy: { id: 'u1', name: 'Uno' },
      reason: 'primero',
      excludedAt: at,
    });
    sale.removeVetoedPromotion('promo-1');
    expect(sale.promotionExclusions).toEqual([]);
    sale.addVetoedPromotion('promo-1');
    expect(sale.promotionExclusions[0].reason).toBeNull();
  });

  it('hydrates exclusion details from persistence (only for vetoed ids)', () => {
    const sale = Sale.fromPersistence({
      id: 'sale-1',
      userId: 'cashier',
      status: 'DRAFT',
      items: [],
      createdAt: at,
      updatedAt: at,
      vetoedPromotionIds: ['promo-1', 'promo-2'],
      promotionExclusions: [
        {
          promotionId: 'promo-1',
          title: 'Regalo',
          scope: 'ORDER',
          excludedBy: { id: 'm', name: 'Gerente' },
          reason: 'motivo',
          excludedAt: at,
        },
        {
          promotionId: 'not-vetoed',
          title: 'X',
          scope: 'LINE',
          excludedBy: null,
          reason: null,
          excludedAt: at,
        },
      ],
    });
    expect(sale.promotionExclusions.map((e) => e.promotionId)).toEqual([
      'promo-1',
      'promo-2',
    ]);
    expect(sale.promotionExclusions[0].title).toBe('Regalo');
    expect(sale.promotionExclusions[1].title).toBeNull();
  });

  it('DRAFT toResponse lists excludedPromotions; confirmed sales do not', () => {
    const sale = draft();
    sale.addVetoedPromotion('promo-1', {
      title: '10% croquetas',
      scope: 'LINE',
      excludedBy: { id: 'm', name: 'Gerente' },
      reason: 'motivo',
      excludedAt: at,
    });
    expect(sale.toResponse().excludedPromotions).toEqual([
      {
        promotionId: 'promo-1',
        title: '10% croquetas',
        scope: 'LINE',
        excludedBy: { id: 'm', name: 'Gerente' },
        reason: 'motivo',
        excludedAt: at,
      },
    ]);
    expect(draft().toResponse().excludedPromotions).toEqual([]);

    const confirmed = Sale.fromPersistence({
      id: 'sale-2',
      userId: 'cashier',
      status: 'CONFIRMED',
      items: [],
      createdAt: at,
      updatedAt: at,
      vetoedPromotionIds: ['promo-1'],
    });
    expect(confirmed.toResponse()).not.toHaveProperty('excludedPromotions');
  });

  it('opting a vetoed MANUAL id back in also drops its detail', () => {
    const sale = draft();
    sale.addVetoedPromotion('promo-m', {
      title: 'M',
      scope: 'LINE',
      excludedBy: null,
      reason: null,
      excludedAt: at,
    });
    sale.optInManualPromotion('promo-m');
    expect(sale.promotionExclusions).toEqual([]);
  });
});
