/**
 * audit-fixes-backend W2 (caja) — CAJA-08, CAJA-11, CAJA-13.
 *
 *   - CAJA-08: the frozen cut keeps EVERY declaration note (original + each
 *     later annotation, with author and time), not only the last revision.
 *   - CAJA-11: each movement of GET /cash-sessions/:id carries `saleId` and
 *     `saleFolio` resolved from its source (PAYMENT → sale payment, SALE →
 *     sale change, REFUND → refund settlement; MANUAL and a customer
 *     collection's change → null), and the cut freezes the session's sales
 *     and its manual cash in/out movements.
 *   - CAJA-13: the first numeric folio of a tenant continues AFTER its legacy
 *     (UUID-shaped) closings instead of restarting at CC-000001.
 *
 * Direct module calls over the shared in-memory fake (no PostgreSQL proof).
 */
import { close } from './cash-adapter-closing';
import { querySession } from './cash-adapter-queries';
import {
  actor,
  asItems,
  asJson,
  makeTenantHarness,
  type Host,
} from './cash-adapter.test-support';

const AT = new Date('2026-01-01T10:00:00Z');

function seedReady(host: Host): void {
  host.db.registers.push({
    id: 'reg-1',
    tenantId: host.tenantId,
    name: 'Caja 1',
    isActive: true,
    createdAt: AT,
    updatedAt: AT,
  });
  host.db.users.push(
    { id: 'u1', name: 'Ana', email: 'a@x.test', isActive: true },
    { id: 'u2', name: 'Beto', email: 'b@x.test', isActive: true },
  );
  host.db.sessions.push({
    id: 's-1',
    tenantId: host.tenantId,
    registerId: 'reg-1',
    cashierUserId: 'u1',
    openingCents: 1000,
    status: 'SUBMITTED',
    openedAt: AT,
    frozenAt: AT,
    submittedAt: AT,
    closedAt: null,
    drawerReleasedAt: AT,
    openingHandoverId: null,
    expectedJson: {
      cashExpectedCents: 1000,
      frozenAt: AT.toISOString(),
      channels: [
        {
          channelKey: 'CASH',
          channelLabel: 'Efectivo',
          method: 'CASH',
          expectedCents: 1000,
        },
      ],
    },
  });
  host.db.counts.push({
    id: 'c-1',
    tenantId: host.tenantId,
    sessionId: 's-1',
    kind: 'DECLARATION',
    revision: 1,
    actorUserId: 'u1',
    linesJson: [{ channelKey: 'CASH', amountCents: 1000 }],
    denominationsJson: null,
    notes: null,
    createdAt: AT,
  });
  host.db.counts.push({
    id: 'c-2',
    tenantId: host.tenantId,
    sessionId: 's-1',
    kind: 'VERIFICATION',
    revision: 1,
    actorUserId: 'u2',
    linesJson: [{ channelKey: 'CASH', amountCents: 1000 }],
    denominationsJson: null,
    notes: null,
    createdAt: AT,
  });
  host.db.handovers.push({
    id: 'h-1',
    tenantId: host.tenantId,
    sourceSessionId: 's-1',
    kind: 'FLOAT',
    recipientUserId: 'u1',
    createdByUserId: 'u1',
    declaredCents: 1000,
    receivedCents: 1000,
    receivedAt: AT,
    receivedByUserId: 'u1',
    notes: null,
    receiptNotes: null,
    createdAt: AT,
  });
}

function movement(
  host: Host,
  over: Record<string, unknown> & { id: string },
): void {
  host.db.movements.push({
    tenantId: host.tenantId,
    sessionId: 's-1',
    kind: 'SALE_PAYMENT',
    deltaCents: 0,
    method: 'CASH',
    channelKey: 'CASH',
    channelLabel: 'Efectivo',
    sourceType: 'PAYMENT',
    sourceId: 'x',
    actorUserId: 'u1',
    reason: null,
    occurredAt: AT,
    createdAt: AT,
    ...over,
  });
}

/**
 * Sale A (A-000011): cash 200 tendered, change 76. Sale B (A-000013): card
 * 149. A refund settlement of sale B in cash (50). A manual CASH_IN and a
 * customer collection whose change is not attributable to one sale.
 */
function seedSalesAndMovements(host: Host): void {
  const tenantId = host.tenantId;
  host.db.sales.push(
    { id: 'sale-a', tenantId, folio: 'A-202612-000011', status: 'CONFIRMED' },
    { id: 'sale-b', tenantId, folio: 'A-202612-000013', status: 'CANCELED' },
  );
  host.db.salePayments.push(
    { id: 'pay-a', tenantId, saleId: 'sale-a' },
    { id: 'pay-b', tenantId, saleId: 'sale-b' },
  );
  // Sale B was cancelled: 149.00 to refund, 50.00 settled so far.
  host.db.saleRefunds.push({
    id: 'ref-b',
    tenantId,
    saleId: 'sale-b',
    amountCents: 14900,
    settledCents: 5000,
  });
  host.db.saleRefundSettlements.push({
    id: 'set-b',
    tenantId,
    saleRefundId: 'ref-b',
  });
  const t = (minutes: number) => new Date(AT.getTime() + minutes * 60_000);
  movement(host, {
    id: 'm-pay-a',
    deltaCents: 20000,
    sourceType: 'PAYMENT',
    sourceId: 'pay-a',
    occurredAt: t(1),
  });
  movement(host, {
    id: 'm-change-a',
    kind: 'SALE_CHANGE',
    deltaCents: -7600,
    sourceType: 'SALE',
    sourceId: 'sale-a',
    occurredAt: t(1),
  });
  movement(host, {
    id: 'm-pay-b',
    deltaCents: 14900,
    method: 'CARD_DEBIT',
    channelKey: 'PM:debit',
    channelLabel: 'Tarjeta de débito',
    sourceType: 'PAYMENT',
    sourceId: 'pay-b',
    occurredAt: t(2),
  });
  movement(host, {
    id: 'm-refund-b',
    kind: 'REFUND_SETTLEMENT',
    deltaCents: -5000,
    sourceType: 'REFUND',
    sourceId: 'set-b',
    occurredAt: t(3),
  });
  movement(host, {
    id: 'm-in',
    kind: 'CASH_IN',
    deltaCents: 20000,
    sourceType: 'MANUAL',
    sourceId: 'manual-1',
    reason: 'Cambio adicional del banco',
    actorUserId: 'u2',
    occurredAt: t(4),
  });
  movement(host, {
    id: 'm-collection-change',
    kind: 'SALE_CHANGE',
    deltaCents: -1000,
    sourceType: 'SALE',
    sourceId: 'collection-1',
    occurredAt: t(5),
  });
}

async function closeReady(host: Host, tenantPrisma: { getClient(): unknown }) {
  const tx = tenantPrisma.getClient() as Parameters<typeof close>[0];
  return close(tx, host.tenantId, actor('u2'), {
    kind: 'CLOSE',
    sessionId: 's-1',
  });
}

describe('CAJA-08 — the cut keeps every declaration note', () => {
  it('freezes the original note and each annotation, oldest first, with author and time', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedReady(host);
    host.db.counts[0].notes = 'Faltan 10 pesos, posible error al dar cambio';
    host.db.counts.push({
      id: 'c-1b',
      tenantId: host.tenantId,
      sessionId: 's-1',
      kind: 'DECLARATION',
      revision: 2,
      actorUserId: 'u1',
      linesJson: [{ channelKey: 'CASH', amountCents: 1000 }],
      denominationsJson: null,
      notes: 'Nota posterior: revisé la venta',
      createdAt: new Date('2026-01-01T10:05:00Z'),
    });

    const doc = await closeReady(host, tenantPrisma);
    const snapshot = asJson(doc.snapshot);

    expect(snapshot.declarationNoteHistory).toEqual([
      {
        revision: 1,
        notes: 'Faltan 10 pesos, posible error al dar cambio',
        actorUserId: 'u1',
        actorName: 'Ana',
        createdAt: '2026-01-01T10:00:00.000Z',
      },
      {
        revision: 2,
        notes: 'Nota posterior: revisé la venta',
        actorUserId: 'u1',
        actorName: 'Ana',
        createdAt: '2026-01-01T10:05:00.000Z',
      },
    ]);
    // Backwards compatible: the latest note is still exposed on its own.
    expect(snapshot.declarationNotes).toBe('Nota posterior: revisé la venta');
  });

  it('freezes an empty history when no declaration revision carries a note', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedReady(host);

    const doc = await closeReady(host, tenantPrisma);

    expect(asJson(doc.snapshot).declarationNoteHistory).toEqual([]);
  });
});

describe('CAJA-11 — sale identity on movements and in the cut', () => {
  it('adds saleId and saleFolio to each session movement, resolved from its source', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedReady(host);
    seedSalesAndMovements(host);
    const tx = tenantPrisma.getClient();

    const doc = await querySession(tx, host.tenantId, actor('u2'), 's-1');
    const byId = new Map(
      asItems(doc.movements).map((item) => [item.id as string, item]),
    );

    const refOf = (id: string) => {
      const item = byId.get(id);
      return { saleId: item?.saleId, saleFolio: item?.saleFolio };
    };
    expect(refOf('m-pay-a')).toEqual({
      saleId: 'sale-a',
      saleFolio: 'A-202612-000011',
    });
    expect(refOf('m-change-a')).toEqual({
      saleId: 'sale-a',
      saleFolio: 'A-202612-000011',
    });
    expect(refOf('m-pay-b')).toEqual({
      saleId: 'sale-b',
      saleFolio: 'A-202612-000013',
    });
    expect(refOf('m-refund-b')).toEqual({
      saleId: 'sale-b',
      saleFolio: 'A-202612-000013',
    });
    // A manual movement and a collection's change are not one sale.
    expect(refOf('m-in')).toEqual({ saleId: null, saleFolio: null });
    expect(refOf('m-collection-change')).toEqual({
      saleId: null,
      saleFolio: null,
    });
  });

  it('never resolves a sale of another tenant', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedReady(host);
    host.db.sales.push({ id: 'sale-x', tenantId: 'tenant-b', folio: 'B-1' });
    host.db.salePayments.push({
      id: 'pay-x',
      tenantId: 'tenant-b',
      saleId: 'sale-x',
    });
    movement(host, { id: 'm-x', deltaCents: 100, sourceId: 'pay-x' });
    const tx = tenantPrisma.getClient();

    const doc = await querySession(tx, host.tenantId, actor('u2'), 's-1');

    expect(asItems(doc.movements)[0]).toMatchObject({
      saleId: null,
      saleFolio: null,
    });
  });

  it('freezes the session sales and the manual cash movements into the cut', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedReady(host);
    seedSalesAndMovements(host);

    const doc = await closeReady(host, tenantPrisma);
    const snapshot = asJson(doc.snapshot);

    expect(snapshot.sales).toEqual([
      {
        saleId: 'sale-a',
        saleFolio: 'A-202612-000011',
        paymentsCents: 20000,
        changeCents: 7600,
        refundsCents: 0,
        cashNetCents: 12400,
        firstOccurredAt: '2026-01-01T10:01:00.000Z',
        saleStatus: 'CONFIRMED',
        pendingRefundCents: 0,
      },
      {
        saleId: 'sale-b',
        saleFolio: 'A-202612-000013',
        paymentsCents: 14900,
        changeCents: 0,
        refundsCents: 5000,
        cashNetCents: -5000,
        firstOccurredAt: '2026-01-01T10:02:00.000Z',
        saleStatus: 'CANCELED',
        pendingRefundCents: 9900,
      },
    ]);
    expect(snapshot.manualMovements).toEqual([
      {
        movementId: 'm-in',
        kind: 'CASH_IN',
        deltaCents: 20000,
        reason: 'Cambio adicional del banco',
        actorUserId: 'u2',
        actorName: 'Beto',
        occurredAt: '2026-01-01T10:04:00.000Z',
      },
    ]);
  });
});

describe('CAJA-13 — closing folios continue after legacy closings', () => {
  it('numbers the first sequential folio after the tenant legacy closings', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedReady(host);
    for (const [index, id] of ['old-1', 'old-2', 'old-3'].entries()) {
      host.db.closings.push({
        id,
        tenantId: host.tenantId,
        sessionId: `s-old-${index}`,
        folio: `CC-3f9a1c2${index}-7d4e-4b8a-9c01-5e6f7a8b9c0d`,
        createdAt: AT,
      });
    }
    // Another tenant's legacy closings never shift this tenant's sequence.
    host.db.closings.push({
      id: 'other',
      tenantId: 'tenant-b',
      sessionId: 's-b',
      folio: 'CC-aaaaaaaa-7d4e-4b8a-9c01-5e6f7a8b9c0d',
      createdAt: AT,
    });

    const doc = await closeReady(host, tenantPrisma);

    expect(doc.folio).toBe('CC-000004');
    expect(host.db.folioCounters).toEqual([
      expect.objectContaining({ tenantId: host.tenantId, lastNumber: 4 }),
    ]);
  });

  it('keeps incrementing an existing counter without recounting closings', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedReady(host);
    host.db.folioCounters.push({
      id: 'counter',
      tenantId: host.tenantId,
      lastNumber: 7,
    });
    host.db.closings.push({
      id: 'old-1',
      tenantId: host.tenantId,
      sessionId: 's-old',
      folio: 'CC-000007',
      createdAt: AT,
    });

    const doc = await closeReady(host, tenantPrisma);

    expect(doc.folio).toBe('CC-000008');
  });
});
