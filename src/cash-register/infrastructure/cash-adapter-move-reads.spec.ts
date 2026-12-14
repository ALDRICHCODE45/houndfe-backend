/**
 * move-sale / T4 (doc 79 §6, §7; verify L22) — cash reads of moved money:
 *
 *   - each SALE_MOVED_OUT / SALE_MOVED_IN row of GET /cash-sessions/:id
 *     carries the other branch (`otherBranch { tenantId, name }`) and the
 *     other sale's folio (`otherFolio`), from THIS branch's `sale_moves` row
 *     (explicit tenant filter on this branch's side); other rows never carry
 *     the keys; unresolved → null (never guessed);
 *   - an OPEN session never queries post-close corrections (it cannot have
 *     any: corrections go only into frozen / closed sessions).
 */
import { movementDocument } from './cash-adapter-mappers';
import {
  moveCounterparts,
  type MoveCounterpart,
} from './cash-adapter-move-counterparts';
import { querySession } from './cash-adapter-queries';
import {
  actor,
  asItems,
  makeTenantHarness,
  seedActors,
} from './cash-adapter.test-support';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 14, 18, minute));

const row = (over: Record<string, unknown>) =>
  ({
    id: 'm-1',
    tenantId: 'tenant-a',
    sessionId: 's-1',
    kind: 'SALE_MOVED_OUT',
    deltaCents: -700,
    method: 'CASH',
    channelKey: 'CASH',
    channelLabel: 'Efectivo',
    sourceType: 'SALE_MOVE_OUT',
    sourceId: 'p-1',
    actorUserId: 'u1',
    reason: 'x',
    occurredAt: at(1),
    afterClose: false,
    createdAt: at(1),
    ...over,
  }) as never;

describe('movementDocument — the other side of a moved-money row (T4)', () => {
  const norte: MoveCounterpart = {
    otherBranch: { tenantId: 'norte', name: 'Norte' },
    otherFolio: 'A-202612-000045',
  };

  it('a SALE_MOVED_OUT / IN row carries otherBranch and otherFolio', () => {
    const doc = movementDocument(
      row({}),
      { saleId: 'sale-1', saleFolio: 'A-1' },
      norte,
    );
    expect(doc).toMatchObject({
      otherBranch: { tenantId: 'norte', name: 'Norte' },
      otherFolio: 'A-202612-000045',
    });
    const inDoc = movementDocument(
      row({ kind: 'SALE_MOVED_IN', sourceType: 'SALE_MOVE_IN' }),
      undefined,
      null,
    );
    expect(inDoc).toMatchObject({ otherBranch: null, otherFolio: null });
  });

  it('any other row never carries the keys', () => {
    const doc = movementDocument(
      row({ kind: 'SALE_PAYMENT', sourceType: 'PAYMENT' }),
      undefined,
      norte,
    );
    expect(doc).not.toHaveProperty('otherBranch');
    expect(doc).not.toHaveProperty('otherFolio');
  });
});

describe('moveCounterparts — this branch side of sale_moves, one query', () => {
  it('OUT reads the target of the origin row, IN the origin of the target row, tenant named explicitly', async () => {
    const queryRaw = jest.fn().mockResolvedValue([
      {
        direction: 'OUT',
        saleId: 'sale-o',
        tenantId: 'norte',
        name: 'Norte',
        folio: 'N-45',
      },
      {
        direction: 'IN',
        saleId: 'sale-t',
        tenantId: 'centro',
        name: 'Centro',
        folio: 'C-10',
      },
    ]);
    const tx = { $queryRaw: queryRaw } as never;
    const movements = [
      row({ id: 'm-out', kind: 'SALE_MOVED_OUT' }),
      row({ id: 'm-in', kind: 'SALE_MOVED_IN', sourceType: 'SALE_MOVE_IN' }),
      row({ id: 'm-pay', kind: 'SALE_PAYMENT', sourceType: 'PAYMENT' }),
      row({ id: 'm-lost', kind: 'SALE_MOVED_OUT' }),
    ];
    const refs = new Map([
      ['m-out', { saleId: 'sale-o', saleFolio: 'C-1' }],
      ['m-in', { saleId: 'sale-t', saleFolio: 'N-1' }],
      ['m-pay', { saleId: 'sale-o', saleFolio: 'C-1' }],
      ['m-lost', { saleId: null, saleFolio: null }],
    ]);
    const result = await moveCounterparts(tx, 'tenant-a', movements, refs);
    expect(result.get('m-out')).toEqual({
      otherBranch: { tenantId: 'norte', name: 'Norte' },
      otherFolio: 'N-45',
    });
    expect(result.get('m-in')).toEqual({
      otherBranch: { tenantId: 'centro', name: 'Centro' },
      otherFolio: 'C-10',
    });
    expect(result.has('m-pay')).toBe(false);
    expect(result.get('m-lost')).toBeNull();
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const sql = queryRaw.mock.calls[0][0] as { values: unknown[] };
    expect(sql.values).toContain('tenant-a');
  });

  it('no moved-money row → no query', async () => {
    const queryRaw = jest.fn();
    await moveCounterparts(
      { $queryRaw: queryRaw } as never,
      'tenant-a',
      [row({ kind: 'SALE_PAYMENT' })],
      new Map(),
    );
    expect(queryRaw).not.toHaveBeenCalled();
  });
});

describe('GET /cash-sessions/:id — OPEN session (verify L22 perf)', () => {
  it('an OPEN session answers postCloseCorrections [] without querying them', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seedActors(host, ['u1']);
    host.db.registers.push({
      id: 'reg-1',
      tenantId: host.tenantId,
      name: 'Caja 1',
      isActive: true,
    });
    host.db.sessions.push({
      id: 's-1',
      tenantId: host.tenantId,
      registerId: 'reg-1',
      cashierUserId: 'u1',
      openingCents: 0,
      status: 'OPEN',
      openedAt: at(0),
      frozenAt: null,
      submittedAt: null,
      closedAt: null,
      drawerReleasedAt: null,
      openingHandoverId: null,
      expectedJson: null,
    });
    const client = tenantPrisma.getClient();
    const findMany = jest.spyOn(client.cashMovement, 'findMany');
    const doc = await querySession(client, host.tenantId, actor('u1'), 's-1');
    expect(asItems(doc.postCloseCorrections)).toEqual([]);
    expect(
      findMany.mock.calls.some(
        ([args]) =>
          (args as { where?: { afterClose?: unknown } } | undefined)?.where
            ?.afterClose === true,
      ),
    ).toBe(false);
  });
});
