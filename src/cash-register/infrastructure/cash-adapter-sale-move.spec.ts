/**
 * move-sale / T2 (doc 79 §6; S2, S3; verify H1, M1) — the moved money in the
 * cash ledger:
 *   - SALE_MOVED_OUT: one negative row per origin payment (net of the change
 *     for cash), into the origin session while it is OPEN and not frozen;
 *     the session owner may be someone else (a manager corrects).
 *   - SALE_MOVED_IN: one positive row per target payment, only into an OPEN
 *     session OWNED by the actor (the POS ledger rule, S3).
 *   - expected cash counts both (OPEN sessions) and never an afterClose row.
 *   - a SALE_MOVE_OUT / SALE_MOVE_IN movement resolves to the sale of its payment (closing
 *     lines include the moved money).
 */
import {
  assertAfterCloseSession,
  assertValidCashMovement,
  expectedCashCents,
} from '../domain';
import { recordSaleMove } from './cash-adapter-ledger';
import { planSaleMoveMovements } from './cash-adapter-ledger-movements';
import { movementDocument, toDomainMovement } from './cash-adapter-mappers';
import { resolveMovementSales } from './cash-adapter-sale-refs';
import {
  makeTenantHarness,
  seedActors,
  type Host,
} from './cash-adapter.test-support';

function seedSession(host: Host, over: Record<string, unknown> = {}): string {
  host.db.sessions.push({
    id: 's-1',
    tenantId: host.tenantId,
    registerId: 'reg-1',
    cashierUserId: 'u1',
    openingCents: 1000,
    status: 'OPEN',
    openedAt: new Date(),
    frozenAt: null,
    submittedAt: null,
    closedAt: null,
    drawerReleasedAt: null,
    openingHandoverId: null,
    expectedJson: null,
    ...over,
  });
  return 's-1';
}

/** The rule code a synchronous call throws (null when it does not). */
function thrownCode(fn: () => unknown): string | null {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code ?? null;
  }
  return null;
}

const catalog = (name: string) => ({
  catalog: { paymentMethodId: `pm-${name}`, name },
});

describe('planSaleMoveMovements', () => {
  it('plans one row per payment with the payment channel; zero amounts are skipped', () => {
    const out = planSaleMoveMovements('s-1', {
      direction: 'OUT',
      reason: 'Se registró en Centro por error',
      payments: [
        {
          paymentId: 'p-card',
          method: 'card_debit',
          amountCents: 50000,
          metadataJson: catalog('Terminal EVO'),
        },
        { paymentId: 'p-cash', method: 'cash', amountCents: 39000 },
        { paymentId: 'p-zero', method: 'cash', amountCents: 0 },
      ],
    });
    expect(out).toEqual([
      expect.objectContaining({
        kind: 'SALE_MOVED_OUT',
        deltaCents: -50000,
        method: 'CARD_DEBIT',
        channelLabel: 'Terminal EVO',
        sourceType: 'SALE_MOVE_OUT',
        sourceId: 'p-card',
        reason: 'Se registró en Centro por error',
      }),
      expect.objectContaining({
        kind: 'SALE_MOVED_OUT',
        deltaCents: -39000,
        method: 'CASH',
        sourceId: 'p-cash',
      }),
    ]);
    const into = planSaleMoveMovements('s-2', {
      direction: 'IN',
      reason: 'x',
      payments: [{ paymentId: 'p-t', method: 'cash', amountCents: 39000 }],
    });
    expect(into).toEqual([
      expect.objectContaining({
        kind: 'SALE_MOVED_IN',
        deltaCents: 39000,
        sessionId: 's-2',
        sourceType: 'SALE_MOVE_IN',
      }),
    ]);
  });

  it('T3 — afterClose marks every planned OUT row; IN never takes it', () => {
    const out = planSaleMoveMovements('s-1', {
      direction: 'OUT',
      reason: 'x',
      afterClose: true,
      payments: [{ paymentId: 'p', method: 'cash', amountCents: 5 }],
    });
    expect(out).toEqual([
      expect.objectContaining({ kind: 'SALE_MOVED_OUT', afterClose: true }),
    ]);
    expect(
      thrownCode(() =>
        planSaleMoveMovements('s-1', {
          direction: 'IN',
          reason: 'x',
          afterClose: true,
          payments: [{ paymentId: 'p', method: 'cash', amountCents: 5 }],
        }),
      ),
    ).toBe('CASH_AFTER_CLOSE_NOT_ALLOWED');
  });

  it('rejects a negative amount', () => {
    expect(() =>
      planSaleMoveMovements('s-1', {
        direction: 'OUT',
        reason: 'x',
        payments: [{ paymentId: 'p', method: 'cash', amountCents: -1 }],
      }),
    ).toThrow();
  });
});

describe('recordSaleMove', () => {
  it('OUT: books the moved money out of an OPEN session of another cashier', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    const tx = tenantPrisma.getClient();
    seedActors(host, ['u1', 'u2']);
    seedSession(host);

    await recordSaleMove(tx, host.tenantId, {
      direction: 'OUT',
      sessionId: 's-1',
      actorId: 'u2',
      reason: 'Se registró en Centro por error',
      payments: [{ paymentId: 'p-1', method: 'cash', amountCents: 700 }],
      occurredAt: new Date(),
    });

    expect(host.db.movements).toHaveLength(1);
    expect(host.db.movements[0]).toMatchObject({
      kind: 'SALE_MOVED_OUT',
      deltaCents: -700,
      sourceType: 'SALE_MOVE_OUT',
      sourceId: 'p-1',
      actorUserId: 'u2',
      reason: 'Se registró en Centro por error',
    });
  });

  it('T3 — OUT of a frozen (counting / submitted) or closed session of another cashier: a post-close correction (afterClose), the session untouched', async () => {
    for (const over of [
      { status: 'OPEN', frozenAt: new Date() },
      { status: 'COUNTING', frozenAt: new Date() },
      { status: 'SUBMITTED', frozenAt: new Date() },
      { status: 'CLOSED', frozenAt: new Date(), closedAt: new Date() },
    ]) {
      const { host, tenantPrisma } = makeTenantHarness();
      seedActors(host, ['u1', 'u2']);
      seedSession(host, over);
      const before = JSON.stringify(host.db.sessions);
      await recordSaleMove(tenantPrisma.getClient(), host.tenantId, {
        direction: 'OUT',
        sessionId: 's-1',
        actorId: 'u2',
        reason: 'Se registró en Centro por error',
        payments: [
          { paymentId: 'p-1', method: 'cash', amountCents: 700 },
          {
            paymentId: 'p-2',
            method: 'card_debit',
            amountCents: 500,
            metadataJson: catalog('Terminal EVO'),
          },
        ],
        occurredAt: new Date(),
      });
      expect(
        host.db.movements.map((m) => [
          m.kind,
          m.deltaCents,
          m.method,
          m.afterClose,
          m.reason,
        ]),
      ).toEqual([
        [
          'SALE_MOVED_OUT',
          -700,
          'CASH',
          true,
          'Se registró en Centro por error',
        ],
        [
          'SALE_MOVED_OUT',
          -500,
          'CARD_DEBIT',
          true,
          'Se registró en Centro por error',
        ],
      ]);
      expect(JSON.stringify(host.db.sessions)).toBe(before);
    }
  });

  it('T3 — OUT of an OPEN session writes a normal row (afterClose false)', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedActors(host, ['u1']);
    seedSession(host);
    await recordSaleMove(tenantPrisma.getClient(), host.tenantId, {
      direction: 'OUT',
      sessionId: 's-1',
      actorId: 'u1',
      reason: 'x x x',
      payments: [{ paymentId: 'p-1', method: 'cash', amountCents: 1 }],
      occurredAt: new Date(),
    });
    expect(host.db.movements[0].afterClose).toBe(false);
  });

  it('T3 — IN never goes into a frozen or closed session (the target till is OPEN)', async () => {
    for (const over of [
      { status: 'COUNTING', frozenAt: new Date() },
      { status: 'CLOSED', frozenAt: new Date(), closedAt: new Date() },
    ]) {
      const { host, tenantPrisma } = makeTenantHarness();
      seedActors(host, ['u1']);
      seedSession(host, over);
      await expect(
        recordSaleMove(tenantPrisma.getClient(), host.tenantId, {
          direction: 'IN',
          sessionId: 's-1',
          actorId: 'u1',
          reason: 'x x x',
          payments: [{ paymentId: 'p-1', method: 'cash', amountCents: 1 }],
          occurredAt: new Date(),
        }),
      ).rejects.toMatchObject({ code: 'CASH_SESSION_NOT_WRITABLE' });
      expect(host.db.movements).toHaveLength(0);
    }
  });

  it('T3 — a correction of a closed session is still one row per source (a replay fails closed)', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedActors(host, ['u1']);
    seedSession(host, { status: 'CLOSED', frozenAt: new Date() });
    const input = {
      direction: 'OUT' as const,
      sessionId: 's-1',
      actorId: 'u1',
      reason: 'x x x',
      payments: [{ paymentId: 'p-1', method: 'cash' as const, amountCents: 5 }],
      occurredAt: new Date(),
    };
    await recordSaleMove(tenantPrisma.getClient(), host.tenantId, input);
    await expect(
      recordSaleMove(tenantPrisma.getClient(), host.tenantId, input),
    ).rejects.toMatchObject({ code: 'CASH_MOVEMENT_DUPLICATE_SOURCE' });
  });

  it('IN: only into a session owned by the actor', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    const tx = tenantPrisma.getClient();
    seedActors(host, ['u1', 'u2']);
    seedSession(host);
    const input = {
      direction: 'IN' as const,
      sessionId: 's-1',
      reason: 'x x x',
      payments: [
        {
          paymentId: 'p-t',
          method: 'transfer' as const,
          amountCents: 500,
          metadataJson: catalog('SPEI'),
        },
      ],
      occurredAt: new Date(),
    };
    await expect(
      recordSaleMove(tx, host.tenantId, { ...input, actorId: 'u2' }),
    ).rejects.toMatchObject({ code: 'CASH_SESSION_NOT_OWNED' });
    await recordSaleMove(tx, host.tenantId, { ...input, actorId: 'u1' });
    expect(host.db.movements[0]).toMatchObject({
      kind: 'SALE_MOVED_IN',
      deltaCents: 500,
      method: 'TRANSFER',
      channelLabel: 'SPEI',
    });
  });

  it('a replayed source fails closed', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    const tx = tenantPrisma.getClient();
    seedActors(host, ['u1']);
    seedSession(host);
    const input = {
      direction: 'IN' as const,
      sessionId: 's-1',
      actorId: 'u1',
      reason: 'x x x',
      payments: [{ paymentId: 'p-t', method: 'cash' as const, amountCents: 5 }],
      occurredAt: new Date(),
    };
    await recordSaleMove(tx, host.tenantId, input);
    await expect(
      recordSaleMove(tx, host.tenantId, input),
    ).rejects.toMatchObject({ code: 'CASH_MOVEMENT_DUPLICATE_SOURCE' });
  });

  it('verify H2 — a payment that arrived by a move (IN) can leave by the next move (OUT)', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    const tx = tenantPrisma.getClient();
    seedActors(host, ['u1']);
    seedSession(host);
    const base = {
      sessionId: 's-1',
      actorId: 'u1',
      reason: 'x x x',
      payments: [{ paymentId: 'p-b', method: 'cash' as const, amountCents: 5 }],
      occurredAt: new Date(),
    };
    await recordSaleMove(tx, host.tenantId, { ...base, direction: 'IN' });
    await recordSaleMove(tx, host.tenantId, { ...base, direction: 'OUT' });
    expect(
      host.db.movements.map((m) => [m.kind, m.sourceType, m.sourceId]),
    ).toEqual([
      ['SALE_MOVED_IN', 'SALE_MOVE_IN', 'p-b'],
      ['SALE_MOVED_OUT', 'SALE_MOVE_OUT', 'p-b'],
    ]);
  });
});

describe('expected cash with moved money (doc 79 §6)', () => {
  const base = {
    sessionId: 's-1',
    channelKey: 'CASH',
    channelLabel: 'Efectivo',
    sourceType: 'SALE_MOVE_OUT' as const,
  };

  it('counts SALE_MOVED_OUT / IN cash of an OPEN session and never an afterClose row', () => {
    expect(
      expectedCashCents({
        openingCents: 1000,
        movements: [
          {
            ...base,
            kind: 'SALE_MOVED_IN',
            deltaCents: 500,
            method: 'CASH',
            sourceType: 'SALE_MOVE_IN' as const,
            sourceId: 'a',
          },
          {
            ...base,
            kind: 'SALE_MOVED_OUT',
            deltaCents: -200,
            method: 'CASH',
            sourceId: 'b',
          },
          {
            ...base,
            kind: 'SALE_MOVED_OUT',
            deltaCents: -300,
            method: 'CASH',
            sourceId: 'c',
            afterClose: true,
          },
          {
            ...base,
            kind: 'SALE_MOVED_IN',
            deltaCents: 900,
            method: 'CARD_DEBIT',
            sourceType: 'SALE_MOVE_IN' as const,
            sourceId: 'd',
          },
        ],
      }),
    ).toBe(1300);
  });

  it('maps afterClose from the row (only when true)', () => {
    const row = {
      id: 'm',
      tenantId: 't',
      sessionId: 's-1',
      kind: 'SALE_MOVED_OUT',
      deltaCents: -1,
      method: 'CASH',
      channelKey: 'CASH',
      channelLabel: 'Efectivo',
      sourceType: 'SALE_MOVE_OUT',
      sourceId: 'p',
      actorUserId: 'u1',
      reason: 'x',
      occurredAt: new Date(),
      createdAt: new Date(),
    } as const;
    expect(toDomainMovement({ ...row, afterClose: true })).toMatchObject({
      afterClose: true,
    });
    expect(toDomainMovement({ ...row, afterClose: false })).not.toHaveProperty(
      'afterClose',
    );
  });

  it('verify H2 — a row written with the former shared source SALE_MOVE reads by its direction', () => {
    const legacy = {
      id: 'm',
      tenantId: 't',
      sessionId: 's-1',
      deltaCents: 5,
      method: 'CASH',
      channelKey: 'CASH',
      channelLabel: 'Efectivo',
      sourceType: 'SALE_MOVE',
      sourceId: 'p',
      actorUserId: 'u1',
      reason: 'x',
      afterClose: false,
      occurredAt: new Date(),
      createdAt: new Date(),
    } as const;
    expect(
      toDomainMovement({ ...legacy, kind: 'SALE_MOVED_IN' }).sourceType,
    ).toBe('SALE_MOVE_IN');
    expect(
      toDomainMovement({ ...legacy, kind: 'SALE_MOVED_OUT', deltaCents: -5 })
        .sourceType,
    ).toBe('SALE_MOVE_OUT');
  });

  it('L14 — the movement JSON presents the former shared SALE_MOVE by its direction', () => {
    const legacy = {
      id: 'm',
      tenantId: 't',
      sessionId: 's-1',
      deltaCents: 5,
      method: 'CASH',
      channelKey: 'CASH',
      channelLabel: 'Efectivo',
      sourceType: 'SALE_MOVE',
      sourceId: 'p',
      actorUserId: 'u1',
      reason: 'x',
      afterClose: false,
      occurredAt: new Date(),
      createdAt: new Date(),
    } as const;
    const sourceOf = (row: Parameters<typeof movementDocument>[0]) =>
      (movementDocument(row) as { sourceType?: unknown }).sourceType;
    expect(sourceOf({ ...legacy, kind: 'SALE_MOVED_IN' })).toBe('SALE_MOVE_IN');
    expect(
      sourceOf({ ...legacy, kind: 'SALE_MOVED_OUT', deltaCents: -5 }),
    ).toBe('SALE_MOVE_OUT');
    // Every other source type is presented as stored.
    expect(
      sourceOf({
        ...legacy,
        kind: 'SALE_MOVED_IN',
        sourceType: 'SALE_MOVE_IN',
      }),
    ).toBe('SALE_MOVE_IN');
    expect(
      sourceOf({
        ...legacy,
        kind: 'SALE_PAYMENT',
        sourceType: 'PAYMENT',
      }),
    ).toBe('PAYMENT');
  });
});

describe('T3 — the post-close correction rule (doc 79 §6)', () => {
  const out = {
    sessionId: 's-1',
    deltaCents: -5,
    method: 'CASH' as const,
    channelKey: 'CASH',
    channelLabel: 'Efectivo',
    kind: 'SALE_MOVED_OUT' as const,
    sourceType: 'SALE_MOVE_OUT' as const,
    sourceId: 'p',
    reason: 'x',
    afterClose: true,
  };
  const session = (over: Record<string, unknown> = {}) => ({
    id: 's-1',
    tenantId: 't',
    registerId: 'r',
    cashierUserId: 'u1',
    status: 'OPEN' as const,
    openingCents: 0,
    frozenAt: null as Date | null,
    drawerReleasedAt: null,
    ...over,
  });

  it('only a SALE_MOVED_OUT may carry afterClose', () => {
    expect(() => assertValidCashMovement(out)).not.toThrow();
    for (const other of [
      {
        ...out,
        kind: 'SALE_MOVED_IN' as const,
        sourceType: 'SALE_MOVE_IN' as const,
        deltaCents: 5,
      },
      {
        ...out,
        kind: 'CASH_OUT' as const,
        sourceType: 'MANUAL' as const,
      },
      {
        ...out,
        kind: 'SALE_PAYMENT' as const,
        sourceType: 'PAYMENT' as const,
        deltaCents: 5,
      },
    ])
      expect(thrownCode(() => assertValidCashMovement(other))).toBe(
        'CASH_AFTER_CLOSE_NOT_ALLOWED',
      );
  });

  it('a correction goes only into a frozen or closed session; a normal SALE_MOVED_OUT only into an operational one', () => {
    expect(
      thrownCode(() =>
        assertAfterCloseSession(out, session({ status: 'OPEN' })),
      ),
    ).toBe('CASH_AFTER_CLOSE_NOT_ALLOWED');
    for (const over of [
      { frozenAt: new Date() },
      { status: 'COUNTING', frozenAt: new Date() },
      { status: 'SUBMITTED', frozenAt: new Date() },
      { status: 'CLOSED', frozenAt: new Date() },
    ])
      expect(
        thrownCode(() => assertAfterCloseSession(out, session(over))),
      ).toBeNull();
    const normal = { ...out, afterClose: false };
    expect(
      thrownCode(() => assertAfterCloseSession(normal, session())),
    ).toBeNull();
    expect(
      thrownCode(() =>
        assertAfterCloseSession(normal, session({ status: 'CLOSED' })),
      ),
    ).toBe('CASH_SESSION_NOT_WRITABLE');
  });

  it('the expected cash of the closed session stays as closed after the correction', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedActors(host, ['u1']);
    seedSession(host, { status: 'CLOSED', frozenAt: new Date() });
    host.db.movements.push({
      id: 'm-pay',
      tenantId: host.tenantId,
      sessionId: 's-1',
      kind: 'SALE_PAYMENT',
      deltaCents: 39000,
      method: 'CASH',
      channelKey: 'CASH',
      channelLabel: 'Efectivo',
      sourceType: 'PAYMENT',
      sourceId: 'p-1',
      actorUserId: 'u1',
      reason: null,
      afterClose: false,
      occurredAt: new Date(),
      createdAt: new Date(),
    });
    const expectedNow = () =>
      expectedCashCents({
        openingCents: 1000,
        movements: host.db.movements.map((row) =>
          toDomainMovement(row as never),
        ),
      });
    expect(expectedNow()).toBe(40000);
    await recordSaleMove(tenantPrisma.getClient(), host.tenantId, {
      direction: 'OUT',
      sessionId: 's-1',
      actorId: 'u1',
      reason: 'x x x',
      payments: [{ paymentId: 'p-1', method: 'cash', amountCents: 39000 }],
      occurredAt: new Date(),
    });
    expect(host.db.movements).toHaveLength(2);
    expect(expectedNow()).toBe(40000);
  });

  it('the movement JSON flags a correction (only when true)', () => {
    const row = {
      id: 'm',
      tenantId: 't',
      sessionId: 's-1',
      kind: 'SALE_MOVED_OUT',
      deltaCents: -1,
      method: 'CASH',
      channelKey: 'CASH',
      channelLabel: 'Efectivo',
      sourceType: 'SALE_MOVE_OUT',
      sourceId: 'p',
      actorUserId: 'u1',
      reason: 'x',
      occurredAt: new Date(),
      createdAt: new Date(),
    } as const;
    expect(movementDocument({ ...row, afterClose: true })).toMatchObject({
      afterClose: true,
    });
    expect(movementDocument({ ...row, afterClose: false })).not.toHaveProperty(
      'afterClose',
    );
  });
});

describe('resolveMovementSales (M1)', () => {
  it('a SALE_MOVE movement belongs to the sale of its payment', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    host.db.sales.push({
      id: 'sale-1',
      tenantId: host.tenantId,
      folio: 'A-202612-000010',
    });
    host.db.salePayments.push({
      id: 'p-1',
      tenantId: host.tenantId,
      saleId: 'sale-1',
    });
    const refs = await resolveMovementSales(
      tenantPrisma.getClient(),
      host.tenantId,
      [
        { id: 'm-1', sourceType: 'SALE_MOVE_OUT', sourceId: 'p-1' },
        { id: 'm-2', sourceType: 'SALE_MOVE_IN', sourceId: 'p-unknown' },
      ],
    );
    expect(refs.get('m-1')).toEqual({
      saleId: 'sale-1',
      saleFolio: 'A-202612-000010',
    });
    expect(refs.get('m-2')).toEqual({ saleId: null, saleFolio: null });
  });
});

describe('closing sale lines with moved money (M1, H2)', () => {
  it('the moved sale line carries its status and the moved amounts', async () => {
    const { buildClosingExtras } =
      await import('./cash-adapter-closing-extras');
    const { host, tenantPrisma } = makeTenantHarness();
    seedActors(host, ['u1']);
    seedSession(host);
    host.db.sales.push(
      {
        id: 'sale-o',
        tenantId: host.tenantId,
        folio: 'A-1',
        status: 'MOVED',
      },
      {
        id: 'sale-t',
        tenantId: host.tenantId,
        folio: 'A-2',
        status: 'CONFIRMED',
      },
    );
    host.db.salePayments.push(
      { id: 'p-o', tenantId: host.tenantId, saleId: 'sale-o' },
      { id: 'p-t', tenantId: host.tenantId, saleId: 'sale-t' },
    );
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 10, minute));
    const movement = (over: Record<string, unknown>) => ({
      id: `m-${String(over.sourceId)}-${String(over.kind)}`,
      tenantId: host.tenantId,
      sessionId: 's-1',
      method: 'CASH',
      channelKey: 'CASH',
      channelLabel: 'Efectivo',
      actorUserId: 'u1',
      reason: null,
      afterClose: false,
      createdAt: new Date(),
      ...over,
    });
    host.db.movements.push(
      movement({
        kind: 'SALE_PAYMENT',
        deltaCents: 700,
        sourceType: 'PAYMENT',
        sourceId: 'p-o',
        occurredAt: at(1),
      }),
      movement({
        kind: 'SALE_MOVED_OUT',
        deltaCents: -700,
        sourceType: 'SALE_MOVE_OUT',
        sourceId: 'p-o',
        occurredAt: at(2),
      }),
      movement({
        kind: 'SALE_MOVED_IN',
        deltaCents: 300,
        sourceType: 'SALE_MOVE_IN',
        sourceId: 'p-t',
        occurredAt: at(3),
      }),
    );
    const extras = await buildClosingExtras(
      tenantPrisma.getClient(),
      host.tenantId,
      's-1',
    );
    expect(extras.sales).toEqual([
      expect.objectContaining({
        saleId: 'sale-o',
        paymentsCents: 700,
        cashNetCents: 0,
        movedOutCents: 700,
        saleStatus: 'MOVED',
      }),
      expect.objectContaining({
        saleId: 'sale-t',
        paymentsCents: 0,
        cashNetCents: 300,
        movedInCents: 300,
        saleStatus: 'CONFIRMED',
      }),
    ]);
    expect(extras.sales[0]).not.toHaveProperty('movedInCents');
  });

  it('T3 — a post-close correction booked while the session was frozen never enters the frozen cut lines', async () => {
    const { buildClosingExtras } =
      await import('./cash-adapter-closing-extras');
    const { host, tenantPrisma } = makeTenantHarness();
    seedActors(host, ['u1']);
    seedSession(host, { status: 'SUBMITTED', frozenAt: new Date() });
    host.db.sales.push({
      id: 'sale-o',
      tenantId: host.tenantId,
      folio: 'A-1',
      status: 'MOVED',
    });
    host.db.salePayments.push({
      id: 'p-o',
      tenantId: host.tenantId,
      saleId: 'sale-o',
    });
    const base = {
      tenantId: host.tenantId,
      sessionId: 's-1',
      method: 'CASH',
      channelKey: 'CASH',
      channelLabel: 'Efectivo',
      actorUserId: 'u1',
      createdAt: new Date(),
      sourceId: 'p-o',
    };
    host.db.movements.push(
      {
        ...base,
        id: 'm-1',
        kind: 'SALE_PAYMENT',
        deltaCents: 700,
        sourceType: 'PAYMENT',
        reason: null,
        afterClose: false,
        occurredAt: new Date(Date.UTC(2026, 0, 1, 10, 1)),
      },
      {
        ...base,
        id: 'm-2',
        kind: 'SALE_MOVED_OUT',
        deltaCents: -700,
        sourceType: 'SALE_MOVE_OUT',
        reason: 'x',
        afterClose: true,
        occurredAt: new Date(Date.UTC(2026, 0, 1, 10, 2)),
      },
    );
    const extras = await buildClosingExtras(
      tenantPrisma.getClient(),
      host.tenantId,
      's-1',
    );
    expect(extras.sales).toEqual([
      expect.objectContaining({
        saleId: 'sale-o',
        paymentsCents: 700,
        cashNetCents: 700,
      }),
    ]);
    expect(extras.sales[0]).not.toHaveProperty('movedOutCents');
  });

  // move-sale / T4 (verify L22) — the cut line keeps the status the sale had
  // when charged in this till: a sale moved AFTER the count started (its
  // OUT is a correction, outside the cut) prints as charged, never «Movida».
  it('L22 — a sale moved while the till was counting keeps its status as charged (CONFIRMED) in the cut', async () => {
    const { buildClosingExtras } =
      await import('./cash-adapter-closing-extras');
    const { host, tenantPrisma } = makeTenantHarness();
    seedActors(host, ['u1']);
    seedSession(host, { status: 'SUBMITTED', frozenAt: new Date() });
    host.db.sales.push(
      { id: 'sale-o', tenantId: host.tenantId, folio: 'A-1', status: 'MOVED' },
      // Arrived by a move, then moved again after the count: as charged here
      // it was a normal sale too.
      { id: 'sale-t', tenantId: host.tenantId, folio: 'A-2', status: 'MOVED' },
      // Cancelled after the count: still read as cancelled (SMOKE-03).
      {
        id: 'sale-c',
        tenantId: host.tenantId,
        folio: 'A-3',
        status: 'CANCELED',
      },
    );
    host.db.salePayments.push(
      { id: 'p-o', tenantId: host.tenantId, saleId: 'sale-o' },
      { id: 'p-t', tenantId: host.tenantId, saleId: 'sale-t' },
      { id: 'p-c', tenantId: host.tenantId, saleId: 'sale-c' },
    );
    const row = (over: Record<string, unknown>) => ({
      tenantId: host.tenantId,
      sessionId: 's-1',
      method: 'CASH',
      channelKey: 'CASH',
      channelLabel: 'Efectivo',
      actorUserId: 'u1',
      createdAt: new Date(),
      reason: null,
      afterClose: false,
      ...over,
    });
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 10, minute));
    host.db.movements.push(
      row({
        id: 'm-1',
        kind: 'SALE_PAYMENT',
        deltaCents: 700,
        sourceType: 'PAYMENT',
        sourceId: 'p-o',
        occurredAt: at(1),
      }),
      row({
        id: 'm-2',
        kind: 'SALE_MOVED_OUT',
        deltaCents: -700,
        sourceType: 'SALE_MOVE_OUT',
        sourceId: 'p-o',
        afterClose: true,
        reason: 'x',
        occurredAt: at(5),
      }),
      row({
        id: 'm-3',
        kind: 'SALE_MOVED_IN',
        deltaCents: 300,
        sourceType: 'SALE_MOVE_IN',
        sourceId: 'p-t',
        occurredAt: at(2),
      }),
      row({
        id: 'm-4',
        kind: 'SALE_MOVED_OUT',
        deltaCents: -300,
        sourceType: 'SALE_MOVE_OUT',
        sourceId: 'p-t',
        afterClose: true,
        reason: 'x',
        occurredAt: at(6),
      }),
      row({
        id: 'm-5',
        kind: 'SALE_PAYMENT',
        deltaCents: 200,
        sourceType: 'PAYMENT',
        sourceId: 'p-c',
        occurredAt: at(3),
      }),
    );
    const extras = await buildClosingExtras(
      tenantPrisma.getClient(),
      host.tenantId,
      's-1',
    );
    expect(extras.sales.map((line) => [line.saleId, line.saleStatus])).toEqual([
      ['sale-o', 'CONFIRMED'],
      ['sale-t', 'CONFIRMED'],
      ['sale-c', 'CANCELED'],
    ]);
  });
});
