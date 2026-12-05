/**
 * audit-fixes D14 / CLIENTES-01 — `DELETE /customers/:id` is refused while the
 * customer still owes money (owner: «Bloquear el borrado mientras deba; ofrecer
 * “Archivar”»). Open debt = Σ `openDebtCents` of its CONFIRMED sales, the same
 * definition as the listing metrics. The check runs inside the delete
 * transaction, after the customer and sale rows are locked.
 */
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  CUSTOMER_HAS_OPEN_DEBT,
  CustomerHasOpenDebtError,
} from '../domain/customer-has-open-debt.error';
import { PrismaCustomerRepository } from './prisma-customer.repository';

function makeRepo(openDebtCents: number | null) {
  const calls: string[] = [];
  const client = {
    $queryRaw: jest.fn(() => {
      calls.push('lock');
      return Promise.resolve([]);
    }),
    sale: {
      aggregate: jest.fn(() => {
        calls.push('debtGuard');
        return Promise.resolve({ _sum: { openDebtCents } });
      }),
    },
    backorder: {
      findFirst: jest.fn(() => {
        calls.push('backorderGuard');
        return Promise.resolve(null);
      }),
      deleteMany: jest.fn(() => Promise.resolve({ count: 0 })),
    },
    customer: {
      delete: jest.fn(() => {
        calls.push('deleteCustomer');
        return Promise.resolve({});
      }),
    },
  };
  const tenantPrisma = {
    getClient: jest.fn(() => client),
    getTenantId: jest.fn(() => 'tenant-1'),
    runInTransaction: jest.fn((work: () => Promise<unknown>) => work()),
  };
  const repo = new PrismaCustomerRepository(
    tenantPrisma as unknown as TenantPrismaService,
  );
  return { repo, client, calls };
}

describe('PrismaCustomerRepository.delete — open debt (D14)', () => {
  it('refuses with CUSTOMER_HAS_OPEN_DEBT (409) and deletes nothing while a confirmed sale is owed', async () => {
    const { repo, client } = makeRepo(3900);

    const error = await repo.delete('cust-1').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CustomerHasOpenDebtError);
    expect(error).toMatchObject({ code: CUSTOMER_HAS_OPEN_DEBT });
    expect(client.customer.delete).not.toHaveBeenCalled();
    expect(client.backorder.deleteMany).not.toHaveBeenCalled();
  });

  it('sums openDebtCents over the customer CONFIRMED sales, after the row locks', async () => {
    const { repo, client, calls } = makeRepo(0);

    await repo.delete('cust-1');

    expect(client.sale.aggregate).toHaveBeenCalledWith({
      where: { customerId: 'cust-1', status: 'CONFIRMED' },
      _sum: { openDebtCents: true },
    });
    expect(calls).toEqual([
      'lock',
      'lock',
      'lock',
      'debtGuard',
      'backorderGuard',
      'deleteCustomer',
    ]);
  });

  it.each([0, null])(
    'deletes as before when the open debt is %p',
    async (openDebtCents) => {
      const { repo, client } = makeRepo(openDebtCents);
      await repo.delete('cust-1');
      expect(client.customer.delete).toHaveBeenCalledWith({
        where: { id: 'cust-1' },
      });
    },
  );
});
