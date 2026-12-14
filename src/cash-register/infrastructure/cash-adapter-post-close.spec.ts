/**
 * move-sale / T3 (doc 79 §6, §7) — the post-close corrections of a closed
 * (or frozen) session and the informative «diferencia con correcciones»:
 *
 *   - one row per `afterClose` movement (SALE_MOVED_OUT), oldest first, with
 *     the origin sale (folio), the target branch and new folio, the amount
 *     and channel, who, when and the reason;
 *   - the difference with corrections = the closing difference (declared −
 *     expected) − the corrections booked on that channel; the stored
 *     snapshot is never touched;
 *   - the closing read (GET /cash-closings/:id) and the session read carry
 *     them; a blind session projection never does.
 */
import {
  buildPostCloseCorrections,
  differenceWithCorrections,
  type PostCloseCorrection,
} from './cash-adapter-post-close';
import { queryClosing, querySession } from './cash-adapter-queries';
import {
  actor,
  asItems,
  asJson,
  makeTenantHarness,
  seedActors,
  type Host,
} from './cash-adapter.test-support';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 14, 18, minute));

function movement(over: Record<string, unknown>) {
  return {
    tenantId: 'tenant-a',
    sessionId: 's-1',
    channelKey: 'CASH',
    channelLabel: 'Efectivo',
    method: 'CASH',
    actorUserId: 'u2',
    reason: 'Se registró en Centro por error',
    createdAt: new Date(),
    ...over,
  };
}

function correction(
  over: Partial<PostCloseCorrection> = {},
): PostCloseCorrection {
  return {
    movementId: 'm-1',
    kind: 'SALE_MOVED_OUT',
    saleId: 'sale-1',
    saleFolio: 'A-202612-000010',
    target: {
      tenantId: 'norte',
      branchName: 'Norte',
      saleFolio: 'A-202612-000045',
    },
    method: 'CASH',
    channelKey: 'CASH',
    channelLabel: 'Efectivo',
    amountCents: 39000,
    deltaCents: -39000,
    by: { userId: 'u2', name: 'Ana Mover' },
    at: at(5).toISOString(),
    reason: 'Se registró en Centro por error',
    ...over,
  };
}

describe('buildPostCloseCorrections', () => {
  it('one row per afterClose movement, oldest first, with sale, target, amount, who, when and why', () => {
    const rows = buildPostCloseCorrections(
      [
        movement({
          id: 'm-card',
          kind: 'SALE_MOVED_OUT',
          deltaCents: -50000,
          method: 'CARD_DEBIT',
          channelKey: 'PM:evo',
          channelLabel: 'Terminal EVO',
          sourceType: 'SALE_MOVE_OUT',
          sourceId: 'p-card',
          afterClose: true,
          occurredAt: at(5),
        }),
        movement({
          id: 'm-cash',
          kind: 'SALE_MOVED_OUT',
          deltaCents: -39000,
          sourceType: 'SALE_MOVE_OUT',
          sourceId: 'p-cash',
          afterClose: true,
          occurredAt: at(5),
        }),
        // Not a correction: never listed.
        movement({
          id: 'm-pay',
          kind: 'SALE_PAYMENT',
          deltaCents: 40000,
          sourceType: 'PAYMENT',
          sourceId: 'p-cash',
          afterClose: false,
          occurredAt: at(1),
        }),
      ] as never,
      new Map([
        ['m-card', { saleId: 'sale-1', saleFolio: 'A-202612-000010' }],
        ['m-cash', { saleId: 'sale-1', saleFolio: 'A-202612-000010' }],
      ]),
      new Map([
        [
          'sale-1',
          {
            tenantId: 'norte',
            branchName: 'Norte',
            saleFolio: 'A-202612-000045',
          },
        ],
      ]),
      new Map([['u2', 'Ana Mover']]),
    );
    expect(rows).toEqual([
      correction({
        movementId: 'm-card',
        method: 'CARD_DEBIT',
        channelKey: 'PM:evo',
        channelLabel: 'Terminal EVO',
        amountCents: 50000,
        deltaCents: -50000,
      }),
      correction({ movementId: 'm-cash' }),
    ]);
  });

  it('an unresolved sale, target or person reads null — never guessed', () => {
    const [row] = buildPostCloseCorrections(
      [
        movement({
          id: 'm-x',
          kind: 'SALE_MOVED_OUT',
          deltaCents: -100,
          sourceType: 'SALE_MOVE_OUT',
          sourceId: 'p-x',
          afterClose: true,
          reason: null,
          occurredAt: at(1),
        }),
      ] as never,
      new Map(),
      new Map(),
      new Map(),
    );
    expect(row).toMatchObject({
      saleId: null,
      saleFolio: null,
      target: null,
      by: { userId: 'u2', name: null },
      reason: null,
      amountCents: 100,
    });
  });
});

describe('differenceWithCorrections (informative)', () => {
  const snapshot = {
    expectedCents: 39000,
    declaredCents: 0,
    channels: [
      {
        channelKey: 'CASH',
        channelLabel: 'Efectivo',
        method: 'CASH',
        expectedCents: 39000,
        declaredCents: 0,
        differenceCents: -39000,
      },
      {
        channelKey: 'PM:evo',
        channelLabel: 'Terminal EVO',
        method: 'CARD_DEBIT',
        expectedCents: 50000,
        declaredCents: 0,
        differenceCents: -50000,
      },
    ],
  };

  it('the closing difference adjusted by the corrections, cash and per channel', () => {
    expect(
      differenceWithCorrections(snapshot, [
        correction(),
        correction({
          movementId: 'm-card',
          method: 'CARD_DEBIT',
          channelKey: 'PM:evo',
          channelLabel: 'Terminal EVO',
          amountCents: 50000,
          deltaCents: -50000,
        }),
      ]),
    ).toEqual({
      informative: true,
      expectedCashCents: 39000,
      correctionsCashCents: -39000,
      expectedCashWithCorrectionsCents: 0,
      differenceCents: -39000,
      differenceWithCorrectionsCents: 0,
      channels: [
        {
          channelKey: 'CASH',
          channelLabel: 'Efectivo',
          method: 'CASH',
          differenceCents: -39000,
          correctionsCents: -39000,
          differenceWithCorrectionsCents: 0,
        },
        {
          channelKey: 'PM:evo',
          channelLabel: 'Terminal EVO',
          method: 'CARD_DEBIT',
          differenceCents: -50000,
          correctionsCents: -50000,
          differenceWithCorrectionsCents: 0,
        },
      ],
    });
  });

  it('a correction on a channel the cut never had adds its row (nothing expected or declared there)', () => {
    const out = differenceWithCorrections(snapshot, [
      correction({
        method: 'TRANSFER',
        channelKey: 'PM:spei',
        channelLabel: 'SPEI',
        amountCents: 700,
        deltaCents: -700,
      }),
    ]);
    expect(out?.correctionsCashCents).toBe(0);
    expect(out?.differenceWithCorrectionsCents).toBe(-39000);
    expect(out?.channels.at(-1)).toEqual({
      channelKey: 'PM:spei',
      channelLabel: 'SPEI',
      method: 'TRANSFER',
      differenceCents: 0,
      correctionsCents: -700,
      differenceWithCorrectionsCents: 700,
    });
  });

  it('no corrections → null; a snapshot without the amounts → null (never guessed)', () => {
    expect(differenceWithCorrections(snapshot, [])).toBeNull();
    expect(
      differenceWithCorrections({ folio: 'CC-1' }, [correction()]),
    ).toBeNull();
  });
});

function seedClosedSession(host: Host, over: Record<string, unknown> = {}) {
  host.db.sessions.push({
    id: 's-1',
    tenantId: host.tenantId,
    registerId: 'reg-1',
    cashierUserId: 'u1',
    openingCents: 0,
    status: 'CLOSED',
    openedAt: at(0),
    frozenAt: at(2),
    submittedAt: at(3),
    closedAt: at(4),
    drawerReleasedAt: at(3),
    openingHandoverId: null,
    expectedJson: null,
    ...over,
  });
}

const SNAPSHOT = {
  sessionId: 's-1',
  folio: 'CC-000001',
  expectedCents: 39000,
  declaredCents: 39000,
  verifiedCents: 39000,
  channels: [
    {
      channelKey: 'CASH',
      channelLabel: 'Efectivo',
      method: 'CASH',
      expectedCents: 39000,
      declaredCents: 39000,
      verifiedCents: 39000,
      differenceCents: 0,
    },
  ],
};

function seedCorrected(host: Host) {
  seedActors(host, ['u1', 'u2']);
  (host.db.users.find((u) => u.id === 'u2') as Record<string, unknown>).name =
    'Ana Mover';
  seedClosedSession(host);
  host.db.closings.push({
    id: 'cl-1',
    tenantId: host.tenantId,
    sessionId: 's-1',
    folio: 'CC-000001',
    closedByUserId: 'u1',
    snapshotJson: structuredClone(SNAPSHOT),
    createdAt: at(4),
  });
  host.db.sales.push({
    id: 'sale-1',
    tenantId: host.tenantId,
    folio: 'A-202612-000010',
    status: 'MOVED',
  });
  host.db.salePayments.push({
    id: 'p-cash',
    tenantId: host.tenantId,
    saleId: 'sale-1',
  });
  host.db.movements.push(
    movement({
      id: 'm-pay',
      tenantId: host.tenantId,
      kind: 'SALE_PAYMENT',
      deltaCents: 39000,
      sourceType: 'PAYMENT',
      sourceId: 'p-cash',
      afterClose: false,
      occurredAt: at(1),
    }),
    movement({
      id: 'm-out',
      tenantId: host.tenantId,
      kind: 'SALE_MOVED_OUT',
      deltaCents: -39000,
      sourceType: 'SALE_MOVE_OUT',
      sourceId: 'p-cash',
      afterClose: true,
      occurredAt: at(9),
    }),
  );
}

describe('closing and session reads carry the corrections (doc 79 §7)', () => {
  it('GET /cash-closings/:id: the frozen snapshot as stored + postCloseCorrections + differenceWithCorrections', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedCorrected(host);
    const stored = JSON.stringify(host.db.closings[0].snapshotJson);

    const doc = await queryClosing(
      tenantPrisma.getClient(),
      host.tenantId,
      actor('u1'),
      'cl-1',
    );

    expect(asJson(doc.snapshot)).toMatchObject(SNAPSHOT);
    expect(asItems(doc.postCloseCorrections)).toEqual([
      {
        movementId: 'm-out',
        kind: 'SALE_MOVED_OUT',
        saleId: 'sale-1',
        saleFolio: 'A-202612-000010',
        // The fake client resolves no cross-branch row (real SQL: integration).
        target: null,
        method: 'CASH',
        channelKey: 'CASH',
        channelLabel: 'Efectivo',
        amountCents: 39000,
        deltaCents: -39000,
        by: { userId: 'u2', name: 'Ana Mover' },
        at: at(9).toISOString(),
        reason: 'Se registró en Centro por error',
      },
    ]);
    expect(asJson(doc.differenceWithCorrections)).toMatchObject({
      informative: true,
      differenceCents: 0,
      correctionsCashCents: -39000,
      differenceWithCorrectionsCents: 39000,
    });
    // The stored row never changes.
    expect(JSON.stringify(host.db.closings[0].snapshotJson)).toBe(stored);
  });

  it('a closing without corrections: [] and null', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedCorrected(host);
    host.db.movements = host.db.movements.filter((m) => m.id !== 'm-out');
    const doc = await queryClosing(
      tenantPrisma.getClient(),
      host.tenantId,
      actor('u1'),
      'cl-1',
    );
    expect(doc.postCloseCorrections).toEqual([]);
    expect(doc.differenceWithCorrections).toBeNull();
  });

  it('the session detail lists them too (and flags the row); its expected cash stays as frozen', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedCorrected(host);
    host.db.sessions[0].expectedJson = {
      cashExpectedCents: 39000,
      frozenAt: at(2).toISOString(),
      channels: [
        {
          channelKey: 'CASH',
          channelLabel: 'Efectivo',
          method: 'CASH',
          expectedCents: 39000,
        },
      ],
    };
    host.db.counts.push({
      id: 'c-1',
      tenantId: host.tenantId,
      sessionId: 's-1',
      kind: 'DECLARATION',
      revision: 1,
      actorUserId: 'u1',
      linesJson: [{ channelKey: 'CASH', amountCents: 39000 }],
      denominationsJson: null,
      notes: null,
      createdAt: at(3),
    });
    const doc = await querySession(
      tenantPrisma.getClient(),
      host.tenantId,
      actor('u1'),
      's-1',
    );
    expect(asJson(doc.session).expectedCashCents).toBe(39000);
    expect(
      asItems(doc.postCloseCorrections).map((row) => row.movementId),
    ).toEqual(['m-out']);
    expect(
      asItems(doc.movements).find((row) => row.id === 'm-out'),
    ).toMatchObject({ afterClose: true });
  });

  it('a blind projection never shows them', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedCorrected(host);
    Object.assign(host.db.sessions[0], {
      status: 'COUNTING',
      submittedAt: null,
      closedAt: null,
    });
    host.db.closings.length = 0;
    const doc = await querySession(
      tenantPrisma.getClient(),
      host.tenantId,
      actor('u1'),
      's-1',
    );
    expect(asJson(doc.session).blind).toBe(true);
    expect(doc.postCloseCorrections).toEqual([]);
  });
});
