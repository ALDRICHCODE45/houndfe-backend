/* eslint-disable @typescript-eslint/require-await -- async-shaped test doubles */
/**
 * linked-customers / T13b (S6, doc 76 §9.8) — the inter-branch store credit
 * account routes:
 *
 *   balances     only pairs touching sucursales where the person is a member
 *                with read:InterBranchBalance (403 when none);
 *   movements    the same visibility, optional `tenantId` (must be readable),
 *                cursor (createdAt, id) newest first, limit 1–50;
 *   settlements  create:InterBranchSettlement in the debtor OR the creditor
 *                (membership + active), 0 < amount ≤ current net (else 422
 *                SETTLEMENT_EXCEEDS_BALANCE {netCents}), the pair lock taken
 *                BEFORE the net is read, one SETTLEMENT row, no cash.
 */
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import type { AppAbility } from '../auth/authorization/domain/permission';
import type { BranchAuthority } from '../product-links/branch-authority';
import { encodeHistoryCursor } from '../product-links/history/link-history-cursor';
import {
  BusinessRuleViolationError,
  InsufficientPermissionsError,
  InvalidArgumentError,
} from '../shared/domain/domain-error';
import type {
  DirectedSum,
  InterBranchMovementRow,
  InterBranchStore,
} from './inter-branch.store';
import { InterBranchStoreCreditService } from './inter-branch.service';

const ability = (grants: Array<[string, string]>): AppAbility => {
  const b = new AbilityBuilder<AppAbility>(createMongoAbility);
  for (const [a, s] of grants) b.can(a as never, s as never);
  return b.build();
};

const NAMES: Record<string, string> = {
  norte: 'Norte',
  centro: 'Centro',
  sur: 'Sur',
};
const READ: [string, string] = ['read', 'InterBranchBalance'];
const SETTLE: [string, string] = ['create', 'InterBranchSettlement'];
const AT = new Date('2026-12-12T10:00:00.000Z');

function harness(options: {
  /** Active member sucursales and their grants. */
  branches?: Record<string, Array<[string, string]>>;
  /** accessIn outcome for settlements (default: from `branches`). */
  access?: Record<string, 'NOT_A_MEMBER' | 'TENANT_INACTIVE'>;
  sums?: DirectedSum[];
  page?: InterBranchMovementRow[];
}) {
  const branches = options.branches ?? {};
  const calls: string[] = [];
  const sums: DirectedSum[] = [...(options.sums ?? [])];
  let locked = Promise.resolve();
  const authority = {
    // like BranchAuthority: ACTIVE member sucursales only
    memberBranches: jest.fn(async () =>
      Object.keys(branches)
        .filter((tenantId) => options.access?.[tenantId] !== 'TENANT_INACTIVE')
        .map((tenantId) => ({
          tenantId,
          name: NAMES[tenantId],
        })),
    ),
    abilityIn: jest.fn(async (_u: string, tenantId: string) =>
      ability(branches[tenantId] ?? []),
    ),
    accessIn: jest.fn(async (_u: string, tenantId: string) => {
      const denied = options.access?.[tenantId];
      if (denied) return { kind: denied };
      if (!branches[tenantId]) return { kind: 'NOT_A_MEMBER' };
      return { kind: 'OK', ability: ability(branches[tenantId]) };
    }),
  };
  const store = {
    directedSums: jest.fn(async () => sums),
    pairSums: jest.fn(async () => {
      calls.push('pairSums');
      return [...sums];
    }),
    tenantNames: jest.fn(
      async (ids: string[]) =>
        new Map(ids.map((id) => [id, NAMES[id] ?? id] as [string, string])),
    ),
    userName: jest.fn(async () => 'Gerente'),
    page: jest.fn(async () => options.page ?? []),
    transaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => {
      // a pair lock as a mutex held until the "transaction" ends
      let release!: () => void;
      const previous = locked;
      const mine = new Promise<void>((r) => (release = r));
      const tx = {
        lock: async () => {
          calls.push('lock');
          await previous;
        },
      };
      locked = previous.then(() => mine);
      try {
        return await work(tx);
      } finally {
        release();
      }
    }),
    lockPair: jest.fn(
      async (tx: { lock: () => Promise<void> }, key: string) => {
        calls.push(`lockPair:${key}`);
        await tx.lock();
      },
    ),
    insertSettlement: jest.fn(
      async (
        _tx: unknown,
        row: {
          debtorTenantId: string;
          creditorTenantId: string;
          amountCents: number;
        },
      ) => {
        calls.push('insert');
        sums.push({
          debtorTenantId: row.debtorTenantId,
          creditorTenantId: row.creditorTenantId,
          netCents: -row.amountCents,
        });
        return { id: 'ib-1', createdAt: AT };
      },
    ),
  };
  const service = new InterBranchStoreCreditService(
    store as unknown as InterBranchStore,
    authority as unknown as BranchAuthority,
  );
  return { service, store, authority, calls };
}

describe('InterBranchStoreCreditService.balances', () => {
  it('only pairs touching readable sucursales (member + read:InterBranchBalance), with names', async () => {
    const h = harness({
      branches: { norte: [READ], sur: [['read', 'Customer']] },
      sums: [
        {
          debtorTenantId: 'norte',
          creditorTenantId: 'centro',
          netCents: 20000,
        },
      ],
    });
    await expect(h.service.balances('u-1')).resolves.toEqual({
      items: [
        {
          debtor: { tenantId: 'norte', name: 'Norte' },
          creditor: { tenantId: 'centro', name: 'Centro' },
          netCents: 20000,
        },
      ],
    });
    expect(h.store.directedSums).toHaveBeenCalledWith(['norte']);
  });

  it('the key nowhere → 403, nothing read', async () => {
    const h = harness({ branches: { norte: [['read', 'Customer']] } });
    await expect(h.service.balances('u-1')).rejects.toBeInstanceOf(
      InsufficientPermissionsError,
    );
    expect(h.store.directedSums).not.toHaveBeenCalled();
  });
});

describe('InterBranchStoreCreditService.movements', () => {
  const row = (id: string, over: Partial<InterBranchMovementRow> = {}) =>
    ({
      id,
      kind: 'USE',
      amountCents: 2000,
      debtorTenantId: 'norte',
      debtorName: 'Norte',
      creditorTenantId: 'centro',
      creditorName: 'Centro',
      saleId: 's-1',
      saleFolio: 'N-7',
      customerFirstName: 'Ana',
      customerLastName: 'López',
      note: null,
      createdById: 'u-9',
      createdByName: 'Cajera',
      createdAt: AT,
      ...over,
    }) as InterBranchMovementRow;

  it('maps rows, newest first, nextCursor (createdAt, id) when more', async () => {
    const h = harness({
      branches: { centro: [READ] },
      page: [
        row('m-2'),
        row('m-1', {
          kind: 'SETTLEMENT',
          saleId: null,
          saleFolio: null,
          customerFirstName: null,
          customerLastName: null,
          note: 'transferencia',
        }),
        row('m-0'),
      ],
    });
    const res = await h.service.movements('u-1', { limit: '2' });
    expect(res.items).toEqual([
      {
        id: 'm-2',
        kind: 'USE',
        amountCents: 2000,
        debtor: { tenantId: 'norte', name: 'Norte' },
        creditor: { tenantId: 'centro', name: 'Centro' },
        sale: { id: 's-1', folio: 'N-7' },
        customer: { name: 'Ana López' },
        note: null,
        by: { id: 'u-9', name: 'Cajera' },
        at: AT.toISOString(),
      },
      expect.objectContaining({
        id: 'm-1',
        kind: 'SETTLEMENT',
        sale: null,
        customer: null,
        note: 'transferencia',
      }),
    ]);
    expect(res.nextCursor).toBe(encodeHistoryCursor({ at: AT, id: 'm-1' }));
    expect(h.store.page).toHaveBeenCalledWith({
      tenantIds: ['centro'],
      after: null,
      take: 3,
    });
  });

  it('tenantId filter must be readable (403); a readable one narrows the page', async () => {
    const h = harness({ branches: { centro: [READ], norte: [READ] } });
    await expect(
      h.service.movements('u-1', { tenantId: 'sur' }),
    ).rejects.toBeInstanceOf(InsufficientPermissionsError);
    await h.service.movements('u-1', { tenantId: 'norte' });
    expect(h.store.page).toHaveBeenLastCalledWith({
      tenantIds: ['norte'],
      after: null,
      take: 51,
    });
  });

  it('invalid limit / cursor → 400 before reading', async () => {
    const h = harness({ branches: { centro: [READ] } });
    for (const limit of ['0', '51', 'x', '1.5']) {
      await expect(
        h.service.movements('u-1', { limit }),
      ).rejects.toBeInstanceOf(InvalidArgumentError);
    }
    await expect(
      h.service.movements('u-1', { cursor: '!!' }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(h.store.page).not.toHaveBeenCalled();
  });
});

describe('InterBranchStoreCreditService.access (doc 76 §9.8 menu signal)', () => {
  it('read only in a sucursal other than the session one → canRead, that sucursal readable; nothing settleable', async () => {
    const h = harness({
      branches: { centro: [['read', 'Customer']], norte: [READ] },
    });
    await expect(h.service.access('u-1')).resolves.toEqual({
      canRead: true,
      readableTenantIds: ['norte'],
      canSettleIn: [],
    });
    expect(h.store.directedSums).not.toHaveBeenCalled();
    expect(h.store.page).not.toHaveBeenCalled();
  });

  it('the key nowhere (or no membership at all) → canRead false, never 403', async () => {
    const none = harness({ branches: { norte: [['read', 'Customer']] } });
    await expect(none.service.access('u-1')).resolves.toEqual({
      canRead: false,
      readableTenantIds: [],
      canSettleIn: [],
    });
    const orphan = harness({});
    await expect(orphan.service.access('u-1')).resolves.toEqual({
      canRead: false,
      readableTenantIds: [],
      canSettleIn: [],
    });
  });

  it('canSettleIn: per sucursal, only where create:InterBranchSettlement is held (settle alone does not grant read)', async () => {
    const h = harness({
      branches: { norte: [SETTLE], centro: [READ, SETTLE], sur: [READ] },
    });
    await expect(h.service.access('u-1')).resolves.toEqual({
      canRead: true,
      readableTenantIds: ['centro', 'sur'],
      canSettleIn: ['norte', 'centro'],
    });
    expect(h.authority.accessIn).toHaveBeenCalledWith('u-1', 'norte');
  });

  it('an inactive sucursal is excluded from both lists (same as the endpoints)', async () => {
    const h = harness({
      branches: { norte: [READ, SETTLE], centro: [READ, SETTLE] },
      access: { centro: 'TENANT_INACTIVE' },
    });
    await expect(h.service.access('u-1')).resolves.toEqual({
      canRead: true,
      readableTenantIds: ['norte'],
      canSettleIn: ['norte'],
    });
  });

  it('agrees with the endpoints: canRead false ⇔ balances 403; a settle in a listed sucursal passes the permission check', async () => {
    const reader = harness({
      branches: { sur: [READ] },
      sums: [
        { debtorTenantId: 'sur', creditorTenantId: 'norte', netCents: 10 },
      ],
    });
    expect((await reader.service.access('u-1')).canRead).toBe(true);
    await expect(reader.service.balances('u-1')).resolves.toBeDefined();
    const blind = harness({ branches: { sur: [SETTLE] } });
    expect((await blind.service.access('u-1')).canRead).toBe(false);
    await expect(blind.service.balances('u-1')).rejects.toBeInstanceOf(
      InsufficientPermissionsError,
    );
    const settler = harness({
      branches: { sur: [SETTLE] },
      sums: [
        { debtorTenantId: 'sur', creditorTenantId: 'norte', netCents: 10 },
      ],
    });
    expect((await settler.service.access('u-1')).canSettleIn).toEqual(['sur']);
    await expect(
      settler.service.settle('u-1', {
        debtorTenantId: 'sur',
        creditorTenantId: 'norte',
        amountCents: 5,
      }),
    ).resolves.toMatchObject({ netCents: 5 });
  });
});

describe('InterBranchStoreCreditService.settle', () => {
  const owed: DirectedSum[] = [
    { debtorTenantId: 'norte', creditorTenantId: 'centro', netCents: 1000 },
  ];
  const dto = (over: Record<string, unknown> = {}) => ({
    debtorTenantId: 'norte',
    creditorTenantId: 'centro',
    amountCents: 400,
    note: ' transferencia ',
    ...over,
  });

  it('records a SETTLEMENT after the pair lock and the net read; answers the row and the remaining net', async () => {
    const h = harness({ branches: { norte: [SETTLE] }, sums: owed });
    const res = await h.service.settle('u-1', dto());
    expect(h.calls).toEqual([
      'lockPair:inter-branch-store-credit:centro:norte',
      'lock',
      'pairSums',
      'insert',
    ]);
    expect(h.store.insertSettlement).toHaveBeenCalledWith(expect.anything(), {
      debtorTenantId: 'norte',
      creditorTenantId: 'centro',
      amountCents: 400,
      note: 'transferencia',
      createdById: 'u-1',
    });
    expect(res).toEqual({
      movement: {
        id: 'ib-1',
        kind: 'SETTLEMENT',
        amountCents: 400,
        debtor: { tenantId: 'norte', name: 'Norte' },
        creditor: { tenantId: 'centro', name: 'Centro' },
        sale: null,
        customer: null,
        note: 'transferencia',
        by: { id: 'u-1', name: 'Gerente' },
        at: AT.toISOString(),
      },
      netCents: 600,
    });
  });

  it('the key in the CREDITOR only is enough; blank note → null; the whole net → 0 left', async () => {
    const h = harness({
      branches: { centro: [SETTLE], norte: [READ] },
      sums: owed,
    });
    const res = await h.service.settle(
      'u-1',
      dto({ amountCents: 1000, note: '   ' }),
    );
    expect(res.netCents).toBe(0);
    expect(res.movement.note).toBeNull();
  });

  it('without create:InterBranchSettlement in debtor or creditor (non-member, inactive, other key) → 403, nothing locked', async () => {
    const h = harness({
      branches: { norte: [READ], sur: [SETTLE], centro: [SETTLE] },
      access: { centro: 'TENANT_INACTIVE' },
      sums: owed,
    });
    await expect(h.service.settle('u-1', dto())).rejects.toBeInstanceOf(
      InsufficientPermissionsError,
    );
    expect(h.store.transaction).not.toHaveBeenCalled();
  });

  it('same sucursal on both sides → 400', async () => {
    const h = harness({ branches: { norte: [SETTLE] } });
    await expect(
      h.service.settle('u-1', dto({ creditorTenantId: 'norte' })),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('above the net (or a pair that owes the other way / nothing) → 422 SETTLEMENT_EXCEEDS_BALANCE {netCents}, nothing written', async () => {
    const h = harness({ branches: { norte: [SETTLE] }, sums: owed });
    const error = await h.service
      .settle('u-1', dto({ amountCents: 1001 }))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BusinessRuleViolationError);
    expect(error).toMatchObject({
      code: 'SETTLEMENT_EXCEEDS_BALANCE',
      details: { netCents: 1000, details: { netCents: 1000 } },
    });
    const reverse = await h.service
      .settle(
        'u-1',
        dto({ debtorTenantId: 'centro', creditorTenantId: 'norte' }),
      )
      .catch((e: unknown) => e);
    expect(reverse).toMatchObject({
      code: 'SETTLEMENT_EXCEEDS_BALANCE',
      details: { netCents: 0 },
    });
    expect(h.store.insertSettlement).not.toHaveBeenCalled();
  });

  it('concurrent settlements of the same pair serialize on the lock: never above the net', async () => {
    const h = harness({ branches: { norte: [SETTLE] }, sums: owed });
    const results = await Promise.allSettled([
      h.service.settle('u-1', dto({ amountCents: 600 })),
      h.service.settle('u-1', dto({ amountCents: 600 })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(h.store.insertSettlement).toHaveBeenCalledTimes(1);
  });
});
