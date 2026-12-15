import { CustomersService } from './customers.service';
import { Customer } from './domain/customer.entity';
import type { PrismaService } from '../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';

function makeCustomerRecord(id: string) {
  const now = new Date();
  return {
    id,
    firstName: 'Ada',
    lastName: null,
    phoneCountryCode: null,
    phone: null,
    email: null,
    globalPriceListId: null,
    comments: null,
    businessName: null,
    fiscalZipCode: null,
    rfc: null,
    fiscalRegime: null,
    billingStreet: null,
    billingExteriorNumber: null,
    billingInteriorNumber: null,
    billingZipCode: null,
    billingNeighborhood: null,
    billingMunicipality: null,
    billingCity: null,
    billingState: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeService() {
  const tenantClient = {
    // audit-fixes CLIENTES-05: own-field search ids (raw, folded SQL).
    $queryRaw: jest.fn().mockResolvedValue([]),
    customer: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      // move-user-customer / T7 — restore's CUSTOMER_MOVED check.
      findFirst: jest.fn().mockResolvedValue(null),
    },
    customerAddress: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    // move-user-customer / T7 — detail movedTo / movedFrom (none here).
    customerMove: { findFirst: jest.fn().mockResolvedValue(null) },
    tenant: { findMany: jest.fn().mockResolvedValue([]) },
  };

  const customerRepo = {
    findById: jest.fn(),
    findAll: jest.fn(),
    findByPhone: jest.fn(),
    save: jest.fn(),
    delete: jest.fn(),
  };

  const prisma = {
    customer: {
      create: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
    },
    customerAddress: {
      create: jest.fn(),
      createMany: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
  };
  const prismaClient = {
    ...prisma,
    $transaction: jest.fn((work: (tx: typeof prisma) => Promise<unknown>) =>
      work(prisma),
    ),
  };

  const tenantPrisma = {
    getClient: jest.fn().mockReturnValue(tenantClient),
    getTenantId: jest.fn().mockReturnValue('tenant-1'),
    // move-user-customer / T10 — PATCH runs in one transaction (ambient here).
    runInTransaction: jest.fn((work: () => Promise<unknown>) => work()),
  };

  // Only delegates exercised by this unit suite are represented by the doubles.
  const service = new CustomersService(
    customerRepo,
    prismaClient as unknown as PrismaService,
    tenantPrisma as unknown as TenantPrismaService,
  );

  return {
    service,
    customerRepo,
    prisma: prismaClient,
    tenantPrisma,
    tenantClient,
  };
}

describe('CustomersService tenant-scoped reads', () => {
  it('findAll uses tenant client instead of base prisma', async () => {
    const { service, tenantPrisma, tenantClient, prisma } = makeService();
    tenantClient.customer.findMany.mockResolvedValue([]);

    await service.findAll();

    expect(tenantPrisma.getClient).toHaveBeenCalled();
    expect(tenantClient.customer.findMany).toHaveBeenCalled();
    expect(prisma.customer.findMany).not.toHaveBeenCalled();
  });

  it('findOne/buildFullResponse reads customer with tenant client', async () => {
    const { service, tenantPrisma, tenantClient, prisma } = makeService();
    tenantClient.customer.findUnique.mockResolvedValue({
      ...makeCustomerRecord('cust-1'),
      globalPriceList: null,
      addresses: [],
      _count: { pets: 0 },
    });

    await service.findOne('cust-1');

    expect(tenantPrisma.getClient).toHaveBeenCalled();
    expect(tenantClient.customer.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'cust-1' } }),
    );
    expect(prisma.customer.findUnique).not.toHaveBeenCalled();
  });

  it('getAddresses uses tenant client for address listing', async () => {
    const { service, customerRepo, tenantPrisma, tenantClient, prisma } =
      makeService();
    customerRepo.findById.mockResolvedValue(makeCustomerRecord('cust-1'));
    tenantClient.customerAddress.findMany.mockResolvedValue([]);

    await service.getAddresses('cust-1');

    expect(tenantPrisma.getClient).toHaveBeenCalled();
    expect(tenantClient.customerAddress.findMany).toHaveBeenCalledWith({
      where: { customerId: 'cust-1' },
      orderBy: { createdAt: 'asc' },
    });
    expect(prisma.customerAddress.findMany).not.toHaveBeenCalled();
  });

  it('address ownership checks use tenant client in update/remove', async () => {
    const { service, tenantClient, prisma } = makeService();
    tenantClient.customerAddress.findFirst.mockResolvedValue({
      id: 'addr-1',
      customerId: 'cust-1',
    });
    tenantClient.customerAddress.update.mockResolvedValue({});
    tenantClient.customerAddress.delete.mockResolvedValue({});

    await service.updateAddress('cust-1', 'addr-1', { city: 'CDMX' });
    await service.removeAddress('cust-1', 'addr-1');

    expect(tenantClient.customerAddress.findFirst).toHaveBeenCalledTimes(2);
    expect(prisma.customerAddress.findFirst).not.toHaveBeenCalled();
  });
});

describe('CustomersService address coordinates', () => {
  it('returns coordinates in customer list and detail reads', async () => {
    const { service, tenantClient } = makeService();
    const row = {
      ...makeCustomerRecord('cust-1'),
      globalPriceList: null,
      addresses: [{ id: 'addr-1', latitude: 0, longitude: 0 }],
      _count: { pets: 0 },
    };
    tenantClient.customer.findMany.mockResolvedValue([row]);
    tenantClient.customer.findUnique.mockResolvedValue(row);
    expect((await service.findAll())[0].addresses).toEqual(row.addresses);
    expect((await service.findOne('cust-1')).addresses).toEqual(row.addresses);
  });

  it('creates nested coordinates atomically and returns read rows', async () => {
    const { service, prisma, tenantClient } = makeService();
    tenantClient.customer.findUnique.mockResolvedValue({
      ...makeCustomerRecord('cust-1'),
      globalPriceList: null,
      addresses: [{ id: 'addr-1', latitude: 0, longitude: 0 }],
    });
    const response = await service.create({
      firstName: 'Ada',
      addresses: [
        { street: 'Main St', latitude: 0, longitude: 0 },
        { street: 'Side St' },
      ],
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.customerAddress.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ latitude: 0, longitude: 0 }),
        expect.objectContaining({ latitude: null, longitude: null }),
      ],
    });
    expect(response.addresses).toEqual([
      { id: 'addr-1', latitude: 0, longitude: 0 },
    ]);
  });

  it('creates a standalone address with a null pair when absent and a numeric pair when present', async () => {
    const { service, customerRepo, prisma } = makeService();
    customerRepo.findById.mockResolvedValue(makeCustomerRecord('cust-1'));
    prisma.customerAddress.create.mockResolvedValue({
      latitude: 0,
      longitude: 0,
    });
    await service.addAddress('cust-1', { street: 'Main St' });
    await service.addAddress('cust-1', {
      street: 'Main St',
      latitude: 0,
      longitude: 0,
    });
    expect(prisma.customerAddress.create.mock.calls).toMatchObject([
      [{ data: { latitude: null, longitude: null } }],
      [{ data: { latitude: 0, longitude: 0 } }],
    ]);
  });

  it('preserves omitted coordinates and clears or replaces both together', async () => {
    const { service, customerRepo, tenantClient, prisma } = makeService();
    customerRepo.findById.mockResolvedValue(makeCustomerRecord('cust-1'));
    tenantClient.customerAddress.findFirst.mockResolvedValue({
      id: 'addr-1',
      customerId: 'cust-1',
    });
    prisma.customerAddress.update.mockResolvedValue({
      latitude: null,
      longitude: null,
    });
    await service.updateAddress('cust-1', 'addr-1', { city: 'CDMX' });
    await service.updateAddress('cust-1', 'addr-1', {
      latitude: null,
      longitude: null,
    });
    await service.updateAddress('cust-1', 'addr-1', {
      latitude: 0,
      longitude: 0,
    });
    expect(prisma.customerAddress.update).toHaveBeenNthCalledWith(1, {
      where: { id: 'addr-1' },
      data: { city: 'CDMX' },
    });
    expect(prisma.customerAddress.update).toHaveBeenNthCalledWith(2, {
      where: { id: 'addr-1' },
      data: { latitude: null, longitude: null },
    });
    expect(prisma.customerAddress.update).toHaveBeenNthCalledWith(3, {
      where: { id: 'addr-1' },
      data: { latitude: 0, longitude: 0 },
    });
    tenantClient.customerAddress.findMany.mockResolvedValue([
      { latitude: 0, longitude: 0 },
    ]);
    expect(await service.getAddresses('cust-1')).toEqual([
      { latitude: 0, longitude: 0 },
    ]);
  });
});

describe('CustomersService phone normalization', () => {
  it('stores only digits for a POS-created phone and country code', async () => {
    const { service, prisma, tenantClient } = makeService();
    tenantClient.customer.findUnique.mockResolvedValue({
      ...makeCustomerRecord('cust-1'),
      globalPriceList: null,
      addresses: [],
    });
    await service.create({
      firstName: 'Ada',
      phoneCountryCode: '+52',
      phone: '55 8587 6245',
    });
    const [{ data }] = prisma.customer.create.mock.calls[0] as [
      { data: { phoneCountryCode: string | null; phone: string | null } },
    ];
    expect(data).toMatchObject({ phoneCountryCode: '52', phone: '5585876245' });
  });

  it('stores null when a phone part has no digits on create', async () => {
    const { service, prisma, tenantClient } = makeService();
    tenantClient.customer.findUnique.mockResolvedValue({
      ...makeCustomerRecord('cust-1'),
      globalPriceList: null,
      addresses: [],
    });
    await service.create({
      firstName: 'Ada',
      phoneCountryCode: '+',
      phone: ' - ',
    });
    const [{ data }] = prisma.customer.create.mock.calls[0] as [
      { data: { phoneCountryCode: string | null; phone: string | null } },
    ];
    expect(data).toMatchObject({ phoneCountryCode: null, phone: null });
  });

  it('stores only digits on update and null when nothing remains', async () => {
    const { service, customerRepo, tenantClient } = makeService();
    const record = {
      ...makeCustomerRecord('cust-1'),
      phoneCountryCode: '52',
      phone: '5512345678',
    };
    customerRepo.findById.mockResolvedValue(
      Customer.fromPersistence({ ...record, preferredPaymentMethod: null }),
    );
    tenantClient.customer.findUnique.mockResolvedValue({
      ...record,
      globalPriceList: null,
      addresses: [],
    });
    await service.update('cust-1', {
      phoneCountryCode: ' +52 ',
      phone: '(55) 8587-6245',
    });
    expect(customerRepo.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ phoneCountryCode: '52', phone: '5585876245' }),
    );
    await service.update('cust-1', { phoneCountryCode: '+', phone: '' });
    expect(customerRepo.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ phoneCountryCode: null, phone: null }),
    );
  });

  it('keeps stored phone parts when update omits them', async () => {
    const { service, customerRepo, tenantClient } = makeService();
    const record = {
      ...makeCustomerRecord('cust-1'),
      phoneCountryCode: '52',
      phone: '5512345678',
    };
    customerRepo.findById.mockResolvedValue(
      Customer.fromPersistence({ ...record, preferredPaymentMethod: null }),
    );
    tenantClient.customer.findUnique.mockResolvedValue({
      ...record,
      globalPriceList: null,
      addresses: [],
    });
    await service.update('cust-1', { firstName: 'Eva' });
    expect(customerRepo.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ phoneCountryCode: '52', phone: '5512345678' }),
    );
  });
});

describe('CustomersService pets (customer-pets / T1)', () => {
  const baseRow = (id: string, over: Record<string, unknown> = {}) => ({
    ...makeCustomerRecord(id),
    globalPriceList: null,
    addresses: [],
    ...over,
  });

  describe('findOne', () => {
    it('adds activePetsCount (ACTIVE pets only) and keeps every existing field', async () => {
      const { service, tenantClient } = makeService();
      tenantClient.customer.findUnique.mockResolvedValue(
        baseRow('cust-1', { _count: { pets: 3 } }),
      );

      const result = await service.findOne('cust-1');

      const [args] = tenantClient.customer.findUnique.mock.calls[0] as [
        { include: Record<string, unknown> },
      ];
      expect(args.include._count).toEqual({
        select: { pets: { where: { status: 'ACTIVE' } } },
      });
      expect(result).toMatchObject({
        id: 'cust-1',
        firstName: 'Ada',
        globalPriceList: null,
        addresses: [],
        activePetsCount: 3,
      });
      expect(result).not.toHaveProperty('_count');
    });

    it('create and update responses keep their previous shape (no activePetsCount)', async () => {
      const { service, tenantClient } = makeService();
      tenantClient.customer.findUnique.mockResolvedValue(baseRow('cust-1'));
      const created = await service.create({ firstName: 'Ada' });
      expect(created).not.toHaveProperty('activePetsCount');
      const [args] = tenantClient.customer.findUnique.mock.calls[0] as [
        { include: Record<string, unknown> },
      ];
      expect(args.include).not.toHaveProperty('_count');
    });
  });

  describe('findAll', () => {
    it('without search: only active customers, newest first, same include, matchedPetName null', async () => {
      const { service, tenantClient } = makeService();
      tenantClient.customer.findMany.mockResolvedValue([baseRow('cust-1')]);

      const result = await service.findAll();

      expect(tenantClient.customer.findMany).toHaveBeenCalledTimes(1);
      expect(tenantClient.customer.findMany).toHaveBeenCalledWith({
        where: { archivedAt: null },
        orderBy: { createdAt: 'desc' },
        include: {
          globalPriceList: { select: { id: true, name: true } },
          addresses: { orderBy: { createdAt: 'asc' } },
          linkMember: {
            select: {
              group: { select: { _count: { select: { members: true } } } },
            },
          },
        },
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        id: 'cust-1',
        firstName: 'Ada',
        globalPriceList: null,
        addresses: [],
        matchedPetName: null,
      });
    });

    it.each([undefined, '', '   '])(
      'search %j behaves as no search',
      async (search) => {
        const { service, tenantClient } = makeService();
        tenantClient.customer.findMany.mockResolvedValue([baseRow('c')]);
        const result = await service.findAll(search);
        const [args] = tenantClient.customer.findMany.mock.calls[0] as [
          Record<string, unknown>,
        ];
        expect(args.where).toEqual({ archivedAt: null });
        expect(tenantClient.$queryRaw).not.toHaveBeenCalled();
        expect(result[0].matchedPetName).toBeNull();
      },
    );

    it('search matches the customer fields or an ACTIVE pet nameKey (accent-folded)', async () => {
      const { service, tenantClient } = makeService();
      tenantClient.customer.findMany.mockResolvedValue([]);

      await service.findAll('  Peña ');

      const [args] = tenantClient.customer.findMany.mock.calls[0] as [
        { where: { OR: unknown[] } },
      ];
      expect(args.where.OR).toHaveLength(2);
      expect(args.where.OR[1]).toEqual({
        pets: {
          some: { status: 'ACTIVE', nameKey: { contains: 'pena' } },
        },
      });
    });

    it('escapes LIKE wildcards so % _ and \\ in the term match literally', async () => {
      const { service, tenantClient } = makeService();
      tenantClient.customer.findMany.mockResolvedValue([]);

      await service.findAll('50%_a\\b');

      const [args] = tenantClient.customer.findMany.mock.calls[0] as [
        { where: { OR: [unknown, { pets: { some: { nameKey: unknown } } }] } },
      ];
      expect(args.where.OR[1].pets.some.nameKey).toEqual({
        contains: '50\\%\\_a\\\\b',
      });
    });

    it('matchedPetName is the pet name when only a pet matched, null when the customer matched itself', async () => {
      const { service, tenantClient } = makeService();
      // own-field matches (folded raw SQL) come first
      tenantClient.$queryRaw.mockResolvedValueOnce([
        { id: 'via-own' },
        { id: 'no-pets' },
      ]);
      tenantClient.customer.findMany.mockResolvedValueOnce([
        baseRow('via-pet', { pets: [{ name: 'Bruno' }] }),
        baseRow('via-own', { pets: [{ name: 'Bruno' }] }),
        baseRow('no-pets', { pets: [] }),
      ]);

      const result = await service.findAll('bruno');

      expect(result.map((r) => [r.id, r.matchedPetName])).toEqual([
        ['via-pet', 'Bruno'],
        ['via-own', null],
        ['no-pets', null],
      ]);
      expect(result[0]).not.toHaveProperty('pets');
    });
  });
});

describe('CustomersService isTrusted (customers-listing T4, contract §6, §6.1)', () => {
  /** `GET /customers` item keys before T4: must stay EXACTLY these. */
  const LIST_ITEM_KEYS = [
    'id',
    'firstName',
    'lastName',
    'phoneCountryCode',
    'phone',
    'email',
    'globalPriceListId',
    'comments',
    'preferredPaymentMethod',
    'businessName',
    'fiscalZipCode',
    'rfc',
    'fiscalRegime',
    'billingStreet',
    'billingExteriorNumber',
    'billingInteriorNumber',
    'billingZipCode',
    'billingNeighborhood',
    'billingMunicipality',
    'billingCity',
    'billingState',
    'createdAt',
    'updatedAt',
    'globalPriceList',
    'addresses',
    'matchedPetName',
    'linkedBranchCount',
    // move-user-customer / T7 (doc 80 §4.4) — null unless moved.
    'movedTo',
  ].sort();

  const row = (over: Record<string, unknown> = {}) => ({
    ...makeCustomerRecord('cust-1'),
    preferredPaymentMethod: null,
    isTrusted: true,
    globalPriceList: null,
    addresses: [],
    ...over,
  });

  const stored = (isTrusted: boolean) =>
    Customer.fromPersistence({
      ...makeCustomerRecord('cust-1'),
      preferredPaymentMethod: null,
      isTrusted,
    });

  it('GET /customers/:id exposes isTrusted from the row', async () => {
    const { service, tenantClient } = makeService();
    tenantClient.customer.findUnique.mockResolvedValue(
      row({ _count: { pets: 0 } }),
    );
    await expect(service.findOne('cust-1')).resolves.toMatchObject({
      id: 'cust-1',
      isTrusted: true,
      activePetsCount: 0,
    });
  });

  it('GET /customers items keep exactly their previous keys (no isTrusted), with and without search', async () => {
    const { service, tenantClient } = makeService();
    tenantClient.customer.findMany.mockResolvedValueOnce([row()]);
    const [plain] = await service.findAll();
    expect(Object.keys(plain).sort()).toEqual(LIST_ITEM_KEYS);

    tenantClient.customer.findMany.mockResolvedValueOnce([
      row({ pets: [{ name: 'Bruno' }] }),
    ]);
    const [viaPet] = await service.findAll('bruno');
    expect(Object.keys(viaPet).sort()).toEqual(LIST_ITEM_KEYS);
  });

  it.each([true, false])(
    'PATCH isTrusted=%s sets it, saves it and echoes it',
    async (isTrusted) => {
      const { service, customerRepo, tenantClient } = makeService();
      customerRepo.findById.mockResolvedValue(stored(!isTrusted));
      tenantClient.customer.findUnique.mockResolvedValue(row({ isTrusted }));

      const response = await service.update('cust-1', { isTrusted });

      const [saved] = customerRepo.save.mock.calls[0] as [Customer];
      expect(saved.isTrusted).toBe(isTrusted);
      expect(saved.isTrustedDirty).toBe(true);
      expect(saved.toPersistence()).toMatchObject({ isTrusted });
      expect(response).toMatchObject({ isTrusted });
      expect(response).not.toHaveProperty('activePetsCount');
    },
  );

  it('PATCH without isTrusted leaves it unchanged and not dirty (other fields as before)', async () => {
    const { service, customerRepo, tenantClient } = makeService();
    customerRepo.findById.mockResolvedValue(stored(true));
    tenantClient.customer.findUnique.mockResolvedValue(row());

    await service.update('cust-1', {
      firstName: '  Eva ',
      email: ' EVA@X.TEST ',
      rfc: ' abcd010101xyz ',
    });

    const [saved] = customerRepo.save.mock.calls[0] as [Customer];
    expect(saved.isTrusted).toBe(true);
    expect(saved.isTrustedDirty).toBe(false);
    expect(saved).toMatchObject({
      firstName: 'Eva',
      email: 'eva@x.test',
      rfc: 'ABCD010101XYZ',
    });
  });

  it('POST /customers creates with isTrusted false and the response carries it', async () => {
    const { service, prisma, tenantClient } = makeService();
    tenantClient.customer.findUnique.mockResolvedValue(
      row({ isTrusted: false }),
    );

    const created = await service.create({ firstName: 'Ada' });

    const [{ data }] = prisma.customer.create.mock.calls[0] as [
      { data: { isTrusted: boolean } },
    ];
    expect(data.isTrusted).toBe(false);
    expect(created).toMatchObject({ isTrusted: false });
  });
});

describe('CustomersService D26 — address references, carrier phone, label', () => {
  it('addAddress persists the three fields trimmed (blank → null)', async () => {
    const { service, customerRepo, prisma } = makeService();
    customerRepo.findById.mockResolvedValue(makeCustomerRecord('cust-1'));
    prisma.customerAddress.create.mockResolvedValue({});

    await service.addAddress('cust-1', {
      street: 'Main St',
      visualReferences: '  Portón verde ',
      carrierPhone: ' 55 1234 9901 ',
      label: ' Casa ',
    });
    await service.addAddress('cust-1', { street: 'Main St', label: '   ' });

    expect(prisma.customerAddress.create.mock.calls).toMatchObject([
      [
        {
          data: {
            visualReferences: 'Portón verde',
            carrierPhone: '55 1234 9901',
            label: 'Casa',
          },
        },
      ],
      [{ data: { visualReferences: null, carrierPhone: null, label: null } }],
    ]);
  });

  it('create persists the three fields on nested addresses', async () => {
    const { service, prisma, tenantClient } = makeService();
    tenantClient.customer.findUnique.mockResolvedValue({
      ...makeCustomerRecord('cust-1'),
      globalPriceList: null,
      addresses: [],
    });
    await service.create({
      firstName: 'Ada',
      addresses: [
        {
          street: 'Main St',
          visualReferences: 'Portón verde',
          carrierPhone: '5512349901',
          label: 'Trabajo',
        },
      ],
    });
    expect(prisma.customerAddress.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          visualReferences: 'Portón verde',
          carrierPhone: '5512349901',
          label: 'Trabajo',
        }),
      ],
    });
  });

  it('updateAddress sets, clears and leaves the three fields alone when omitted', async () => {
    const { service, tenantClient, prisma } = makeService();
    tenantClient.customerAddress.findFirst.mockResolvedValue({
      id: 'addr-1',
      customerId: 'cust-1',
    });
    prisma.customerAddress.update.mockResolvedValue({});

    await service.updateAddress('cust-1', 'addr-1', {
      visualReferences: ' Reja negra ',
      carrierPhone: '5599112201',
      label: 'Casa',
    });
    await service.updateAddress('cust-1', 'addr-1', {
      visualReferences: null,
      carrierPhone: '',
      label: null,
    });
    await service.updateAddress('cust-1', 'addr-1', { city: 'CDMX' });

    expect(prisma.customerAddress.update).toHaveBeenNthCalledWith(1, {
      where: { id: 'addr-1' },
      data: {
        visualReferences: 'Reja negra',
        carrierPhone: '5599112201',
        label: 'Casa',
      },
    });
    expect(prisma.customerAddress.update).toHaveBeenNthCalledWith(2, {
      where: { id: 'addr-1' },
      data: { visualReferences: null, carrierPhone: null, label: null },
    });
    expect(prisma.customerAddress.update).toHaveBeenNthCalledWith(3, {
      where: { id: 'addr-1' },
      data: { city: 'CDMX' },
    });
  });
});

describe('CustomersService D14 — archive / restore', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    ...makeCustomerRecord('cust-1'),
    preferredPaymentMethod: null,
    isTrusted: false,
    archivedAt: null,
    archivedBy: null,
    globalPriceList: null,
    addresses: [],
    ...over,
  });

  function withUpdateMany() {
    const harness = makeService();
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    (
      harness.tenantClient.customer as unknown as Record<string, unknown>
    ).updateMany = updateMany;
    return { ...harness, updateMany };
  }

  it('archive stamps archivedAt/archivedBy only on an active customer and returns the detail', async () => {
    const { service, customerRepo, tenantClient, updateMany } =
      withUpdateMany();
    customerRepo.findById.mockResolvedValue(makeCustomerRecord('cust-1'));
    const archivedAt = new Date('2026-12-05T18:00:00.000Z');
    tenantClient.customer.findUnique.mockResolvedValue(
      row({ archivedAt, archivedBy: 'user-1', _count: { pets: 0 } }),
    );

    const result = await service.archive('cust-1', 'user-1');

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'cust-1', archivedAt: null },
      data: { archivedAt: expect.any(Date) as Date, archivedBy: 'user-1' },
    });
    expect(result).toMatchObject({
      id: 'cust-1',
      archivedAt: archivedAt.toISOString(),
      archivedBy: 'user-1',
    });
  });

  it('restore clears both columns and returns archivedAt null', async () => {
    const { service, customerRepo, tenantClient, updateMany } =
      withUpdateMany();
    customerRepo.findById.mockResolvedValue(makeCustomerRecord('cust-1'));
    tenantClient.customer.findUnique.mockResolvedValue(
      row({ _count: { pets: 0 } }),
    );

    const result = await service.restore('cust-1');

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'cust-1', archivedAt: { not: null } },
      data: { archivedAt: null, archivedBy: null },
    });
    expect(result).toMatchObject({ archivedAt: null, archivedBy: null });
  });

  it.each(['archive', 'restore'] as const)(
    '%s of an unknown customer is 404 and writes nothing',
    async (action) => {
      const { service, customerRepo, updateMany } = withUpdateMany();
      customerRepo.findById.mockResolvedValue(null);
      const run = () =>
        action === 'archive'
          ? service.archive('nope', 'user-1')
          : service.restore('nope');
      await expect(run()).rejects.toMatchObject({
        code: 'ENTITY_NOT_FOUND',
      });
      expect(updateMany).not.toHaveBeenCalled();
    },
  );

  it('move-user-customer / T8 + T10: PATCH of a customer archived by a move → 409 CUSTOMER_MOVED read on the locked row (same transaction), nothing saved', async () => {
    const { service, customerRepo, tenantClient, tenantPrisma } = makeService();
    customerRepo.findById.mockResolvedValue(
      Customer.fromPersistence({
        ...makeCustomerRecord('cust-1'),
        preferredPaymentMethod: null,
      }),
    );
    tenantClient.$queryRaw.mockResolvedValueOnce([
      { movedToTenantId: 'norte', movedToCustomerId: 'c-norte' },
    ]);
    (tenantClient.tenant as unknown as Record<string, unknown>).findUnique =
      jest.fn().mockResolvedValue({ name: 'Norte' });

    await expect(
      service.update('cust-1', { firstName: 'Otro' }),
    ).rejects.toMatchObject({
      status: 409,
      response: {
        error: 'CUSTOMER_MOVED',
        message: 'Este cliente se movió a Norte.',
        movedTo: { tenantId: 'norte', name: 'Norte', customerId: 'c-norte' },
      },
    });
    expect(tenantPrisma.runInTransaction).toHaveBeenCalledTimes(1);
    const [sql] = tenantClient.$queryRaw.mock.calls[0] as [
      TemplateStringsArray,
    ];
    expect(sql.join('?')).toContain('FOR NO KEY UPDATE');
    expect(customerRepo.save).not.toHaveBeenCalled();
  });

  it('GET /customers/:id exposes archivedAt/archivedBy (null when active)', async () => {
    const { service, tenantClient } = makeService();
    tenantClient.customer.findUnique.mockResolvedValue(
      row({ _count: { pets: 0 } }),
    );
    await expect(service.findOne('cust-1')).resolves.toMatchObject({
      archivedAt: null,
      archivedBy: null,
    });
  });

  it.each([undefined, 'ada'])(
    'GET /customers (POS picker) hides archived customers (search %p)',
    async (search) => {
      const { service, tenantClient } = makeService();
      tenantClient.customer.findMany.mockResolvedValue([]);
      await service.findAll(search);
      const [args] = tenantClient.customer.findMany.mock.calls[0] as [
        { where: unknown },
      ];
      // move-user-customer / T7 (doc 80 §4.4) — with a search, only the
      // customers archived BY A MOVE come back; archived by hand never.
      expect(JSON.stringify(args.where)).toContain(
        search
          ? '"NOT":{"archivedAt":{"not":null},"movedToTenantId":null}'
          : '"archivedAt":null',
      );
    },
  );
});
