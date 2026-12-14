/* eslint-disable @typescript-eslint/require-await -- async-shaped test doubles */
/**
 * linked-customers / T13b (S6, doc 76 §9.7 «Lectura») — the «Cobrar todo»
 * preview (`POST /customers/:id/collections/preview`) adds
 * `customer.linkedStoreCredit` from LinkedStoreCreditReader (session
 * sucursal, session client); absent when the reader answers null or is not
 * provided.
 */
import { CustomerCollectionService } from './customer-collection.service';
import type { ICustomerCollectionRepository } from './domain/customer-collection.repository';

const TENANT = 'tenant-1';
const CUSTOMER = 'cust-1';
const NOW = new Date('2026-11-25T18:00:00.000Z');

const BLOCK = {
  totalAvailableCents: 700,
  branches: [
    { tenantId: TENANT, name: 'Norte', balanceCents: 200, current: true },
    { tenantId: 't-centro', name: 'Centro', balanceCents: 500, current: false },
  ],
};

function harness(reader?: { read: jest.Mock }) {
  const collections: ICustomerCollectionRepository = {
    findCustomer: jest.fn(async () => ({ id: CUSTOMER, name: 'Ana López' })),
    findOpenDebtSales: jest.fn(async () => [
      {
        saleId: 'A',
        customerId: CUSTOMER,
        status: 'CONFIRMED',
        folio: 'V-A',
        confirmedAt: new Date('2026-10-01T15:00:00.000Z'),
        dueDate: null,
        totalCents: 300,
        paidCents: 0,
        debtCents: 300,
        paymentStatus: 'CREDIT',
      },
    ]),
    findSalesByIds: jest.fn(async () => []),
    sumOpenDebt: jest.fn(async () => 300),
    insertCollection: jest.fn(),
  } as unknown as ICustomerCollectionRepository;
  const client = { marker: 'session-client' };
  const tenantPrisma = {
    getClient: () => client,
    getTenantId: () => TENANT,
  };
  const resolver = { resolveActive: jest.fn() };
  const service = new CustomerCollectionService(
    {} as never,
    collections,
    {} as never,
    tenantPrisma as never,
    resolver as never,
    undefined,
    () => NOW,
    undefined,
    undefined,
    reader as never,
  );
  return { service, client };
}

describe('CustomerCollectionService.preview — linkedStoreCredit', () => {
  it('adds customer.linkedStoreCredit from the reader (session sucursal and client)', async () => {
    const reader = { read: jest.fn(async () => BLOCK) };
    const { service, client } = harness(reader);
    const res = await service.preview(CUSTOMER, {});
    expect(res.customer).toEqual({
      id: CUSTOMER,
      name: 'Ana López',
      linkedStoreCredit: BLOCK,
    });
    expect(reader.read).toHaveBeenCalledWith(TENANT, CUSTOMER, client);
    expect(res.debtCents).toBe(300);
  });

  it('reader null or absent → customer is { id, name } exactly', async () => {
    const off = harness({ read: jest.fn(async () => null) });
    expect((await off.service.preview(CUSTOMER, {})).customer).toEqual({
      id: CUSTOMER,
      name: 'Ana López',
    });
    const legacy = harness();
    expect((await legacy.service.preview(CUSTOMER, {})).customer).toEqual({
      id: CUSTOMER,
      name: 'Ana López',
    });
  });
});
