/**
 * linked-customers / T8 (S2, S4, S5, S8, doc 76 §6, §10) — POST
 * /customers/:id/linked/apply, offline: request-level 400 / 403 / 404, the
 * per-target pipeline (access → member → permissions → one transaction as
 * the person), token CONFLICT, excludeChanges, UNCHANGED, all-or-nothing,
 * warnings and the APPLY audit rows.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { CustomerPetError } from '../../customer-pets/domain/customer-pet-error';
import {
  EntityNotFoundError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import type { CustomerApplyEvent } from './customer-apply.store';
import { parseCustomerChangeKeys } from './customer-change-keys';
import { fieldViews, linkedCustomerToken } from './customer-change-view';
import {
  LINKED_PHONE_NOT_READABLE,
  LinkedCustomerChangesApply,
} from './customer-changes.apply';
import type { ApplyInput } from './customer-changes.types';
import {
  address,
  applySnapshot,
  pet,
} from './test-support/customer-apply-fixture';
import type { CustomerApplySnapshot } from './customer-change.types';

const SESSION = 't-centro';
const NORTE = 't-norte';
const SUR = 't-sur';
const SRC = 'c-src';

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

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error) {
    if (error instanceof InvalidArgumentError) return error.code;
    if (
      error instanceof ForbiddenException ||
      error instanceof NotFoundException
    )
      return (error.getResponse() as { code: string }).code;
    if (error instanceof EntityNotFoundError) return error.code;
    throw error;
  }
  return 'NO_ERROR';
};

describe('LinkedCustomerChangesApply', () => {
  let access: Record<string, 'NOT_A_MEMBER' | 'TENANT_INACTIVE' | Grants>;
  let sessionGrants: Grants;
  let members: Array<{ tenantId: string; customerId: string }>;
  let snapshots: Record<string, CustomerApplySnapshot | null>;
  let memberStill: boolean;
  let duplicateThere: boolean;
  const events: Array<CustomerApplyEvent & { inTx: boolean }> = [];
  const writes: Array<{
    tenantId: string;
    customerId: string;
    ops: unknown[];
  }> = [];
  let failWith: Error | null;
  let currentTenant = '';

  const repo = {
    groupOf: jest.fn(() => Promise.resolve(members.length ? 'g-1' : null)),
    members: jest.fn(() =>
      Promise.resolve(
        members.map((m) => ({
          ...m,
          branchName: m.tenantId.toUpperCase(),
          customerName: 'Roberto Pérez',
        })),
      ),
    ),
  };
  const moved = new Set<string>();
  const store = {
    snapshot: jest.fn((tenantId: string) =>
      Promise.resolve(snapshots[tenantId] ?? null),
    ),
    lockMembershipInTx: jest.fn(() => Promise.resolve(memberStill)),
    lockCustomerInTx: jest.fn(() => Promise.resolve(true)),
    // move-user-customer / T8 — the customers archived by a move.
    movedTo: jest.fn((tenantId: string, customerId: string) =>
      Promise.resolve(
        moved.has(`${tenantId}|${customerId}`)
          ? { tenantId: 'otra', name: 'Otra', customerId: 'c-otra' }
          : null,
      ),
    ),
    possibleDuplicateInTx: jest.fn(() => Promise.resolve(duplicateThere)),
    recordEventInTx: jest.fn((e: CustomerApplyEvent) => {
      events.push({ ...e, inTx: true });
      return Promise.resolve();
    }),
    recordEvent: jest.fn((e: CustomerApplyEvent) => {
      events.push({ ...e, inTx: false });
      return Promise.resolve();
    }),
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
  const runner = {
    runAsUser: jest.fn(
      async (tenantId: string, _u: string, fn: () => Promise<unknown>) => {
        currentTenant = tenantId;
        return fn();
      },
    ),
  };
  const tenantPrisma = {
    runInTransaction: jest.fn(async (fn: () => Promise<unknown>) => {
      // Simulates rollback: writes / in-tx events of a failed tx are dropped.
      const w = writes.length;
      const e = events.length;
      try {
        return await fn();
      } catch (error) {
        writes.splice(w);
        events.splice(e);
        throw error;
      }
    }),
  };
  const executor = {
    run: jest.fn((customerId: string, ops: unknown[]) => {
      writes.push({ tenantId: currentTenant, customerId, ops });
      if (failWith) return Promise.reject(failWith);
      return Promise.resolve();
    }),
  };

  const service = new LinkedCustomerChangesApply(
    repo as never,
    store as never,
    authority as never,
    runner as never,
    tenantPrisma as never,
    executor as never,
  );
  const apply = (input: ApplyInput, customerId = SRC) =>
    service.apply('u1', SESSION, customerId, input);

  beforeEach(() => {
    jest.clearAllMocks();
    moved.clear();
    events.length = 0;
    writes.length = 0;
    failWith = null;
    memberStill = true;
    duplicateThere = false;
    sessionGrants = FULL;
    access = { [NORTE]: FULL, [SUR]: FULL };
    members = [
      { tenantId: SESSION, customerId: SRC },
      { tenantId: NORTE, customerId: 'c-norte' },
      { tenantId: SUR, customerId: 'c-sur' },
    ];
    snapshots = {
      [SESSION]: applySnapshot(
        SESSION,
        { id: SRC, firstName: 'Roberto', comments: 'Nuevo' },
        { addresses: [address()], pets: [pet()] },
      ),
      [NORTE]: applySnapshot(NORTE, {
        id: 'c-norte',
        firstName: 'Beto',
        comments: 'Viejo',
      }),
      [SUR]: applySnapshot(SUR, {
        id: 'c-sur',
        firstName: 'Roberto',
        comments: 'Nuevo',
      }),
    };
  });

  describe('move-user-customer / T8 — customers archived by a move', () => {
    it('the source was moved → 409 CUSTOMER_MOVED, nothing read in a target', async () => {
      moved.add(`${SESSION}|${SRC}`);
      await expect(
        apply({ changes: ['firstName'], targets: [{ tenantId: NORTE }] }),
      ).rejects.toMatchObject({
        status: 409,
        response: { error: 'CUSTOMER_MOVED' },
      });
      expect(authority.accessIn).not.toHaveBeenCalled();
      expect(executor.run).not.toHaveBeenCalled();
    });

    it('a target customer moved away → SKIPPED CUSTOMER_MOVED (read under the row lock), audited; the others still apply', async () => {
      moved.add(`${NORTE}|c-norte`);
      const out = await apply({
        changes: ['firstName'],
        targets: [{ tenantId: NORTE }, { tenantId: SUR }],
      });
      expect(out.results[0]).toEqual({
        tenantId: NORTE,
        status: 'SKIPPED',
        reason: 'CUSTOMER_MOVED',
      });
      expect(store.movedTo).toHaveBeenCalledWith(NORTE, 'c-norte', true);
      expect(store.lockCustomerInTx).toHaveBeenCalledWith(NORTE, 'c-norte');
      expect(writes.filter((w) => w.tenantId === NORTE)).toEqual([]);
      expect(events).toContainEqual(
        expect.objectContaining({
          targetTenantId: NORTE,
          status: 'SKIPPED',
          reason: 'CUSTOMER_MOVED',
        }),
      );
    });
  });

  describe('request level (nothing read in a target, nothing written)', () => {
    it.each([
      [['creditLimitCents'], 'LINKED_MONEY_NOT_PROPAGATED'],
      [['isTrusted'], 'LINKED_MONEY_NOT_PROPAGATED'],
      [['storeCreditBalanceCents'], 'LINKED_MONEY_NOT_PROPAGATED'],
      [['sales'], 'LINKED_MONEY_NOT_PROPAGATED'],
      [['whatever'], 'LINKED_CHANGE_KEY_INVALID'],
      [['archiveCustomer', 'restoreCustomer'], 'LINKED_CHANGE_KEY_INVALID'],
    ])('%j → 400 %s', async (changes, code) => {
      expect(
        await codeOf(apply({ changes, targets: [{ tenantId: NORTE }] })),
      ).toBe(code);
      expect(store.snapshot).not.toHaveBeenCalled();
      expect(executor.run).not.toHaveBeenCalled();
    });

    it('target = session → 400 LINKED_TARGET_IS_SOURCE; repeated → LINKED_TARGET_DUPLICATE', async () => {
      expect(
        await codeOf(
          apply({ changes: ['firstName'], targets: [{ tenantId: SESSION }] }),
        ),
      ).toBe('LINKED_TARGET_IS_SOURCE');
      expect(
        await codeOf(
          apply({
            changes: ['firstName'],
            targets: [{ tenantId: NORTE }, { tenantId: NORTE }],
          }),
        ),
      ).toBe('LINKED_TARGET_DUPLICATE');
      expect(
        await codeOf(
          apply({
            changes: ['firstName'],
            targets: [{ tenantId: NORTE, excludeChanges: ['email'] }],
          }),
        ),
      ).toBe('LINKED_CHANGE_KEY_INVALID');
      expect(await codeOf(apply({ changes: ['firstName'], targets: [] }))).toBe(
        'INVALID_ARGUMENT',
      );
      expect(executor.run).not.toHaveBeenCalled();
    });

    it('customer not in the session branch → 404 like GET /customers/:id', async () => {
      snapshots[SESSION] = null;
      expect(
        await codeOf(
          apply({ changes: ['firstName'], targets: [{ tenantId: NORTE }] }),
        ),
      ).toBe('ENTITY_NOT_FOUND');
    });

    it('no real group (alone or none) → 404 CUSTOMER_NOT_LINKED', async () => {
      members = [{ tenantId: SESSION, customerId: SRC }];
      expect(
        await codeOf(
          apply({ changes: ['firstName'], targets: [{ tenantId: NORTE }] }),
        ),
      ).toBe('CUSTOMER_NOT_LINKED');
      members = [];
      expect(
        await codeOf(
          apply({ changes: ['firstName'], targets: [{ tenantId: NORTE }] }),
        ),
      ).toBe('CUSTOMER_NOT_LINKED');
      expect(events).toEqual([]);
    });

    it('addAddress / addPet of something that is not the source customer’s → 400 LINKED_CHANGE_KEY_INVALID', async () => {
      expect(
        await codeOf(
          apply({
            changes: ['addAddress:nope'],
            targets: [{ tenantId: NORTE }],
          }),
        ),
      ).toBe('LINKED_CHANGE_KEY_INVALID');
      expect(
        await codeOf(
          apply({ changes: ['addPet:nope'], targets: [{ tenantId: NORTE }] }),
        ),
      ).toBe('LINKED_CHANGE_KEY_INVALID');
    });

    it('phone without read:CustomerPhone in the session → 403 LINKED_PHONE_NOT_READABLE; other keys are fine', async () => {
      sessionGrants = [
        ['read', 'Customer'],
        ['update', 'Customer'],
      ];
      expect(
        await codeOf(
          apply({
            changes: ['firstName', 'phone'],
            targets: [{ tenantId: NORTE }],
          }),
        ),
      ).toBe(LINKED_PHONE_NOT_READABLE);
      expect(executor.run).not.toHaveBeenCalled();
      const out = await apply({
        changes: ['firstName'],
        targets: [{ tenantId: NORTE }],
      });
      expect(out.results[0].status).toBe('APPLIED');
    });
  });

  describe('per target', () => {
    it('SKIPPED NOT_A_MEMBER / TENANT_INACTIVE / NOT_LINKED / NO_PERMISSION, one never stops the others, each audited', async () => {
      access = {
        [NORTE]: 'NOT_A_MEMBER',
        [SUR]: [['read', 'Customer']],
        't-off': 'TENANT_INACTIVE',
        't-lone': FULL,
      };
      members.push({ tenantId: 't-off', customerId: 'c-off' });
      const out = await apply({
        changes: ['firstName'],
        targets: [
          { tenantId: NORTE },
          { tenantId: SUR },
          { tenantId: 't-off' },
          { tenantId: 't-lone' },
        ],
      });
      expect(out.results).toEqual([
        { tenantId: NORTE, status: 'SKIPPED', reason: 'NOT_A_MEMBER' },
        { tenantId: SUR, status: 'SKIPPED', reason: 'NO_PERMISSION' },
        { tenantId: 't-off', status: 'SKIPPED', reason: 'TENANT_INACTIVE' },
        { tenantId: 't-lone', status: 'SKIPPED', reason: 'NOT_LINKED' },
      ]);
      expect(executor.run).not.toHaveBeenCalled();
      expect(events.map((e) => [e.targetTenantId, e.status, e.reason])).toEqual(
        [
          [NORTE, 'SKIPPED', 'NOT_A_MEMBER'],
          [SUR, 'SKIPPED', 'NO_PERMISSION'],
          ['t-off', 'SKIPPED', 'TENANT_INACTIVE'],
          ['t-lone', 'SKIPPED', 'NOT_LINKED'],
        ],
      );
      expect(events[1]).toMatchObject({
        sourceCustomerId: SRC,
        targetCustomerId: 'c-sur',
        inTx: false,
      });
      expect(events[3].targetCustomerId).toBeNull();
    });

    it('APPLIED: writes only the differing keys as the person in ONE transaction of that branch, audit row in it', async () => {
      const out = await apply({
        changes: ['firstName', 'comments', 'lastName'],
        targets: [{ tenantId: NORTE }],
      });
      expect(out.results).toEqual([
        {
          tenantId: NORTE,
          status: 'APPLIED',
          applied: ['firstName', 'comments', 'lastName'],
          excluded: [],
        },
      ]);
      expect(runner.runAsUser).toHaveBeenCalledWith(
        NORTE,
        'u1',
        expect.any(Function),
      );
      expect(store.lockMembershipInTx).toHaveBeenCalledWith(
        'g-1',
        NORTE,
        'c-norte',
      );
      expect(store.lockCustomerInTx).toHaveBeenCalledWith(NORTE, 'c-norte');
      expect(writes).toEqual([
        {
          tenantId: NORTE,
          customerId: 'c-norte',
          ops: [
            { op: 'update', dto: { firstName: 'Roberto' } },
            { op: 'update', dto: { comments: 'Nuevo' } },
          ],
        },
      ]);
      expect(events).toEqual([
        {
          groupId: 'g-1',
          actorId: 'u1',
          sourceTenantId: SESSION,
          targetTenantId: NORTE,
          sourceCustomerId: SRC,
          targetCustomerId: 'c-norte',
          fields: ['firstName', 'comments', 'lastName'],
          excludedKeys: [],
          warnings: [],
          status: 'APPLIED',
          reason: null,
          code: null,
          inTx: true,
        },
      ]);
    });

    it('excludeChanges: excluded keys are not written, reported and audited', async () => {
      const out = await apply({
        changes: ['firstName', 'comments'],
        targets: [{ tenantId: NORTE, excludeChanges: ['comments'] }],
      });
      expect(out.results[0]).toEqual({
        tenantId: NORTE,
        status: 'APPLIED',
        applied: ['firstName'],
        excluded: ['comments'],
      });
      expect(writes[0].ops).toEqual([
        { op: 'update', dto: { firstName: 'Roberto' } },
      ]);
      expect(events[0]).toMatchObject({
        fields: ['firstName'],
        excludedKeys: ['comments'],
      });
    });

    it('UNCHANGED when every non-excluded key is already equal (nothing written, audited)', async () => {
      const out = await apply({
        changes: ['firstName', 'comments'],
        targets: [{ tenantId: SUR }],
      });
      expect(out.results).toEqual([
        { tenantId: SUR, status: 'UNCHANGED', excluded: [] },
      ]);
      expect(executor.run).not.toHaveBeenCalled();
      expect(events[0]).toMatchObject({ status: 'UNCHANGED', inTx: false });
      const all = await apply({
        changes: ['firstName', 'comments'],
        targets: [
          { tenantId: NORTE, excludeChanges: ['firstName', 'comments'] },
        ],
      });
      expect(all.results[0]).toEqual({
        tenantId: NORTE,
        status: 'UNCHANGED',
        excluded: ['firstName', 'comments'],
      });
    });

    it('token: the preview token applies; a stale one → SKIPPED CONFLICT with the current values, nothing written', async () => {
      const changes = parseCustomerChangeKeys(['firstName', 'phone']);
      const views = fieldViews(changes, snapshots[NORTE]!, true);
      const good = linkedCustomerToken(NORTE, 'c-norte', views);
      const ok = await apply({
        changes: ['firstName', 'phone'],
        targets: [{ tenantId: NORTE, token: good }],
      });
      expect(ok.results[0].status).toBe('APPLIED');

      writes.length = 0;
      events.length = 0;
      const stale = await apply({
        changes: ['firstName', 'phone'],
        targets: [{ tenantId: NORTE, token: 'v1.stale' }],
      });
      expect(stale.results).toEqual([
        {
          tenantId: NORTE,
          status: 'SKIPPED',
          reason: 'CONFLICT',
          fields: {
            firstName: { value: 'Beto' },
            phone: { value: { phoneCountryCode: '52', phone: '5512345678' } },
          },
        },
      ]);
      expect(writes).toEqual([]);
      expect(events[0]).toMatchObject({
        status: 'SKIPPED',
        reason: 'CONFLICT',
      });
    });

    it('CONFLICT values: phone redacted without read:CustomerPhone there; no fields at all without read:Customer there', async () => {
      access[NORTE] = [
        ['read', 'Customer'],
        ['update', 'Customer'],
      ];
      const out = await apply({
        changes: ['phone'],
        targets: [{ tenantId: NORTE, token: 'v1.stale' }],
      });
      expect(out.results[0]).toMatchObject({
        reason: 'CONFLICT',
        fields: { phone: { redacted: true } },
      });
      expect(JSON.stringify(out)).not.toContain('5512345678');

      access[NORTE] = [['update', 'Customer']];
      const blind = await apply({
        changes: ['firstName'],
        targets: [{ tenantId: NORTE, token: 'v1.stale' }],
      });
      expect(blind.results[0]).toEqual({
        tenantId: NORTE,
        status: 'SKIPPED',
        reason: 'CONFLICT',
      });
    });

    it('a phone that cannot be read there is never compared: always written (no UNCHANGED oracle)', async () => {
      access[SUR] = [
        ['read', 'Customer'],
        ['update', 'Customer'],
      ];
      const out = await apply({
        changes: ['phone'],
        targets: [{ tenantId: SUR }],
      });
      expect(out.results[0].status).toBe('APPLIED');
      expect(writes[0].ops).toEqual([
        { op: 'update', dto: { phoneCountryCode: '52', phone: '5512345678' } },
      ]);
    });

    it('the customer left the group before the transaction locked it → SKIPPED NOT_LINKED, nothing written', async () => {
      memberStill = false;
      const out = await apply({
        changes: ['firstName'],
        targets: [{ tenantId: NORTE }],
      });
      expect(out.results).toEqual([
        { tenantId: NORTE, status: 'SKIPPED', reason: 'NOT_LINKED' },
      ]);
      expect(executor.run).not.toHaveBeenCalled();
    });

    it('all or nothing: a failing key rolls the branch back → SKIPPED VALIDATION (code, message); the next branch still applies', async () => {
      executor.run.mockImplementationOnce(() =>
        Promise.reject(
          new InvalidArgumentError('email: bad', 'VALIDATION_ERROR'),
        ),
      );
      snapshots[SUR] = applySnapshot(SUR, { id: 'c-sur', firstName: 'Otro' });
      const out = await apply({
        changes: ['firstName', 'email'],
        targets: [{ tenantId: NORTE }, { tenantId: SUR }],
      });
      expect(out.results).toEqual([
        {
          tenantId: NORTE,
          status: 'SKIPPED',
          reason: 'VALIDATION',
          code: 'VALIDATION_ERROR',
          message: 'email: bad',
        },
        {
          tenantId: SUR,
          status: 'APPLIED',
          applied: ['firstName', 'email'],
          excluded: [],
        },
      ]);
      expect(events.map((e) => [e.targetTenantId, e.status, e.code])).toEqual([
        [NORTE, 'SKIPPED', 'VALIDATION_ERROR'],
        [SUR, 'APPLIED', null],
      ]);
    });

    it('a pet refused there (limit) → SKIPPED VALIDATION with the pet code; an unexpected error → FAILED UNEXPECTED', async () => {
      failWith = new CustomerPetError('PET_LIMIT_REACHED');
      const pets = await apply({
        changes: ['addPet:p-1'],
        targets: [{ tenantId: NORTE }],
      });
      expect(pets.results[0]).toMatchObject({
        status: 'SKIPPED',
        reason: 'VALIDATION',
        code: 'PET_LIMIT_REACHED',
      });
      failWith = new Error('boom');
      const boom = await apply({
        changes: ['firstName'],
        targets: [{ tenantId: NORTE }],
      });
      expect(boom.results).toEqual([
        { tenantId: NORTE, status: 'FAILED', reason: 'UNEXPECTED' },
      ]);
      expect(events.at(-1)).toMatchObject({
        status: 'FAILED',
        reason: 'UNEXPECTED',
      });
    });

    it('addAddress: copies the source address; UNCHANGED when an identical one is already there', async () => {
      const out = await apply({
        changes: ['addAddress:a-1'],
        targets: [{ tenantId: NORTE }],
      });
      expect(out.results[0].status).toBe('APPLIED');
      expect(writes[0].ops).toEqual([
        {
          op: 'addAddress',
          address: expect.objectContaining({ street: 'Calle Uno' }) as unknown,
        },
      ]);
      snapshots[NORTE] = applySnapshot(
        NORTE,
        { id: 'c-norte' },
        { addresses: [address({ id: 'other', street: 'calle uno' })] },
      );
      const again = await apply({
        changes: ['addAddress:a-1'],
        targets: [{ tenantId: NORTE }],
      });
      expect(again.results[0].status).toBe('UNCHANGED');
      expect(store.snapshot).toHaveBeenCalledWith(
        NORTE,
        'c-norte',
        { addresses: true, pets: false },
        true,
      );
    });

    it('addPet: adds the source pet; UNCHANGED when an active pet with the same name is there', async () => {
      const out = await apply({
        changes: ['addPet:p-1'],
        targets: [{ tenantId: NORTE }],
      });
      expect(writes[0].ops).toEqual([
        {
          op: 'addPet',
          pet: expect.objectContaining({ name: 'Firulais' }) as unknown,
        },
      ]);
      expect(out.results[0].status).toBe('APPLIED');
      snapshots[NORTE] = applySnapshot(
        NORTE,
        { id: 'c-norte' },
        { pets: [pet({ id: 'q', name: 'FIRULAIS' })] },
      );
      const again = await apply({
        changes: ['addPet:p-1'],
        targets: [{ tenantId: NORTE }],
      });
      expect(again.results[0].status).toBe('UNCHANGED');
    });

    it('archiveCustomer / restoreCustomer write only where the state differs', async () => {
      snapshots[SUR] = applySnapshot(SUR, {
        id: 'c-sur',
        archivedAt: new Date(),
      });
      const out = await apply({
        changes: ['archiveCustomer'],
        targets: [{ tenantId: NORTE }, { tenantId: SUR }],
      });
      expect(out.results.map((r) => r.status)).toEqual([
        'APPLIED',
        'UNCHANGED',
      ]);
      expect(writes[0].ops).toEqual([{ op: 'archive', actorId: 'u1' }]);
      writes.length = 0;
      const back = await apply({
        changes: ['restoreCustomer'],
        targets: [{ tenantId: NORTE }, { tenantId: SUR }],
      });
      expect(back.results.map((r) => r.status)).toEqual([
        'UNCHANGED',
        'APPLIED',
      ]);
      expect(writes[0].ops).toEqual([{ op: 'restore' }]);
    });

    it('warns POSSIBLE_DUPLICATE_THERE when the written phone / email matches another customer there, and writes anyway', async () => {
      duplicateThere = true;
      snapshots[NORTE] = applySnapshot(NORTE, {
        id: 'c-norte',
        email: 'otro@mail.mx',
      });
      const out = await apply({
        changes: ['email', 'firstName'],
        targets: [{ tenantId: NORTE }],
      });
      expect(out.results[0]).toMatchObject({
        status: 'APPLIED',
        warnings: ['POSSIBLE_DUPLICATE_THERE'],
      });
      expect(store.possibleDuplicateInTx).toHaveBeenCalledWith(
        NORTE,
        'c-norte',
        { phonePairs: [], email: 'roberto@mail.mx' },
      );
      expect(events[0].warnings).toEqual(['POSSIBLE_DUPLICATE_THERE']);

      store.possibleDuplicateInTx.mockClear();
      await apply({ changes: ['comments'], targets: [{ tenantId: NORTE }] });
      expect(store.possibleDuplicateInTx).not.toHaveBeenCalled();
    });

    it('never writes money: the ops carry only §6.1 fields (S8)', async () => {
      await apply({
        changes: [
          'firstName',
          'lastName',
          'phone',
          'email',
          'businessName',
          'rfc',
          'fiscalRegime',
          'fiscalZipCode',
          'billingAddress',
          'comments',
          'globalPriceListId',
          'preferredPaymentMethod',
        ],
        targets: [{ tenantId: NORTE }],
      });
      const text = JSON.stringify(writes);
      for (const money of ['credit', 'storeCredit', 'isTrusted', 'sale']) {
        expect(text).not.toContain(money);
      }
    });
  });
});
