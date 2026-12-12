/**
 * linked-customers / T12 (S6, doc 76 §9.4) — GET / PUT
 * /business-settings/linked-customers: the read view, the «key in EVERY
 * active sucursal» rule (403 NO_PERMISSION_IN_ALL_BRANCHES with the list)
 * and the audited, no-op-free update.
 */
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { AppAbility } from '../auth/authorization/domain/permission';
import type { BranchAuthority } from '../product-links/branch-authority';
import { BusinessSettingsService } from './business-settings.service';
import type {
  BusinessSettingsStore,
  StoredLinkedCustomerMoneySettings,
} from './business-settings.store';
import { NO_PERMISSION_IN_ALL_BRANCHES } from './linked-customer-money-settings';

const ability = (grants: Array<[string, string]>): AppAbility => {
  const builder = new AbilityBuilder<AppAbility>(createMongoAbility);
  for (const [action, subject] of grants)
    builder.can(action as never, subject as never);
  return builder.build();
};
const KEY: [string, string] = ['update', 'LinkedCustomerMoneySettings'];

const UPDATED_AT = new Date('2026-12-12T10:00:00.000Z');

function harness(
  options: {
    stored?: StoredLinkedCustomerMoneySettings | null;
    branches?: Array<{ tenantId: string; name: string }>;
    access?: Record<
      string,
      'NOT_A_MEMBER' | 'TENANT_INACTIVE' | Array<[string, string]>
    >;
  } = {},
) {
  const stored =
    options.stored === undefined
      ? {
          sharedStoreCredit: false,
          sharedCredit: false,
          updatedAt: UPDATED_AT,
          updatedBy: null,
        }
      : options.stored;
  const writes: unknown[] = [];
  const store = {
    read: jest.fn(() => Promise.resolve(stored)),
    activeBranches: jest.fn(() =>
      Promise.resolve(
        options.branches ?? [
          { tenantId: 't-centro', name: 'Centro' },
          { tenantId: 't-norte', name: 'Norte' },
        ],
      ),
    ),
    update: jest.fn(
      (input: {
        actorId: string;
        patch: { sharedStoreCredit?: boolean; sharedCredit?: boolean };
      }) => {
        writes.push(input);
        return Promise.resolve({
          sharedStoreCredit:
            input.patch.sharedStoreCredit ?? stored?.sharedStoreCredit ?? false,
          sharedCredit:
            input.patch.sharedCredit ?? stored?.sharedCredit ?? false,
          updatedAt: UPDATED_AT,
          updatedBy: { userId: input.actorId, name: 'Dueña' },
        });
      },
    ),
  };
  const access = options.access ?? {};
  const authority = {
    accessIn: jest.fn((_userId: string, tenantId: string) => {
      const entry = access[tenantId] ?? [KEY];
      if (entry === 'NOT_A_MEMBER' || entry === 'TENANT_INACTIVE') {
        return Promise.resolve({ kind: entry });
      }
      return Promise.resolve({ kind: 'OK', ability: ability(entry) });
    }),
  };
  const service = new BusinessSettingsService(
    store as unknown as BusinessSettingsStore,
    authority as unknown as BranchAuthority,
  );
  return { service, store, authority, writes };
}

describe('BusinessSettingsService — GET linked-customers (§9.4)', () => {
  it('returns the stored flags, updatedAt ISO and updatedBy', async () => {
    const h = harness({
      stored: {
        sharedStoreCredit: true,
        sharedCredit: false,
        updatedAt: UPDATED_AT,
        updatedBy: { userId: 'u-1', name: 'Dueña' },
      },
    });
    await expect(h.service.getLinkedCustomers()).resolves.toEqual({
      sharedStoreCredit: true,
      sharedCredit: false,
      updatedAt: '2026-12-12T10:00:00.000Z',
      updatedBy: { userId: 'u-1', name: 'Dueña' },
    });
  });

  it('a missing row reads as both switches off (per sucursal)', async () => {
    const h = harness({ stored: null });
    await expect(h.service.getLinkedCustomers()).resolves.toEqual({
      sharedStoreCredit: false,
      sharedCredit: false,
      updatedAt: null,
      updatedBy: null,
    });
  });
});

describe('BusinessSettingsService — PUT linked-customers (§9.4)', () => {
  it('with the key in every active sucursal: writes the patch (audited by the store) and answers the new view', async () => {
    const h = harness();
    const view = await h.service.updateLinkedCustomers('u-1', {
      sharedCredit: true,
    });
    expect(view).toEqual({
      sharedStoreCredit: false,
      sharedCredit: true,
      updatedAt: '2026-12-12T10:00:00.000Z',
      updatedBy: { userId: 'u-1', name: 'Dueña' },
    });
    expect(h.writes).toEqual([
      { actorId: 'u-1', patch: { sharedCredit: true } },
    ]);
    expect(h.authority.accessIn.mock.calls).toEqual([
      ['u-1', 't-centro'],
      ['u-1', 't-norte'],
    ]);
  });

  it('403 NO_PERMISSION_IN_ALL_BRANCHES listing every active sucursal without the key (no membership, no grant), nothing written', async () => {
    const h = harness({
      branches: [
        { tenantId: 't-centro', name: 'Centro' },
        { tenantId: 't-norte', name: 'Norte' },
        { tenantId: 't-sur', name: 'Sur' },
      ],
      access: {
        't-norte': [['read', 'Customer']],
        't-sur': 'NOT_A_MEMBER',
      },
    });
    const error = await h.service
      .updateLinkedCustomers('u-1', { sharedCredit: true })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toEqual({
      statusCode: 403,
      error: NO_PERMISSION_IN_ALL_BRANCHES,
      code: NO_PERMISSION_IN_ALL_BRANCHES,
      message:
        'update:LinkedCustomerMoneySettings is required in every active branch',
      branches: [
        { tenantId: 't-norte', name: 'Norte' },
        { tenantId: 't-sur', name: 'Sur' },
      ],
    });
    expect(h.store.update).not.toHaveBeenCalled();
  });

  it('a sucursal deactivated meanwhile (TENANT_INACTIVE) is not required', async () => {
    const h = harness({ access: { 't-norte': 'TENANT_INACTIVE' } });
    await h.service.updateLinkedCustomers('u-1', { sharedCredit: true });
    expect(h.store.update).toHaveBeenCalled();
  });

  it('manage:all in a sucursal counts as holding the key (CASL)', async () => {
    const h = harness({ access: { 't-norte': [['manage', 'all']] } });
    await h.service.updateLinkedCustomers('u-1', { sharedStoreCredit: true });
    expect(h.store.update).toHaveBeenCalled();
  });

  it('400 without any switch in the body; nothing checked nor written', async () => {
    const h = harness();
    await expect(
      h.service.updateLinkedCustomers('u-1', {}),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(h.authority.accessIn).not.toHaveBeenCalled();
    expect(h.store.update).not.toHaveBeenCalled();
  });
});
