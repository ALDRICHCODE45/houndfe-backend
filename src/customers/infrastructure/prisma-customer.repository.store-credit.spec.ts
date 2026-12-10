/**
 * bot-sale-cancel / S11 follow-up (owner 2026-12-10: «¿Se puede borrar un
 * cliente que tiene saldo a favor? — No, bloquear mientras tenga saldo») —
 * `DELETE /customers/:id` is refused while `storeCreditBalanceCents > 0`
 * with 409 CUSTOMER_HAS_STORE_CREDIT {balanceCents, details.balanceCents}.
 * The balance is read from the customer row locked `FOR UPDATE` (the first
 * lock of the delete, the same row the store credit ledger locks first), so
 * a concurrent credit cannot slip in after the check.
 */
import { HttpStatus } from '@nestjs/common';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  CUSTOMER_HAS_STORE_CREDIT,
  CustomerHasStoreCreditError,
} from '../domain/customer-has-store-credit.error';
import { PrismaCustomerRepository } from './prisma-customer.repository';

function makeRepo(balance: number | undefined) {
  const sql: string[] = [];
  let lockCalls = 0;
  const client = {
    $queryRaw: jest.fn((strings: TemplateStringsArray) => {
      sql.push(strings.join('?'));
      lockCalls += 1;
      // The first lock is the customer row.
      return Promise.resolve(
        lockCalls === 1 && balance !== undefined
          ? [{ id: 'cust-1', storeCreditBalanceCents: balance }]
          : [],
      );
    }),
    sale: {
      aggregate: jest.fn(() => Promise.resolve({ _sum: { openDebtCents: 0 } })),
    },
    backorder: {
      findFirst: jest.fn(() => Promise.resolve(null)),
      deleteMany: jest.fn(() => Promise.resolve({ count: 0 })),
    },
    customer: {
      delete: jest.fn(() => Promise.resolve({})),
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
  return { repo, client, sql };
}

describe('PrismaCustomerRepository.delete — store credit balance (S11)', () => {
  it('refuses with 409 CUSTOMER_HAS_STORE_CREDIT {balanceCents} and deletes nothing while the balance is positive', async () => {
    const { repo, client } = makeRepo(12500);

    const error = await repo.delete('cust-1').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CustomerHasStoreCreditError);
    const httpError = error as CustomerHasStoreCreditError;
    expect(httpError.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(httpError.getResponse()).toMatchObject({
      statusCode: 409,
      error: CUSTOMER_HAS_STORE_CREDIT,
      balanceCents: 12500,
      details: { balanceCents: 12500 },
    });
    expect(client.customer.delete).not.toHaveBeenCalled();
    expect(client.backorder.deleteMany).not.toHaveBeenCalled();
  });

  it('reads the balance from the customer row locked FOR UPDATE (the first lock)', async () => {
    const { repo, sql } = makeRepo(0);

    await repo.delete('cust-1');

    expect(sql[0]).toContain('"storeCreditBalanceCents"');
    expect(sql[0]).toContain('FROM customers');
    expect(sql[0]).toContain('FOR UPDATE');
  });

  it.each([0, undefined])(
    'deletes as before when the balance is %p',
    async (balance) => {
      const { repo, client } = makeRepo(balance);
      await repo.delete('cust-1');
      expect(client.customer.delete).toHaveBeenCalledWith({
        where: { id: 'cust-1' },
      });
    },
  );
});
