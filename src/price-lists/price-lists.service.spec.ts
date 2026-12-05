import { PriceListsService } from './price-lists.service';
import {
  BusinessRuleViolationError,
  EntityAlreadyExistsError,
  EntityNotFoundError,
} from '../shared/domain/domain-error';

function makeService(prisma: any, tenantPrisma?: any) {
  return new PriceListsService(
    prisma,
    tenantPrisma ?? { getTenantId: jest.fn().mockReturnValue('tenant-1') },
  );
}

type CreateFixture = {
  globalPriceList: { findUnique: jest.Mock };
  $executeRaw?: jest.Mock;
  $transaction?: (
    work: (tx: CreateFixture) => Promise<unknown>,
  ) => Promise<unknown>;
};
function makeCreateService(prisma: CreateFixture) {
  let current = prisma;
  const tenant = {
    getTenantId: () => 'tenant-1',
    getClient: () => current,
    runInTransaction: async (work: () => Promise<unknown>) => {
      const run = async (tx: CreateFixture) => {
        tx.$executeRaw = jest.fn().mockResolvedValue(0);
        tx.globalPriceList.findUnique = prisma.globalPriceList.findUnique;
        current = tx;
        try {
          return await work();
        } finally {
          current = prisma;
        }
      };
      return prisma.$transaction ? prisma.$transaction(run) : run(prisma);
    },
  };
  type Args = ConstructorParameters<typeof PriceListsService>;
  return new PriceListsService(
    prisma as unknown as Args[0],
    tenant as unknown as Args[1],
  );
}

describe('PriceListsService', () => {
  it('findAll should return all global price lists (no tenant filter)', async () => {
    const prisma = {
      globalPriceList: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'publico', name: 'PUBLICO', isDefault: true },
          { id: 'mayoreo', name: 'Mayoreo', isDefault: false },
        ]),
      },
    } as any;

    const service = makeService(prisma);
    const result = await service.findAll();

    expect(result).toHaveLength(2);
    expect(result[0].name).toBe('PUBLICO');
    expect(prisma.globalPriceList.findMany).toHaveBeenCalledWith({
      orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
    });
  });

  it('create should create global list and initialize tenant-scoped product/variant matrix in 0', async () => {
    const tx = {
      globalPriceList: {
        create: jest.fn().mockResolvedValue({
          id: 'gl-1',
          name: 'Mayorista',
          isDefault: false,
        }),
      },
      product: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'p1', hasVariants: true },
          { id: 'p2', hasVariants: false },
        ]),
      },
      priceList: {
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 'pl-p1', productId: 'p1' }]),
      },
      variant: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'v1', productId: 'p1' },
          { id: 'v2', productId: 'p1' },
        ]),
      },
      variantPrice: {
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    } as any;

    const prisma = {
      globalPriceList: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    } as any;

    const service = makeCreateService(prisma as CreateFixture);
    const created = await service.create({ name: '  Mayorista  ' });

    expect(created.name).toBe('Mayorista');

    // GlobalPriceList.create should NOT have tenantId
    expect(tx.globalPriceList.create).toHaveBeenCalledWith({
      data: { name: 'Mayorista' },
    });

    // PriceList (tenant-scoped) should still have tenantId
    expect(tx.priceList.createMany).toHaveBeenCalledWith({
      data: [
        {
          productId: 'p1',
          globalPriceListId: 'gl-1',
          priceCents: 0,
          tenantId: 'tenant-1',
        },
        {
          productId: 'p2',
          globalPriceListId: 'gl-1',
          priceCents: 0,
          tenantId: 'tenant-1',
        },
      ],
    });

    // VariantPrice (tenant-scoped) should still have tenantId
    expect(tx.variantPrice.createMany).toHaveBeenCalledWith({
      data: [
        {
          variantId: 'v1',
          priceListId: 'pl-p1',
          priceCents: 0,
          tenantId: 'tenant-1',
        },
        {
          variantId: 'v2',
          priceListId: 'pl-p1',
          priceCents: 0,
          tenantId: 'tenant-1',
        },
      ],
    });
  });

  it('create should query products scoped to current tenant', async () => {
    const tx = {
      globalPriceList: {
        create: jest
          .fn()
          .mockResolvedValue({ id: 'gl-1', name: 'VIP', isDefault: false }),
      },
      product: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    } as any;

    const prisma = {
      globalPriceList: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    } as any;

    const service = makeCreateService(prisma as CreateFixture);
    await service.create({ name: 'VIP' });

    expect(tx.product.findMany).toHaveBeenCalledWith({
      where: { tenantId: 'tenant-1' },
      select: { id: true, hasVariants: true },
    });
  });

  it('D33: create stores a trimmed customer-facing name (blank clears to null)', async () => {
    const makeTx = () =>
      ({
        globalPriceList: {
          create: jest.fn().mockResolvedValue({ id: 'gl-1', name: 'VIP' }),
        },
        product: { findMany: jest.fn().mockResolvedValue([]) },
      }) as any;
    const tx = makeTx();
    const prisma = {
      globalPriceList: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    } as any;
    await makeCreateService(prisma as CreateFixture).create({
      name: 'VIP',
      customerFacingName: '  Precio cliente frecuente ',
    });
    expect(tx.globalPriceList.create).toHaveBeenCalledWith({
      data: { name: 'VIP', customerFacingName: 'Precio cliente frecuente' },
    });

    const blankTx = makeTx();
    const blankPrisma = {
      globalPriceList: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: any) => cb(blankTx)),
    } as any;
    await makeCreateService(blankPrisma as CreateFixture).create({
      name: 'VIP',
      customerFacingName: '   ',
    });
    expect(blankTx.globalPriceList.create).toHaveBeenCalledWith({
      data: { name: 'VIP', customerFacingName: null },
    });
  });

  it('create should reject duplicated global list name', async () => {
    const prisma = {
      globalPriceList: {
        findUnique: jest.fn().mockResolvedValue({ id: 'gl-1' }),
      },
    } as any;

    const service = makeCreateService(prisma as CreateFixture);

    await expect(service.create({ name: 'PUBLICO' })).rejects.toThrow(
      EntityAlreadyExistsError,
    );
  });

  it('remove should delete non-default global list', async () => {
    const prisma = {
      globalPriceList: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'gl-2', isDefault: false }),
        delete: jest.fn().mockResolvedValue({ id: 'gl-2' }),
      },
    } as any;

    const service = makeService(prisma, {
      getClient: () => ({
        ...(prisma as object),
        $executeRaw: jest.fn().mockResolvedValue(0),
      }),
      runInTransaction: (work: () => Promise<unknown>) => work(),
    });
    await service.remove('gl-2');

    expect(prisma.globalPriceList.delete).toHaveBeenCalledWith({
      where: { id: 'gl-2' },
    });
  });

  it('remove should reject default PUBLICO list', async () => {
    const prisma = {
      globalPriceList: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'gl-publico', isDefault: true }),
        delete: jest.fn(),
      },
    } as any;

    const service = makeService(prisma, {
      getClient: () => ({
        ...(prisma as object),
        $executeRaw: jest.fn().mockResolvedValue(0),
      }),
      runInTransaction: (work: () => Promise<unknown>) => work(),
    });

    await expect(service.remove('gl-publico')).rejects.toThrow(
      BusinessRuleViolationError,
    );
    expect(prisma.globalPriceList.delete).not.toHaveBeenCalled();
  });

  it('update should rename non-default list', async () => {
    const prisma = {
      globalPriceList: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({ id: 'gl-2', isDefault: false })
          .mockResolvedValueOnce(null),
        update: jest.fn().mockResolvedValue({
          id: 'gl-2',
          name: 'Minorista',
          isDefault: false,
        }),
      },
    } as any;

    const service = makeService(prisma);
    const updated = await service.update('gl-2', { name: '  Minorista ' });

    expect(updated.name).toBe('Minorista');
    expect(prisma.globalPriceList.update).toHaveBeenCalledWith({
      where: { id: 'gl-2' },
      data: { name: 'Minorista' },
    });
  });

  it('update should reject rename on default PUBLICO list', async () => {
    const prisma = {
      globalPriceList: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'gl-publico', isDefault: true }),
        update: jest.fn(),
      },
    } as any;

    const service = makeService(prisma);

    await expect(
      service.update('gl-publico', { name: 'PUBLICO 2' }),
    ).rejects.toThrow(BusinessRuleViolationError);
    expect(prisma.globalPriceList.update).not.toHaveBeenCalled();
  });

  it('D33: update sets the customer-facing name even on the default PUBLICO list', async () => {
    const prisma = {
      globalPriceList: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'gl-publico', isDefault: true }),
        update: jest.fn().mockResolvedValue({
          id: 'gl-publico',
          name: 'PUBLICO',
          customerFacingName: 'Precio regular',
        }),
      },
    } as any;

    const updated = await makeService(prisma).update('gl-publico', {
      customerFacingName: ' Precio regular ',
    });

    expect(updated.customerFacingName).toBe('Precio regular');
    expect(prisma.globalPriceList.update).toHaveBeenCalledWith({
      where: { id: 'gl-publico' },
      data: { customerFacingName: 'Precio regular' },
    });
  });

  it('D33: renaming PUBLICO stays forbidden even alongside a customer-facing name', async () => {
    const prisma = {
      globalPriceList: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'gl-publico', isDefault: true }),
        update: jest.fn(),
      },
    } as any;

    await expect(
      makeService(prisma).update('gl-publico', {
        name: 'Otro',
        customerFacingName: 'Precio regular',
      }),
    ).rejects.toThrow(BusinessRuleViolationError);
    expect(prisma.globalPriceList.update).not.toHaveBeenCalled();
  });

  it('D33: explicit null or blank clears the customer-facing name', async () => {
    for (const value of [null, '  ']) {
      const prisma = {
        globalPriceList: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ id: 'gl-2', isDefault: false }),
          update: jest.fn().mockResolvedValue({ id: 'gl-2' }),
        },
      } as any;
      await makeService(prisma).update('gl-2', { customerFacingName: value });
      expect(prisma.globalPriceList.update).toHaveBeenCalledWith({
        where: { id: 'gl-2' },
        data: { customerFacingName: null },
      });
    }
  });

  it('update should fail for missing list', async () => {
    const prisma = {
      globalPriceList: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
    } as any;

    const service = makeService(prisma);

    await expect(service.update('missing', { name: 'X' })).rejects.toThrow(
      EntityNotFoundError,
    );
  });
});
