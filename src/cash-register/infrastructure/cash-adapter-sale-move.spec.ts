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
import { expectedCashCents } from '../domain';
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

  it('OUT: refuses a frozen (counting) or closed session', async () => {
    for (const over of [
      { status: 'COUNTING', frozenAt: new Date() },
      { status: 'CLOSED', frozenAt: new Date(), closedAt: new Date() },
    ]) {
      const { host, tenantPrisma } = makeTenantHarness();
      seedActors(host, ['u1']);
      seedSession(host, over);
      await expect(
        recordSaleMove(tenantPrisma.getClient(), host.tenantId, {
          direction: 'OUT',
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
});
