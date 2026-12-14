/**
 * linked-customers / T13b (S6, doc 76 §9.7 «Lectura») — the `customer` block
 * of the draft reads (`GET /sales/drafts/:id` and every draft response,
 * `GET /sales/drafts`) and of the sale detail (`GET /sales/:id`) adds
 * `linkedStoreCredit` from LinkedStoreCreditReader: session sucursal,
 * session client, one batched read for a draft list. Absent without the
 * reader or when it answers nothing for the customer. The paginated sale
 * list (`GET /sales`) is not touched.
 */
import type { LinkedStoreCreditReader } from '../../customer-links/shared-money/linked-store-credit.reader';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  PrismaSaleRepository,
  withLinkedStoreCredit,
} from './prisma-sale.repository';

const BLOCK = {
  totalAvailableCents: 300,
  branches: [
    { tenantId: 't-norte', name: 'Norte', balanceCents: 100, current: true },
    { tenantId: 't-centro', name: 'Centro', balanceCents: 200, current: false },
  ],
};

describe('withLinkedStoreCredit', () => {
  const customer = {
    id: 'c-1',
    firstName: 'Ana',
    lastName: null,
    storeCreditBalanceCents: 100,
  };

  it('adds the block of that customer, keeping every other key', () => {
    expect(withLinkedStoreCredit(customer, new Map([['c-1', BLOCK]]))).toEqual({
      ...customer,
      linkedStoreCredit: BLOCK,
    });
  });

  it('no block / no customer → unchanged (key absent)', () => {
    expect(withLinkedStoreCredit(customer, new Map())).toBe(customer);
    expect(withLinkedStoreCredit(null, new Map([['c-1', BLOCK]]))).toBeNull();
  });
});

describe('PrismaSaleRepository.linkedStoreCreditOf', () => {
  type Internals = {
    linkedStoreCreditOf: (
      ids: ReadonlyArray<string | null | undefined>,
    ) => Promise<Map<string, unknown>>;
  };
  const client = { marker: 'session-client' };
  const tenantPrisma = {
    getClient: () => client,
    getTenantId: () => 't-norte',
  } as unknown as TenantPrismaService;

  it('one batched read of the distinct customers, session sucursal and client', async () => {
    const reader = {
      readMany: jest.fn(() => Promise.resolve(new Map([['c-1', BLOCK]]))),
    };
    const repo = new PrismaSaleRepository(
      tenantPrisma,
      reader as unknown as LinkedStoreCreditReader,
    ) as unknown as Internals;
    const map = await repo.linkedStoreCreditOf(['c-1', null, 'c-2', 'c-1']);
    expect(map.get('c-1')).toEqual(BLOCK);
    expect(reader.readMany).toHaveBeenCalledTimes(1);
    expect(reader.readMany).toHaveBeenCalledWith(
      't-norte',
      ['c-1', 'c-2'],
      client,
    );
  });

  it('no customers or no reader → empty map, nothing read', async () => {
    const reader = { readMany: jest.fn() };
    const repo = new PrismaSaleRepository(
      tenantPrisma,
      reader as unknown as LinkedStoreCreditReader,
    ) as unknown as Internals;
    expect((await repo.linkedStoreCreditOf([null])).size).toBe(0);
    expect(reader.readMany).not.toHaveBeenCalled();
    const legacy = new PrismaSaleRepository(
      tenantPrisma,
    ) as unknown as Internals;
    expect((await legacy.linkedStoreCreditOf(['c-1'])).size).toBe(0);
  });
});
