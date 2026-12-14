/**
 * linked-customers / T8 (S2, S8, doc 76 §6) — the writes of ONE target run
 * through the normal customer / pet paths, inside the caller's target
 * transaction.
 */
import { CustomerPetError } from '../../customer-pets/domain/customer-pet-error';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { CustomerApplyExecutor } from './customer-apply.executor';
import { addressView } from './customer-change-handlers';
import { address, pet } from './test-support/customer-apply-fixture';

describe('CustomerApplyExecutor', () => {
  const order: string[] = [];
  const customers = {
    update: jest.fn((id: string, dto: object) => {
      order.push(`update:${JSON.stringify(dto)}`);
      return Promise.resolve({ id });
    }),
    archive: jest.fn(() => {
      order.push('archive');
      return Promise.resolve({});
    }),
    restore: jest.fn(() => {
      order.push('restore');
      return Promise.resolve({});
    }),
    addAddress: jest.fn(),
  };
  const pets = {
    create: jest.fn(() => {
      order.push('pet');
      return Promise.resolve({ warnings: [] });
    }),
  };
  const store = {
    setPaymentMethodInTx: jest.fn(() => {
      order.push('payment');
      return Promise.resolve();
    }),
    createAddressInTx: jest.fn(() => {
      order.push('address');
      return Promise.resolve();
    }),
  };
  const tenantPrisma = {
    isInTransaction: jest.fn(() => true),
    getTenantId: jest.fn(() => 't-2'),
  };
  const executor = new CustomerApplyExecutor(
    customers as never,
    pets as never,
    store as never,
    tenantPrisma as never,
  );

  beforeEach(() => {
    order.length = 0;
    jest.clearAllMocks();
    tenantPrisma.isInTransaction.mockReturnValue(true);
  });

  it('refuses to write outside the target transaction', async () => {
    tenantPrisma.isInTransaction.mockReturnValue(false);
    await expect(
      executor.run('c-2', [{ op: 'update', dto: { firstName: 'Beto' } }]),
    ).rejects.toThrow(/inside the target transaction/);
    expect(customers.update).not.toHaveBeenCalled();
  });

  it('merges the field keys into ONE CustomersService.update, then payment method, addresses, pets and archive state', async () => {
    await executor.run('c-2', [
      { op: 'archive', actorId: 'u1' },
      { op: 'addPet', pet: { ...pet(), id: undefined } as never },
      { op: 'addAddress', address: addressView(address()) },
      { op: 'paymentMethod', value: 'CARD' },
      { op: 'update', dto: { firstName: 'Beto' } },
      { op: 'update', dto: { phoneCountryCode: '52', phone: '5511111111' } },
    ]);
    expect(customers.update).toHaveBeenCalledTimes(1);
    expect(customers.update).toHaveBeenCalledWith('c-2', {
      firstName: 'Beto',
      phoneCountryCode: '52',
      phone: '5511111111',
    });
    expect(order).toEqual([
      'update:{"firstName":"Beto","phoneCountryCode":"52","phone":"5511111111"}',
      'payment',
      'address',
      'pet',
      'archive',
    ]);
    expect(store.setPaymentMethodInTx).toHaveBeenCalledWith(
      't-2',
      'c-2',
      'CARD',
    );
    expect(customers.archive).toHaveBeenCalledWith('c-2', 'u1');
    // The address goes through the store's in-transaction insert (the
    // service's addAddress uses the root client and would not roll back).
    expect(customers.addAddress).not.toHaveBeenCalled();
  });

  it('creates the pet through CustomerPetsService.create (POST /customers/:id/pets) without empty fields', async () => {
    await executor.run('c-2', [
      {
        op: 'addPet',
        pet: {
          name: 'Firulais',
          species: 'DOG',
          speciesOther: null,
          breed: ' ',
          size: null,
          birthDate: '2020-05-01',
          birthDatePrecision: null,
          allergies: null,
          notes: 'Muerde',
        },
      },
    ]);
    expect(pets.create).toHaveBeenCalledWith(
      'c-2',
      {
        name: 'Firulais',
        species: 'DOG',
        birthDate: '2020-05-01',
        birthDatePrecision: 'EXACT',
        notes: 'Muerde',
      },
      'POS',
    );
  });

  it('restores through CustomersService.restore', async () => {
    await executor.run('c-2', [{ op: 'restore' }]);
    expect(customers.restore).toHaveBeenCalledWith('c-2');
  });

  it('validates the PATCH body like the route (invalid email → InvalidArgumentError, nothing written)', async () => {
    await expect(
      executor.run('c-2', [{ op: 'update', dto: { email: 'no-es-correo' } }]),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(customers.update).not.toHaveBeenCalled();
  });

  it('validates the address like POST /customers/:id/addresses', async () => {
    await expect(
      executor.run('c-2', [
        {
          op: 'addAddress',
          address: addressView(address({ street: 'x'.repeat(201) })),
        },
      ]),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(store.createAddressInTx).not.toHaveBeenCalled();
  });

  it('lets a pet error surface (the caller rolls the branch back)', async () => {
    pets.create.mockRejectedValueOnce(
      new CustomerPetError('PET_LIMIT_REACHED'),
    );
    await expect(
      executor.run('c-2', [
        { op: 'update', dto: { firstName: 'Beto' } },
        { op: 'addPet', pet: { ...pet() } as never },
      ]),
    ).rejects.toBeInstanceOf(CustomerPetError);
  });
});
