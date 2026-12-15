/**
 * linked-customers / T13b (S6, doc 76 §9.7 «Lectura») — the customer detail
 * (GET /customers/:id and the POST / PATCH / archive / restore responses)
 * adds `linkedStoreCredit` from LinkedStoreCreditReader, read through the
 * session client with the session sucursal; absent when the reader answers
 * null or is not provided. The list rows never read it.
 */
import type { ConfigService } from '@nestjs/config';
import type { LinkedStoreCreditReader } from '../../customer-links/shared-money/linked-store-credit.reader';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { CustomersService } from '../customers.service';

const NOW_ROW = new Date('2026-12-01T00:00:00.000Z');

const BLOCK = {
  totalAvailableCents: 30000,
  branches: [
    { tenantId: 't-norte', name: 'Norte', balanceCents: 10000, current: true },
    {
      tenantId: 't-centro',
      name: 'Centro',
      balanceCents: 20000,
      current: false,
    },
  ],
};

function makeService(reader?: { read: jest.Mock; readMany?: jest.Mock }) {
  const tenantClient = {
    customer: {
      findUnique: jest.fn(() =>
        Promise.resolve({
          id: 'c-n',
          firstName: 'Ana',
          lastName: null,
          phoneCountryCode: null,
          phone: null,
          email: null,
          globalPriceListId: null,
          comments: null,
          preferredPaymentMethod: null,
          isTrusted: false,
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
          createdAt: NOW_ROW,
          updatedAt: NOW_ROW,
          globalPriceList: null,
          addresses: [],
          archivedAt: null,
          archivedBy: null,
          storeCreditBalanceCents: 10000,
          _count: { pets: 0 },
        }),
      ),
    },
    // move-user-customer / T7 — detail movedTo / movedFrom (none here).
    customerMove: { findFirst: jest.fn(() => Promise.resolve(null)) },
  };
  const tenantPrisma = {
    getClient: () => tenantClient,
    getTenantId: () => 't-norte',
  };
  const service = new CustomersService(
    {} as never,
    {} as PrismaService,
    tenantPrisma as unknown as TenantPrismaService,
    { get: () => 'America/Mexico_City' } as unknown as ConfigService,
    undefined,
    reader as unknown as LinkedStoreCreditReader | undefined,
  );
  return { service, tenantClient };
}

describe('CustomersService detail — linkedStoreCredit', () => {
  it('adds the block from the reader (session sucursal, session client); own balance unchanged', async () => {
    const reader = { read: jest.fn(() => Promise.resolve(BLOCK)) };
    const { service, tenantClient } = makeService(reader);
    const detail = await service.findOne('c-n');
    expect(detail).toMatchObject({
      storeCreditBalanceCents: 10000,
      linkedStoreCredit: BLOCK,
    });
    expect(reader.read).toHaveBeenCalledWith('t-norte', 'c-n', tenantClient);
  });

  it('reader null (switch off / no real group) → key absent', async () => {
    const { service } = makeService({
      read: jest.fn(() => Promise.resolve(null)),
    });
    expect(await service.findOne('c-n')).not.toHaveProperty(
      'linkedStoreCredit',
    );
  });

  it('without the reader (legacy constructors) → key absent', async () => {
    const { service } = makeService();
    expect(await service.findOne('c-n')).not.toHaveProperty(
      'linkedStoreCredit',
    );
  });

  it('every detail response (shared builder of create / update / archive / restore) carries it', async () => {
    const reader = { read: jest.fn(() => Promise.resolve(BLOCK)) };
    const { service } = makeService(reader);
    const internals = service as unknown as {
      buildFullResponse: (
        id: string,
        o: { withPetCount: boolean },
      ) => Promise<Record<string, unknown>>;
    };
    const detail = await internals.buildFullResponse('c-n', {
      withPetCount: true,
    });
    expect(detail.linkedStoreCredit).toEqual(BLOCK);
  });
});
