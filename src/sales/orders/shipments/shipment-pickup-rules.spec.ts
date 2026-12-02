/**
 * pos-orders-shipping / T6 (S7; contract §10.6) — the pickup rules of a
 * bought label: ONE function feeds both `POST /shipments/:id/pickup`
 * validation and the shipment view's `pickup.rules`.
 */
import type { PickupInfo } from '../../../shipping/pos-quotes/domain/pos-quote';
import {
  pickupRequestViolation,
  pickupRulesView,
  selectPickupOption,
  shipmentPickupRules,
  storedPickupInfo,
  type PickupOption,
} from './shipment-pickup-rules';

const LABEL_AT = new Date('2026-12-02T17:00:00.000Z'); // Wed 11:00 CDMX
/** EP audit — the documented pickup windows («Recolecciones»). */
const EP_WINDOWS = [
  { from: '11:00', to: '16:00' },
  { from: '12:00', to: '17:00' },
  { from: '13:00', to: '18:00' },
  { from: '14:00', to: '19:00' },
];
const EP_PICKUP: PickupInfo = {
  available: true,
  requiredAtPurchase: false,
  earliestDate: '2026-12-01',
  latestDate: '2026-12-04',
  weekdaysOnly: true,
  windows: [{ from: '11:00', to: '19:00' }],
};
const ep = (pickup: PickupInfo | null = EP_PICKUP): PickupOption => ({
  carrier: 'DHL',
  service: 'Económica',
  pickup,
});
const shipment = (
  partial: Partial<{
    provider: 'ENVIOS_PERROS' | 'SKYDROPX';
    carrier: string;
    service: string;
    purchasedAt: Date | null;
  }> = {},
) => ({
  provider: 'ENVIOS_PERROS' as 'ENVIOS_PERROS' | 'SKYDROPX',
  carrier: 'DHL',
  service: 'Económica',
  purchasedAt: LABEL_AT as Date | null,
  createdAt: LABEL_AT,
  ...partial,
});

describe('pickupRulesView (§10.6, shipment `pickup.rules`)', () => {
  it('Envíos Perros: recomputed from the label date (day after → +4 days, at most 3 days ahead), Mon–Fri, the 4 documented windows', () => {
    expect(pickupRulesView(shipment(), ep(), LABEL_AT)).toEqual({
      available: true,
      requiredAtPurchase: false,
      earliestDate: '2026-12-03',
      latestDate: '2026-12-05',
      weekdaysOnly: true,
      windows: EP_WINDOWS,
    });
  });

  it('J&T (no pickup at Envíos Perros, docs) without a stored option → available false', () => {
    expect(
      shipmentPickupRules(shipment({ carrier: 'J&T Express' }), null, LABEL_AT),
    ).toMatchObject({ available: false, windows: null });
  });

  it('a later label date shifts the window; the earliest day is never before today', () => {
    const labelAt = new Date('2026-12-04T23:00:00.000Z'); // Fri 17:00 CDMX
    expect(
      pickupRulesView(shipment({ purchasedAt: labelAt }), ep(), labelAt),
    ).toMatchObject({ earliestDate: '2026-12-05', latestDate: '2026-12-07' });
    expect(
      pickupRulesView(
        shipment({ purchasedAt: labelAt }),
        ep(),
        new Date('2026-12-07T18:00:00.000Z'),
      ),
    ).toMatchObject({ earliestDate: '2026-12-07', latestDate: '2026-12-08' });
  });

  it('Estafeta (no pickup at Envíos Perros) → available false, no dates / windows', () => {
    expect(
      pickupRulesView(
        shipment({ carrier: 'Estafeta' }),
        {
          carrier: 'Estafeta',
          service: 'Económica',
          pickup: {
            available: false,
            requiredAtPurchase: false,
            earliestDate: null,
            latestDate: null,
            weekdaysOnly: null,
            windows: null,
          },
        },
        LABEL_AT,
      ),
    ).toEqual({
      available: false,
      requiredAtPurchase: false,
      earliestDate: null,
      latestDate: null,
      weekdaysOnly: null,
      windows: null,
    });
  });

  it('«Económica con Recolección» (pickup only at purchase) → requiredAtPurchase, not available afterwards', () => {
    expect(
      pickupRulesView(
        shipment({ carrier: 'PaqueteExpress' }),
        {
          carrier: 'PaqueteExpress',
          service: 'Económica con Recolección',
          pickup: { ...EP_PICKUP, requiredAtPurchase: true },
        },
        LABEL_AT,
      ),
    ).toEqual({
      available: false,
      requiredAtPurchase: true,
      earliestDate: null,
      latestDate: null,
      weekdaysOnly: null,
      windows: null,
    });
  });

  it('Skydropx: availability from the option; only today as the local earliest day, the rest unknown (null)', () => {
    expect(
      pickupRulesView(
        shipment({ provider: 'SKYDROPX' }),
        ep({
          available: true,
          requiredAtPurchase: false,
          earliestDate: null,
          latestDate: null,
          weekdaysOnly: null,
          windows: null,
        }),
        new Date('2026-12-03T18:00:00.000Z'),
      ),
    ).toEqual({
      available: true,
      requiredAtPurchase: false,
      earliestDate: '2026-12-03',
      latestDate: null,
      weekdaysOnly: null,
      windows: null,
    });
  });

  it('no option / an option without pickup info → null', () => {
    expect(pickupRulesView(shipment(), null, LABEL_AT)).toBeNull();
    expect(pickupRulesView(shipment(), ep(null), LABEL_AT)).toBeNull();
  });
});

describe('the view rules are exactly what the pickup validator accepts', () => {
  const now = new Date('2026-12-02T18:00:00.000Z');
  const rules = shipmentPickupRules(shipment(), ep(), now);
  const view = pickupRulesView(shipment(), ep(), now)!;

  it('shares the object with the validator', () => {
    expect(view).toEqual({
      available: rules.available,
      requiredAtPurchase: rules.requiredAtPurchase,
      earliestDate: rules.earliestDate,
      latestDate: rules.latestDate,
      weekdaysOnly: rules.weekdaysOnly,
      windows: rules.windows,
    });
  });

  it('a weekday inside [earliestDate, latestDate] and inside a window → accepted', () => {
    expect(
      pickupRequestViolation(rules, {
        date: view.earliestDate!,
        windowFrom: view.windows![0].from,
        windowTo: view.windows![0].to,
      }),
    ).toBeNull();
    expect(
      pickupRequestViolation(rules, {
        date: '2026-12-04',
        windowFrom: null,
        windowTo: null,
      }),
    ).toBeNull();
  });

  it.each([
    ['the day before earliestDate', '2026-12-02', null, null],
    ['the day after latestDate', '2026-12-07', null, null],
    ['a weekend day inside the range', '2026-12-05', null, null],
    ['a window outside', '2026-12-03', '09:00', null],
    // EP audit: the pickup falls in ONE documented window, never 11–19.
    ['a range spanning two windows', '2026-12-03', '11:00', '19:00'],
  ])('%s → PICKUP_DATE_OUT_OF_RANGE', (_label, date, windowFrom, windowTo) => {
    expect(pickupRequestViolation(rules, { date, windowFrom, windowTo })).toBe(
      'PICKUP_DATE_OUT_OF_RANGE',
    );
  });

  it('not available → PICKUP_NOT_AVAILABLE', () => {
    const none = shipmentPickupRules(
      shipment(),
      ep({ ...EP_PICKUP, available: false }),
      now,
    );
    expect(
      pickupRequestViolation(none, {
        date: '2026-12-03',
        windowFrom: null,
        windowTo: null,
      }),
    ).toBe('PICKUP_NOT_AVAILABLE');
  });
});

describe('selectPickupOption / storedPickupInfo', () => {
  const options = [
    { optionId: 'opt_1', carrier: 'Estafeta', service: 'Express' },
    {
      optionId: 'opt_2',
      carrier: 'DHL',
      service: 'Economica',
      pickup: { ...EP_PICKUP, extra: 'ignored' },
    },
  ];

  it('the selected option when it is the bought service (accents / case ignored)', () => {
    expect(selectPickupOption(options, 'opt_2', shipment())).toEqual({
      carrier: 'DHL',
      service: 'Economica',
      pickup: EP_PICKUP,
    });
  });

  it('null when nothing is selected, the selection is another service or the JSON is not a list', () => {
    expect(selectPickupOption(options, null, shipment())).toBeNull();
    expect(selectPickupOption(options, 'opt_1', shipment())).toBeNull();
    expect(selectPickupOption(null, 'opt_2', shipment())).toBeNull();
  });

  it('storedPickupInfo keeps the §10.6 fields only; null for anything else', () => {
    expect(storedPickupInfo({ ...EP_PICKUP, extra: 1 })).toEqual(EP_PICKUP);
    expect(storedPickupInfo(null)).toBeNull();
    expect(storedPickupInfo('x')).toBeNull();
    expect(storedPickupInfo({ requiredAtPurchase: false })).toBeNull();
  });
});

describe('an inverted range is never shown (verify 9dcd10f6 / D4)', () => {
  // Label Wed 2026-12-02; on Tue 2026-12-08 the label window (+4 days →
  // 2026-12-06) is behind today: earliest (today) > latest.
  const LATE = new Date('2026-12-08T17:00:00.000Z');

  it('latestDate < earliestDate → available:false, dates and windows null', () => {
    const rules = shipmentPickupRules(shipment(), ep(), LATE);
    expect(rules).toMatchObject({
      available: false,
      earliestDate: null,
      latestDate: null,
      weekdaysOnly: null,
      windows: null,
    });
    expect(pickupRulesView(shipment(), ep(), LATE)).toMatchObject({
      available: false,
      earliestDate: null,
      latestDate: null,
      windows: null,
    });
  });

  it('the validator still refuses any date that day', () => {
    const rules = shipmentPickupRules(shipment(), ep(), LATE);
    for (const date of ['2026-12-06', '2026-12-08', '2026-12-09']) {
      expect(
        pickupRequestViolation(rules, {
          date,
          windowFrom: '12:00',
          windowTo: null,
        }),
      ).not.toBeNull();
    }
  });
});
