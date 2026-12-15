/**
 * linked-customers / T8 (S2, S5, doc 76 §6, §3.3) — POST
 * /customers/:id/linked/preview, offline: read-only, per-branch access,
 * values through fieldView (phone redaction), sameAsSource against the
 * SAVED session customer, and the token apply accepts.
 */
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import type { CustomerApplySnapshot } from './customer-change.types';
import { LinkedCustomerChangesPreview } from './customer-changes.preview';
import {
  address,
  applySnapshot,
  pet,
} from './test-support/customer-apply-fixture';

const SESSION = 't-centro';
type Grants = string[][];
const FULL: Grants = [
  ['read', 'Customer'],
  ['update', 'Customer'],
  ['read', 'CustomerPhone'],
];
const ability = (grants: Grants): AppAbility =>
  ({
    can: (action: string, subject: string) =>
      grants.some(([a, s]) => a === action && s === subject),
  }) as unknown as AppAbility;

describe('LinkedCustomerChangesPreview', () => {
  let access: Record<string, 'NOT_A_MEMBER' | 'TENANT_INACTIVE' | Grants>;
  let sessionGrants: Grants;
  let members: Array<{ tenantId: string; customerId: string }>;
  let snapshots: Record<string, CustomerApplySnapshot | null>;

  const repo = {
    groupOf: jest.fn(() => Promise.resolve(members.length ? 'g-1' : null)),
    members: jest.fn(() =>
      Promise.resolve(
        members.map((m) => ({
          ...m,
          branchName: m.tenantId.replace('t-', '').toUpperCase(),
          customerName: `Cliente ${m.customerId}`,
        })),
      ),
    ),
  };
  const moved = new Set<string>();
  const store = {
    snapshot: jest.fn((tenantId: string) =>
      Promise.resolve(snapshots[tenantId] ?? null),
    ),
    recordEvent: jest.fn(),
    recordEventInTx: jest.fn(),
    // move-user-customer / T8 — the customers archived by a move.
    movedTo: jest.fn((tenantId: string, customerId: string) =>
      Promise.resolve(
        moved.has(`${tenantId}|${customerId}`)
          ? { tenantId: 'otra', name: 'Otra', customerId: 'c-otra' }
          : null,
      ),
    ),
  };
  const authority = {
    accessIn: jest.fn((_u: string, tenantId: string) => {
      const a = access[tenantId] ?? 'NOT_A_MEMBER';
      return Promise.resolve(
        typeof a === 'string'
          ? { kind: a }
          : { kind: 'OK', ability: ability(a) },
      );
    }),
    abilityIn: jest.fn(() => Promise.resolve(ability(sessionGrants))),
  };
  const preview = new LinkedCustomerChangesPreview(
    repo as never,
    store as never,
    authority as never,
  );
  const run = (keys: string[]) => preview.preview('u1', SESSION, 'c-src', keys);

  beforeEach(() => {
    jest.clearAllMocks();
    moved.clear();
    sessionGrants = FULL;
    access = { 't-a': FULL, 't-b': FULL };
    members = [
      { tenantId: SESSION, customerId: 'c-src' },
      { tenantId: 't-b', customerId: 'c-b' },
      { tenantId: 't-a', customerId: 'c-a' },
    ];
    snapshots = {
      [SESSION]: applySnapshot(
        SESSION,
        { id: 'c-src', comments: 'Nuevo' },
        { addresses: [address()], pets: [pet()] },
      ),
      't-a': applySnapshot('t-a', { id: 'c-a', comments: 'Propio de A' }),
      't-b': applySnapshot('t-b', { id: 'c-b', comments: 'Nuevo' }),
    };
  });

  it('rejects money / unknown keys with 400 before reading anything', async () => {
    await expect(run(['creditLimitCents'])).rejects.toMatchObject({
      code: 'LINKED_MONEY_NOT_PROPAGATED',
    });
    await expect(run(['nope'])).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(store.snapshot).not.toHaveBeenCalled();
  });

  it('shows the own value of each branch with sameAsSource vs the SAVED session values, by branch name, with a token', async () => {
    const out = await run(['comments', 'archiveCustomer']);
    expect(out.groupId).toBe('g-1');
    expect(out.source).toEqual({
      values: { comments: 'Nuevo', archiveCustomer: true },
      redacted: [],
    });
    expect(out.branches.map((b) => b.tenantId)).toEqual(['t-a', 't-b']);
    expect(out.branches[0]).toEqual({
      tenantId: 't-a',
      name: 'A',
      access: 'EDIT',
      customerId: 'c-a',
      customerName: 'Roberto Pérez',
      archived: false,
      token: expect.stringMatching(/^v1\./) as unknown,
      fields: {
        comments: { value: 'Propio de A', sameAsSource: false },
        archiveCustomer: { value: false, sameAsSource: false },
      },
    });
    expect(out.branches[1]).toMatchObject({
      fields: { comments: { value: 'Nuevo', sameAsSource: true } },
    });
    // Read-only.
    expect(store.recordEvent).not.toHaveBeenCalled();
    expect(store.recordEventInTx).not.toHaveBeenCalled();
  });

  it('NONE: only the customer name, the branch and skipReason (S5); nothing is read there', async () => {
    access = {
      't-a': 'NOT_A_MEMBER',
      't-b': [['update', 'Customer']],
    };
    members.push({ tenantId: 't-c', customerId: 'c-c' });
    access['t-c'] = [['create', 'Customer']];
    const out = await run(['comments']);
    expect(out.branches).toEqual([
      {
        tenantId: 't-a',
        name: 'A',
        access: 'NONE',
        customerId: null,
        customerName: 'Cliente c-a',
        skipReason: 'NOT_A_MEMBER',
      },
      // Apply would still write there (update:Customer), nothing to show.
      {
        tenantId: 't-b',
        name: 'B',
        access: 'NONE',
        customerId: null,
        customerName: 'Cliente c-b',
      },
      {
        tenantId: 't-c',
        name: 'C',
        access: 'NONE',
        customerId: null,
        customerName: 'Cliente c-c',
        skipReason: 'NO_PERMISSION',
      },
    ]);
    expect(store.snapshot).toHaveBeenCalledTimes(1); // the source only
  });

  it('READ: values with skipReason NO_PERMISSION (apply needs update:Customer there)', async () => {
    access['t-a'] = [['read', 'Customer']];
    const out = await run(['comments']);
    expect(out.branches[0]).toMatchObject({
      access: 'READ',
      skipReason: 'NO_PERMISSION',
      fields: { comments: { value: 'Propio de A', sameAsSource: false } },
    });
  });

  it('phone: redacted there without read:CustomerPhone there; source redacted and never compared without it in the session', async () => {
    access['t-a'] = [
      ['read', 'Customer'],
      ['update', 'Customer'],
    ];
    const out = await run(['phone']);
    expect(out.branches[0]).toMatchObject({
      fields: { phone: { redacted: true } },
    });
    expect(out.branches[1]).toMatchObject({
      fields: {
        phone: {
          value: { phoneCountryCode: '52', phone: '5512345678' },
          sameAsSource: true,
        },
      },
    });
    expect(JSON.stringify(out.branches[0])).not.toContain('5512345678');

    sessionGrants = [
      ['read', 'Customer'],
      ['update', 'Customer'],
    ];
    const blind = await run(['phone']);
    expect(blind.source).toEqual({ values: {}, redacted: ['phone'] });
    expect(blind.branches[1]).toMatchObject({
      fields: {
        phone: { value: expect.anything() as unknown, sameAsSource: null },
      },
    });
  });

  it('addAddress / addPet: the source item as value; there the identical address / same-named pet or null', async () => {
    snapshots['t-a'] = applySnapshot(
      't-a',
      { id: 'c-a' },
      {
        addresses: [address({ id: 'x', street: 'CALLE UNO' })],
        pets: [],
      },
    );
    const out = await run(['addAddress:a-1', 'addPet:p-1']);
    expect(out.source.values['addAddress:a-1']).toMatchObject({
      street: 'Calle Uno',
    });
    expect(out.source.values['addPet:p-1']).toMatchObject({ name: 'Firulais' });
    expect(out.branches[0]).toMatchObject({
      fields: {
        'addAddress:a-1': {
          value: expect.objectContaining({ street: 'CALLE UNO' }) as unknown,
          sameAsSource: true,
        },
        'addPet:p-1': { value: null, sameAsSource: false },
      },
    });
    expect(store.snapshot).toHaveBeenCalledWith(SESSION, 'c-src', {
      addresses: true,
      pets: true,
    });
  });

  it('a customer without a real group: groupId null, no branches (not 404)', async () => {
    members = [{ tenantId: SESSION, customerId: 'c-src' }];
    const out = await run(['comments']);
    expect(out).toEqual({
      groupId: null,
      source: { values: { comments: 'Nuevo' }, redacted: [] },
      branches: [],
    });
  });

  it('404 when the customer is not in the session branch', async () => {
    snapshots[SESSION] = null;
    await expect(run(['comments'])).rejects.toMatchObject({
      code: 'ENTITY_NOT_FOUND',
    });
  });

  it('move-user-customer / T8: the source moved → 409 CUSTOMER_MOVED; a branch whose customer moved away → skipReason CUSTOMER_MOVED (wins over NO_PERMISSION)', async () => {
    moved.add(`${SESSION}|c-src`);
    await expect(run(['comments'])).rejects.toMatchObject({
      status: 409,
      response: { error: 'CUSTOMER_MOVED' },
    });
    moved.clear();
    moved.add('t-a|c-a');
    access['t-a'] = [['read', 'Customer']];
    const out = await run(['comments']);
    expect(out.branches.map((b) => [b.tenantId, b.skipReason])).toEqual([
      ['t-a', 'CUSTOMER_MOVED'],
      ['t-b', undefined],
    ]);
  });
});
