/**
 * linked-customers / T10 (S3, S5, doc 76 §7) — GET /customers/:id/link-history:
 * validation, 404, mapping of every op, per-branch gating and the cursor.
 */
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import type {
  BranchAccess,
  BranchAuthority,
} from '../../product-links/branch-authority';
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
} from '../../product-links/history/link-history-cursor';
import {
  EntityNotFoundError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import {
  CUSTOMER_LINK_HISTORY_MAX_LIMIT,
  CustomerLinkHistory,
} from './customer-link-history.service';
import {
  type CustomerHistoryRow,
  type CustomerLinkHistoryStore,
  customerRefKey,
} from './customer-link-history.store';

const ability = (...grants: Array<[string, string]>): AppAbility => {
  const b = new AbilityBuilder<AppAbility>(createMongoAbility);
  for (const [a, s] of grants) b.can(a as never, s as never);
  return b.build();
};

const T0 = new Date('2026-12-12T10:00:00.000Z');

const row = (over: Partial<CustomerHistoryRow> = {}): CustomerHistoryRow => ({
  id: 'e1',
  createdAt: T0,
  op: 'LINK',
  status: 'LINKED',
  reason: null,
  code: null,
  fields: [],
  excludedKeys: [],
  warnings: [],
  sourceTenantId: 'centro',
  sourceTenantName: 'Centro',
  sourceCustomerId: 'c1',
  targetTenantId: 'norte',
  targetTenantName: 'Norte',
  targetCustomerId: 'n1',
  actor: { id: 'ana', name: 'Ana' },
  ...over,
});

function setup(
  opts: {
    exists?: boolean;
    rows?: CustomerHistoryRow[];
    access?: Record<string, BranchAccess>;
    names?: Record<string, string>;
  } = {},
) {
  const access: Record<string, BranchAccess> = {
    norte: { kind: 'OK', ability: ability(['read', 'Customer']) },
    sur: { kind: 'OK', ability: ability() },
    ...opts.access,
  };
  const names: Record<string, string> = {
    [customerRefKey('centro', 'c1')]: 'Roberto Pérez',
    [customerRefKey('norte', 'n1')]: 'Roberto P.',
    [customerRefKey('sur', 's1')]: 'Beto Pérez',
    ...opts.names,
  };
  const store = {
    customerExists: jest.fn(() => Promise.resolve(opts.exists ?? true)),
    page: jest.fn(() => Promise.resolve(opts.rows ?? [])),
    customerNames: jest.fn(
      (refs: Array<{ tenantId: string; customerId: string }>) =>
        Promise.resolve(
          new Map(
            refs
              .map((r) => customerRefKey(r.tenantId, r.customerId))
              .filter((k) => k in names)
              .map((k) => [k, names[k]]),
          ),
        ),
    ),
  };
  const authority = {
    accessIn: jest.fn((_u: string, t: string) =>
      Promise.resolve(access[t] ?? { kind: 'NOT_A_MEMBER' }),
    ),
  };
  const history = new CustomerLinkHistory(
    store as unknown as CustomerLinkHistoryStore,
    authority as unknown as BranchAuthority,
  );
  const read = (params: { cursor?: string; limit?: string } = {}) =>
    history.read('ana', 'centro', 'c1', params);
  return { history, store, authority, read };
}

describe('CustomerLinkHistory — validation and 404 (doc 76 §7)', () => {
  it.each(['0', '51', '-1', '1.5', 'abc', ''])(
    'limit %p → 400 INVALID_ARGUMENT before reading anything',
    async (limit) => {
      const { read, store } = setup();
      await expect(read({ limit })).rejects.toBeInstanceOf(
        InvalidArgumentError,
      );
      expect(store.customerExists).not.toHaveBeenCalled();
    },
  );

  it('an invalid cursor → 400 INVALID_ARGUMENT before reading anything', async () => {
    const { read, store } = setup();
    for (const cursor of ['%%%', 'bm90LWpzb24', '']) {
      await expect(read({ cursor })).rejects.toBeInstanceOf(
        InvalidArgumentError,
      );
    }
    expect(store.customerExists).not.toHaveBeenCalled();
  });

  it('a customer that is not of the session branch → 404 (same as GET /customers/:id)', async () => {
    const { read, store } = setup({ exists: false });
    await expect(read()).rejects.toBeInstanceOf(EntityNotFoundError);
    expect(store.customerExists).toHaveBeenCalledWith('centro', 'c1');
    expect(store.page).not.toHaveBeenCalled();
  });

  it(`default limit ${CUSTOMER_LINK_HISTORY_MAX_LIMIT}: reads limit + 1 rows of this customer in the session branch`, async () => {
    const { read, store } = setup();
    expect(await read()).toEqual({ items: [], nextCursor: null });
    expect(store.page).toHaveBeenCalledWith({
      tenantId: 'centro',
      customerId: 'c1',
      after: null,
      take: CUSTOMER_LINK_HISTORY_MAX_LIMIT + 1,
    });
  });
});

describe('CustomerLinkHistory — mapping (doc 76 §7)', () => {
  it('APPLY: keys.applied = fields, keys.excluded = excludedKeys, warnings, reason and code as stored', async () => {
    const { read } = setup({
      rows: [
        row({
          op: 'APPLY',
          status: 'APPLIED',
          fields: ['email', 'addPet:p1'],
          excludedKeys: ['comments'],
          warnings: ['POSSIBLE_DUPLICATE_THERE'],
        }),
        row({
          id: 'e2',
          op: 'APPLY',
          status: 'SKIPPED',
          reason: 'VALIDATION',
          code: 'VALIDATION_ERROR',
          fields: ['email'],
        }),
      ],
    });
    const { items } = await read();
    expect(items[0]).toEqual({
      id: 'e1',
      at: T0.toISOString(),
      op: 'APPLY',
      status: 'APPLIED',
      reason: null,
      code: null,
      by: { userId: 'ana', name: 'Ana' },
      source: {
        tenantId: 'centro',
        name: 'Centro',
        customerId: 'c1',
        customerName: 'Roberto Pérez',
      },
      target: {
        tenantId: 'norte',
        name: 'Norte',
        customerId: 'n1',
        customerName: 'Roberto P.',
      },
      keys: { applied: ['email', 'addPet:p1'], excluded: ['comments'] },
      warnings: ['POSSIBLE_DUPLICATE_THERE'],
    });
    expect(items[1]).toMatchObject({
      status: 'SKIPPED',
      reason: 'VALIDATION',
      code: 'VALIDATION_ERROR',
      keys: { applied: ['email'], excluded: [] },
    });
  });

  it('COPY: keys.applied = the copied (or attempted) keys; LINK, UNLINK and DECISION: no keys', async () => {
    const { read } = setup({
      rows: [
        row({ op: 'COPY', status: 'CREATED', fields: ['firstName', 'email'] }),
        row({ id: 'e2', op: 'LINK', fields: ['ignored'] }),
        row({
          id: 'e3',
          op: 'UNLINK',
          status: 'UNLINKED',
          targetTenantId: 'centro',
          targetTenantName: 'Centro',
          targetCustomerId: 'c1',
        }),
        row({ id: 'e4', op: 'DECISION', status: 'DISTINCT' }),
      ],
    });
    const { items } = await read();
    expect(items.map((i) => [i.op, i.keys])).toEqual([
      ['COPY', { applied: ['firstName', 'email'], excluded: [] }],
      ['LINK', { applied: [], excluded: [] }],
      ['UNLINK', { applied: [], excluded: [] }],
      ['DECISION', { applied: [], excluded: [] }],
    ]);
    expect(items[2].target).toEqual(items[2].source);
  });

  it('by null when the person no longer exists; target null without a target branch', async () => {
    const { read } = setup({
      rows: [
        row({
          actor: null,
          targetTenantId: null,
          targetTenantName: null,
          targetCustomerId: null,
        }),
      ],
    });
    const [item] = (await read()).items;
    expect(item.by).toBeNull();
    expect(item.target).toBeNull();
  });

  it('a side without a customer (copy not created): customerId and customerName null', async () => {
    const { read } = setup({
      rows: [
        row({
          op: 'COPY',
          status: 'SKIPPED',
          reason: 'POSSIBLE_DUPLICATE',
          targetCustomerId: null,
        }),
      ],
    });
    const [item] = (await read()).items;
    expect(item.target).toEqual({
      tenantId: 'norte',
      name: 'Norte',
      customerId: null,
      customerName: null,
    });
  });

  it('the other customer was deleted: id kept (readable branch), name null', async () => {
    const { read } = setup({
      rows: [row({ targetCustomerId: 'gone' })],
    });
    const [item] = (await read()).items;
    expect(item.target).toEqual({
      tenantId: 'norte',
      name: 'Norte',
      customerId: 'gone',
      customerName: null,
    });
  });
});

describe('CustomerLinkHistory — gating of the other branch (S5, doc 76 §7)', () => {
  it('customerId only with membership + read:Customer there; branch name and customer name always', async () => {
    const { read, authority } = setup({
      access: {
        oeste: { kind: 'TENANT_INACTIVE' },
      },
      rows: [
        row({ id: 'e1' }),
        row({
          id: 'e2',
          targetTenantId: 'sur',
          targetTenantName: 'Sur',
          targetCustomerId: 's1',
        }),
        row({
          id: 'e3',
          targetTenantId: 'este',
          targetTenantName: 'Este',
          targetCustomerId: 'x1',
        }),
        row({
          id: 'e4',
          targetTenantId: 'oeste',
          targetTenantName: 'Oeste',
          targetCustomerId: 'o1',
        }),
        row({
          id: 'e5',
          op: 'DECISION',
          status: 'RESOLVED_SAME',
          sourceTenantId: 'norte',
          sourceTenantName: 'Norte',
          sourceCustomerId: 'n1',
          targetTenantId: 'centro',
          targetTenantName: 'Centro',
          targetCustomerId: 'c1',
        }),
      ],
      names: {
        [customerRefKey('este', 'x1')]: 'Rob Pérez',
        [customerRefKey('oeste', 'o1')]: 'Roberto',
      },
    });
    const { items } = await read();
    expect(items.map((i) => i.target)).toEqual([
      {
        tenantId: 'norte',
        name: 'Norte',
        customerId: 'n1',
        customerName: 'Roberto P.',
      },
      // Member without read:Customer: name and branch, nothing more.
      {
        tenantId: 'sur',
        name: 'Sur',
        customerId: null,
        customerName: 'Beto Pérez',
      },
      // Not a member: same.
      {
        tenantId: 'este',
        name: 'Este',
        customerId: null,
        customerName: 'Rob Pérez',
      },
      // Inactive branch: same.
      {
        tenantId: 'oeste',
        name: 'Oeste',
        customerId: null,
        customerName: 'Roberto',
      },
      {
        tenantId: 'centro',
        name: 'Centro',
        customerId: 'c1',
        customerName: 'Roberto Pérez',
      },
    ]);
    expect(items[4].source.customerId).toBe('n1');
    // Asked once per other branch; never for the session branch.
    const asked = authority.accessIn.mock.calls.map((c) => c[1]);
    expect(asked.sort()).toEqual(['este', 'norte', 'oeste', 'sur']);
  });

  it('never a value: an item has only the documented keys', async () => {
    const { read } = setup({
      rows: [row({ op: 'APPLY', status: 'APPLIED', fields: ['email'] })],
    });
    const [item] = (await read()).items;
    expect(Object.keys(item).sort()).toEqual(
      [
        'at',
        'by',
        'code',
        'id',
        'keys',
        'op',
        'reason',
        'source',
        'status',
        'target',
        'warnings',
      ].sort(),
    );
  });
});

describe('CustomerLinkHistory — cursor (doc 76 §7)', () => {
  it('limit + 1 rows → nextCursor of the last item (createdAt, id); the next call starts strictly after it', async () => {
    const rows = [
      row({ id: 'e3' }),
      row({ id: 'e2' }),
      row({ id: 'e1' }), // same timestamp: the tie is broken by id
    ];
    const { read, store } = setup({ rows });
    const page = await read({ limit: '2' });
    expect(page.items.map((i) => i.id)).toEqual(['e3', 'e2']);
    expect(page.nextCursor).toBe(encodeHistoryCursor({ at: T0, id: 'e2' }));
    expect(store.page).toHaveBeenLastCalledWith(
      expect.objectContaining({ take: 3 }),
    );

    await read({ limit: '2', cursor: page.nextCursor! });
    expect(store.page).toHaveBeenLastCalledWith(
      expect.objectContaining({
        after: decodeHistoryCursor(page.nextCursor!),
        take: 3,
      }),
    );
  });

  it('a full last page has no nextCursor', async () => {
    const { read } = setup({ rows: [row({ id: 'e2' }), row({ id: 'e1' })] });
    expect((await read({ limit: '2' })).nextCursor).toBeNull();
  });
});
