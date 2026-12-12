/**
 * linked-customers / T6 (S5, doc 76 §5.5 / doc 75 §6.4) — `DELETE
 * /customers/:id/link`: the session customer leaves its group (update:Customer
 * in the session branch only, the route guard). Customer-detail 404 when it
 * does not exist; 404 CUSTOMER_NOT_LINKED without a real group; otherwise,
 * in ONE transaction under the customer lock then the group lock: the UNLINK
 * audit row (source = target = this customer), its member row, and the
 * dissolve of a group left with ≤ 1 member.
 */
import { NotFoundException } from '@nestjs/common';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import { CUSTOMER_NOT_LINKED } from './customer-not-linked';
import type {
  CustomerUnlinkStore,
  UnlinkMembership,
} from './customer-unlink.store';
import { CustomerUnlinker } from './customer-unlinker';

const TX = { tx: true };

function fakeStore(
  options: { exists?: boolean; membership?: UnlinkMembership | null } = {},
) {
  const calls: string[] = [];
  const store = {
    calls,
    customerExists: jest.fn(() => Promise.resolve(options.exists ?? true)),
    transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) => {
      calls.push('begin');
      return fn(TX);
    }),
    lockCustomer: jest.fn(() => {
      calls.push('lockCustomer');
      return Promise.resolve();
    }),
    lockedMembership: jest.fn(() => {
      calls.push('lockedMembership');
      return Promise.resolve(
        options.membership === undefined
          ? {
              groupId: 'g-1',
              members: [
                { tenantId: 't-centro', customerId: 'c-centro' },
                { tenantId: 't-norte', customerId: 'c-norte' },
              ],
            }
          : options.membership,
      );
    }),
    recordUnlink: jest.fn(() => {
      calls.push('recordUnlink');
      return Promise.resolve();
    }),
    removeMember: jest.fn(() => {
      calls.push('removeMember');
      return Promise.resolve(true);
    }),
  };
  return store;
}

const unlinker = (store: ReturnType<typeof fakeStore>) =>
  new CustomerUnlinker(store as unknown as CustomerUnlinkStore);

describe('CustomerUnlinker (linked-customers T6, doc 76 §5.5)', () => {
  it('locks the customer, then its group, audits UNLINK (source = target = this customer) and removes the member', async () => {
    const store = fakeStore();

    await unlinker(store).unlink('u1', 't-centro', 'c-centro');

    expect(store.calls).toEqual([
      'begin',
      'lockCustomer',
      'lockedMembership',
      'recordUnlink',
      'removeMember',
    ]);
    const ref = { tenantId: 't-centro', customerId: 'c-centro' };
    expect(store.customerExists).toHaveBeenCalledWith('t-centro', 'c-centro');
    expect(store.lockCustomer).toHaveBeenCalledWith(TX, ref);
    expect(store.lockedMembership).toHaveBeenCalledWith(TX, ref);
    expect(store.recordUnlink).toHaveBeenCalledWith(TX, {
      groupId: 'g-1',
      actorId: 'u1',
      tenantId: 't-centro',
      customerId: 'c-centro',
    });
    expect(store.removeMember).toHaveBeenCalledWith(TX, 'g-1', ref);
  });

  it('answers the customer-detail 404 when the customer is not of the session branch', async () => {
    const store = fakeStore({ exists: false });

    await expect(
      unlinker(store).unlink('u1', 't-centro', 'c-x'),
    ).rejects.toBeInstanceOf(EntityNotFoundError);
    expect(store.transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['no group', null],
    [
      'a group of one',
      {
        groupId: 'g-1',
        members: [{ tenantId: 't-centro', customerId: 'c-centro' }],
      },
    ],
  ])('404 CUSTOMER_NOT_LINKED with %s; writes nothing', async (_l, m) => {
    const store = fakeStore({ membership: m });

    let error: unknown;
    try {
      await unlinker(store).unlink('u1', 't-centro', 'c-centro');
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(NotFoundException);
    expect(
      ((error as NotFoundException).getResponse() as { code: string }).code,
    ).toBe(CUSTOMER_NOT_LINKED);
    expect(store.recordUnlink).not.toHaveBeenCalled();
    expect(store.removeMember).not.toHaveBeenCalled();
  });
});
