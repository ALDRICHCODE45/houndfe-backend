import {
  toBackorderBot,
  type BackorderBotSource,
} from './backorder-bot.response';

const source = (
  over: Partial<BackorderBotSource> = {},
): BackorderBotSource => ({
  id: 'bo-1',
  folio: 'BO-000012',
  status: 'WAITING',
  productId: 'p-1',
  variantId: null,
  quantity: 2,
  referencePriceCents: 114900,
  currentPriceCents: null,
  finalPriceCents: null,
  scheduledAt: new Date('2026-11-20T15:00:00.000Z'),
  estimatedAt: new Date('2026-11-27T15:00:00.000Z'),
  estimatedArrivalDays: 7,
  reservedAt: null,
  reservedUntil: null,
  reminderAt: null,
  saleId: null,
  sourceDecisionId: 'dec-1',
  cancelledByKind: null,
  cancelReason: null,
  product: { name: 'Croquetas Adulto Raza Grande 18 kg' },
  variant: null,
  customer: { firstName: 'Rosa', phoneCountryCode: '52', phone: '5512348801' },
  tenant: { name: 'Centro' },
  ...over,
});

describe('toBackorderBot (§6.5)', () => {
  it('carries the customer phone (the checkout phone lock key), null when the customer has none', () => {
    expect(toBackorderBot(source(), 1)).toMatchObject({
      phoneCountryCode: '52',
      phone: '5512348801',
    });
    expect(
      toBackorderBot(
        source({
          customer: {
            firstName: 'Rosa',
            phoneCountryCode: null,
            phone: null,
          },
        }),
        1,
      ),
    ).toMatchObject({ phoneCountryCode: null, phone: null });
  });

  it('projects exactly the BackorderBot members, with ISO timestamps', () => {
    expect(toBackorderBot(source(), 3)).toEqual({
      id: 'bo-1',
      folio: 'BO-000012',
      status: 'WAITING',
      productId: 'p-1',
      productName: 'Croquetas Adulto Raza Grande 18 kg',
      variantId: null,
      variantName: null,
      quantity: 2,
      referencePriceCents: 114900,
      currentPriceCents: null,
      finalPriceCents: null,
      scheduledAt: '2026-11-20T15:00:00.000Z',
      estimatedAt: '2026-11-27T15:00:00.000Z',
      estimatedArrivalDays: 7,
      reservedAt: null,
      reservedUntil: null,
      reminderAt: null,
      queuePosition: 3,
      saleId: null,
      sourceDecisionId: 'dec-1',
      cancelledByKind: null,
      cancelReason: null,
      branchName: 'Centro',
      customerFirstName: 'Rosa',
      phoneCountryCode: '52',
      phone: '5512348801',
    });
  });

  it('carries the sourceDecisionId in every status (the bot reschedules with it after EXPIRED / CANCELLED)', () => {
    for (const status of [
      'WAITING',
      'RESERVED',
      'CONFIRMED',
      'EXPIRED',
      'CANCELLED',
    ] as const) {
      expect(
        toBackorderBot(source({ status, sourceDecisionId: 'dec-9' }), 1)
          .sourceDecisionId,
      ).toBe('dec-9');
    }
  });

  it('shows queuePosition only while WAITING', () => {
    expect(toBackorderBot(source({ status: 'WAITING' }), 1).queuePosition).toBe(
      1,
    );
    for (const status of [
      'RESERVED',
      'CONFIRMED',
      'EXPIRED',
      'CANCELLED',
    ] as const) {
      expect(toBackorderBot(source({ status }), 1).queuePosition).toBeNull();
    }
  });

  it('keeps null when no position was computed', () => {
    expect(toBackorderBot(source(), null).queuePosition).toBeNull();
  });

  it('carries the variant name and the cancellation members', () => {
    const bot = toBackorderBot(
      source({
        status: 'CANCELLED',
        variantId: 'v-1',
        variant: { name: '18 kg' },
        cancelledByKind: 'CUSTOMER',
        cancelReason: 'ya no lo necesito',
      }),
      null,
    );
    expect(bot).toMatchObject({
      variantId: 'v-1',
      variantName: '18 kg',
      cancelledByKind: 'CUSTOMER',
      cancelReason: 'ya no lo necesito',
    });
  });

  it('never exposes internal columns', () => {
    const keys = Object.keys(toBackorderBot(source(), 1));
    for (const internal of [
      'tenantId',
      'customerId',
      'idempotencyKey',
      'requestHash',
      'version',
      'etaStage',
      'reservationStage',
    ]) {
      expect(keys).not.toContain(internal);
    }
  });

  it('bulk-selling / T4 — a bulk product adds quantityScale / displayUnit / quantityDisplay; an ordinary one does not', () => {
    expect(
      toBackorderBot(
        source({
          quantity: 5500,
          product: {
            name: 'Croqueta granel',
            soldInBulk: true,
            quantityScale: 1000,
            unit: 'LITRO',
          },
        }),
        1,
      ),
    ).toMatchObject({
      quantity: 5500,
      quantityScale: 1000,
      displayUnit: 'l',
      quantityDisplay: '5.500',
    });
    const plain = toBackorderBot(
      source({
        product: {
          name: 'Collar',
          soldInBulk: false,
          quantityScale: 1,
          unit: 'UNIDAD',
        },
      }),
      1,
    );
    expect(plain).not.toHaveProperty('quantityScale');
    expect(plain).not.toHaveProperty('quantityDisplay');
    expect(plain).not.toHaveProperty('displayUnit');
  });
});
