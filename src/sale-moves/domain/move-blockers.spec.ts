import {
  closedTillTooOld,
  computeSaleBlockers,
  computeTargetBlockers,
  type SaleMoveFacts,
} from './move-blockers';

/** A fully paid, confirmed, counter sale with nothing attached. */
const movable = (over: Partial<SaleMoveFacts> = {}): SaleMoveFacts => ({
  status: 'CONFIRMED',
  alreadyMoved: false,
  invoiced: false,
  refundCount: 0,
  debtCents: 0,
  paymentStatus: 'PAID',
  laterPaymentCount: 0,
  storeCreditPaymentCount: 0,
  fulfillment: {
    fulfillmentMode: null,
    deliveryMethod: null,
    deliveryStatus: 'DELIVERED',
    stockMode: 'AT_SALE',
    paymentIntent: null,
    shippingApprovalId: null,
    shippingChargeCents: 0,
    shipmentCount: 0,
    routeStopCount: 0,
    driverCustodyCount: 0,
  },
  hasLots: false,
  hasBulk: false,
  backorderCount: 0,
  pendingReceiptCount: 0,
  pendingCancellationRequestCount: 0,
  canMoveInOrigin: true,
  ...over,
});
const codes = (facts: SaleMoveFacts) =>
  computeSaleBlockers(facts).map((b) => b.code);
const fulfillment = (over: Partial<SaleMoveFacts['fulfillment']>) =>
  movable({ fulfillment: { ...movable().fulfillment, ...over } });

describe('computeSaleBlockers (doc 79 §2)', () => {
  it('a fully paid counter sale has no blockers', () => {
    expect(computeSaleBlockers(movable())).toEqual([]);
  });

  it('every blocker carries its message in words', () => {
    const blockers = computeSaleBlockers(
      movable({ refundCount: 1, canMoveInOrigin: false }),
    );
    expect(blockers).toEqual([
      {
        code: 'HAS_REFUNDS',
        message: 'La venta tiene un reembolso registrado.',
      },
      {
        code: 'NO_PERMISSION',
        message: 'No tienes el permiso para mover ventas en esta sucursal.',
      },
    ]);
  });

  it.each([
    ['DRAFT', 'NOT_CONFIRMED'],
    ['CANCELED', 'CANCELED'],
    ['MOVED', 'ALREADY_MOVED'],
  ] as const)(
    'status %s → only %s (the other checks do not apply)',
    (status, code) => {
      // a draft has no payment: it would also look "not fully paid"
      expect(
        codes(movable({ status, paymentStatus: null, debtCents: 0 })),
      ).toEqual([code]);
    },
  );

  it('a SaleMove row means ALREADY_MOVED even before the status flips', () => {
    expect(codes(movable({ alreadyMoved: true }))).toEqual(['ALREADY_MOVED']);
  });

  it('status blockers still report the missing permission', () => {
    expect(
      codes(movable({ status: 'CANCELED', canMoveInOrigin: false })),
    ).toEqual(['CANCELED', 'NO_PERMISSION']);
  });

  it('INVOICED', () => {
    expect(codes(movable({ invoiced: true }))).toEqual(['INVOICED']);
  });

  it('HAS_REFUNDS', () => {
    expect(codes(movable({ refundCount: 2 }))).toEqual(['HAS_REFUNDS']);
  });

  it.each([
    [{ debtCents: 100, paymentStatus: 'PARTIAL' as const }],
    [{ debtCents: 500, paymentStatus: 'CREDIT' as const }],
    [{ debtCents: 0, paymentStatus: 'CREDIT' as const }],
    [{ debtCents: 1, paymentStatus: 'PAID' as const }],
    [{ debtCents: 0, paymentStatus: null }],
  ])('NOT_FULLY_PAID %j', (over) => {
    expect(codes(movable(over))).toEqual(['NOT_FULLY_PAID']);
  });

  it('HAS_LATER_PAYMENTS', () => {
    expect(codes(movable({ laterPaymentCount: 1 }))).toEqual([
      'HAS_LATER_PAYMENTS',
    ]);
  });

  it('STORE_CREDIT_PAID', () => {
    expect(codes(movable({ storeCreditPaymentCount: 1 }))).toEqual([
      'STORE_CREDIT_PAID',
    ]);
  });

  it.each([
    [{ fulfillmentMode: 'DELIVERY' as const }],
    [{ fulfillmentMode: 'PICKUP' as const }],
    [{ deliveryMethod: 'CARRIER' as const }],
    [{ deliveryMethod: 'OWN_ROUTE' as const }],
    [{ deliveryMethod: 'STORE_PICKUP' as const }],
    [{ deliveryStatus: 'PENDING' as const }],
    [{ deliveryStatus: 'SHIPPED' as const }],
    [{ stockMode: 'AT_DELIVERY' as const }],
    [{ paymentIntent: 'IN_STORE' as const }],
    [{ shippingApprovalId: 'appr-1' }],
    [{ shippingChargeCents: 9900 }],
    [{ shipmentCount: 1 }],
    [{ routeStopCount: 1 }],
    [{ driverCustodyCount: 1 }],
  ])('IN_FULFILLMENT %j', (over) => {
    expect(codes(fulfillment(over))).toEqual(['IN_FULFILLMENT']);
  });

  it('NOT_APPLICABLE delivery status alone does not block', () => {
    expect(codes(fulfillment({ deliveryStatus: 'NOT_APPLICABLE' }))).toEqual(
      [],
    );
  });

  it('HAS_LOTS / HAS_BULK', () => {
    expect(codes(movable({ hasLots: true }))).toEqual(['HAS_LOTS']);
    expect(codes(movable({ hasBulk: true }))).toEqual(['HAS_BULK']);
  });

  it('HAS_BACKORDERS', () => {
    expect(codes(movable({ backorderCount: 1 }))).toEqual(['HAS_BACKORDERS']);
  });

  it('PENDING_REQUESTS (receipts or bot cancellation requests)', () => {
    expect(codes(movable({ pendingReceiptCount: 1 }))).toEqual([
      'PENDING_REQUESTS',
    ]);
    expect(codes(movable({ pendingCancellationRequestCount: 1 }))).toEqual([
      'PENDING_REQUESTS',
    ]);
  });

  it('NO_PERMISSION in the origin', () => {
    expect(codes(movable({ canMoveInOrigin: false }))).toEqual([
      'NO_PERMISSION',
    ]);
  });

  it('reports every applicable blocker in the doc order', () => {
    expect(
      codes(
        movable({
          invoiced: true,
          refundCount: 1,
          debtCents: 10,
          paymentStatus: 'PARTIAL',
          laterPaymentCount: 1,
          storeCreditPaymentCount: 1,
          fulfillment: { ...movable().fulfillment, shipmentCount: 1 },
          hasLots: true,
          hasBulk: true,
          backorderCount: 1,
          pendingReceiptCount: 1,
          canMoveInOrigin: false,
        }),
      ),
    ).toEqual([
      'INVOICED',
      'HAS_REFUNDS',
      'NOT_FULLY_PAID',
      'HAS_LATER_PAYMENTS',
      'STORE_CREDIT_PAID',
      'IN_FULFILLMENT',
      'HAS_LOTS',
      'HAS_BULK',
      'HAS_BACKORDERS',
      'PENDING_REQUESTS',
      'NO_PERMISSION',
    ]);
  });
});

// move-sale / T4 (L23, owner 2026-12-14) — a closed / frozen origin till
// can be corrected only within the origin branch's limit (default 30 days
// after its cut; null = no limit).
describe('CLOSED_TILL_TOO_OLD (L23)', () => {
  const DAY = 86_400_000;
  const now = new Date('2026-12-14T18:00:00.000Z');
  const ago = (days: number) => new Date(now.getTime() - days * DAY);

  it('closedTillTooOld: older than the limit only; null limit or no closed till never', () => {
    expect(closedTillTooOld(ago(31), 30, now)).toBe(true);
    expect(closedTillTooOld(ago(30), 30, now)).toBe(false);
    expect(closedTillTooOld(ago(29), 30, now)).toBe(false);
    expect(
      closedTillTooOld(new Date(now.getTime() - 30 * DAY - 1), 30, now),
    ).toBe(true);
    expect(closedTillTooOld(ago(400), null, now)).toBe(false);
    expect(closedTillTooOld(null, 30, now)).toBe(false);
    expect(closedTillTooOld(ago(1), 0, now)).toBe(true);
  });

  it('blocks in words with the branch limit, after the other money checks and before NO_PERMISSION', () => {
    const blockers = computeSaleBlockers(
      movable({
        closedTillTooOldMaxDays: 30,
        pendingReceiptCount: 1,
        canMoveInOrigin: false,
      }),
    );
    expect(blockers.map((b) => b.code)).toEqual([
      'PENDING_REQUESTS',
      'CLOSED_TILL_TOO_OLD',
      'NO_PERMISSION',
    ]);
    expect(blockers[1].message).toContain('30 días');
  });

  it('a status blocker short-circuits it (a moved or cancelled sale is closed)', () => {
    expect(
      codes(movable({ status: 'MOVED', closedTillTooOldMaxDays: 30 })),
    ).toEqual(['ALREADY_MOVED']);
  });
});

describe('computeTargetBlockers (doc 79 §2)', () => {
  const ok = {
    originTenantId: 'centro',
    targetTenantId: 'norte',
    access: 'OK' as const,
    canMoveInTarget: true,
    writableTillCount: 1,
  };
  const codesOf = (over: Partial<typeof ok> | Record<string, unknown>) =>
    computeTargetBlockers({ ...ok, ...over }).map((b) => b.code);

  it('member, permission, active and an open till of mine → none', () => {
    expect(computeTargetBlockers(ok)).toEqual([]);
  });

  it('SAME_BRANCH short-circuits', () => {
    expect(codesOf({ targetTenantId: 'centro', access: 'OK' })).toEqual([
      'SAME_BRANCH',
    ]);
  });

  it('NOT_A_MEMBER short-circuits (nothing else is revealed)', () => {
    expect(
      codesOf({
        access: 'NOT_A_MEMBER',
        canMoveInTarget: false,
        writableTillCount: 0,
      }),
    ).toEqual(['NOT_A_MEMBER']);
  });

  it('TARGET_INACTIVE short-circuits', () => {
    expect(
      codesOf({ access: 'TARGET_INACTIVE', writableTillCount: 0 }),
    ).toEqual(['TARGET_INACTIVE']);
  });

  it('NO_PERMISSION there', () => {
    expect(codesOf({ canMoveInTarget: false })).toEqual(['NO_PERMISSION']);
  });

  it('NO_OPEN_TILL_AT_TARGET', () => {
    expect(computeTargetBlockers({ ...ok, writableTillCount: 0 })).toEqual([
      {
        code: 'NO_OPEN_TILL_AT_TARGET',
        message:
          'No tienes una caja abierta en esa sucursal: abre una para poder mover la venta ahí.',
      },
    ]);
  });

  it('both NO_PERMISSION and NO_OPEN_TILL_AT_TARGET', () => {
    expect(codesOf({ canMoveInTarget: false, writableTillCount: 0 })).toEqual([
      'NO_PERMISSION',
      'NO_OPEN_TILL_AT_TARGET',
    ]);
  });
});
