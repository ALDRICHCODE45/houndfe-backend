/* eslint-disable @typescript-eslint/no-unsafe-assignment -- Jest asymmetric matchers are typed `any`. */
/**
 * linked-customers / T12 (S6, doc 76 §9.6) — GET /customers/:id (and the
 * POST / PATCH detail responses) add `credit.shared` from the injected
 * SharedCreditBlockReader; without it (or when it answers null) the block is
 * exactly the per-branch one.
 */
import type { SharedCreditBlockReader } from '../../customer-links/shared-money/shared-credit-block.reader';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { CustomersService } from '../customers.service';

const NOW_ROW = new Date('2026-12-01T00:00:00.000Z');

function makeService(reader?: { read: jest.Mock }) {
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
          storeCreditBalanceCents: 0,
          creditEnabled: null,
          creditLimitCents: null,
          creditDays: null,
          creditNote: null,
          _count: { pets: 0 },
        }),
      ),
    },
    tenantPosSettings: {
      findUnique: jest.fn(() =>
        Promise.resolve({
          defaultCreditDays: 15,
          defaultCreditLimitCents: 200000,
          creditOverLimitPolicy: 'WARN',
          creditOverduePolicy: 'OFF',
        }),
      ),
    },
    $queryRaw: jest.fn(() =>
      Promise.resolve([
        {
          id: 'c-n',
          creditEnabled: null,
          creditLimitCents: null,
          creditDays: null,
          creditNote: null,
          openDebtCents: 50000n,
          overdueDebtCents: 0n,
        },
      ]),
    ),
    // move-user-customer / T7 — detail movedTo / movedFrom (none here).
    customerMove: { findFirst: jest.fn(() => Promise.resolve(null)) },
  };
  const tenantPrisma = {
    getClient: () => tenantClient,
    getTenantId: () => 't-norte',
  };
  const config = { get: () => 'America/Mexico_City' };
  const service = new CustomersService(
    {} as never,
    {} as PrismaService,
    tenantPrisma as unknown as TenantPrismaService,
    config as unknown as ConfigService,
    reader as unknown as SharedCreditBlockReader | undefined,
  );
  return { service, tenantClient };
}

const SHARED = {
  openDebtCents: 150000,
  overdueDebtCents: 20000,
  availableCents: 50000,
  branches: [
    {
      tenantId: 't-centro',
      name: 'Centro',
      openDebtCents: 100000,
      overdueDebtCents: 20000,
    },
  ],
};

describe('CustomersService detail — credit.shared', () => {
  it('adds `shared` from the reader; the per-branch numbers stay this sucursal only', async () => {
    const reader = { read: jest.fn(() => Promise.resolve(SHARED)) };
    const { service } = makeService(reader);
    const detail = await service.findOne('c-n', { withCredit: true });
    expect(detail.credit).toEqual({
      enabled: true,
      limitCents: 200000,
      days: 15,
      note: null,
      openDebtCents: 50000,
      overdueDebtCents: 0,
      availableCents: 150000,
      source: 'BRANCH',
      shared: SHARED,
    });
    expect(reader.read).toHaveBeenCalledWith({
      tenantId: 't-norte',
      customerId: 'c-n',
      overdueBefore: expect.any(Date),
      block: expect.objectContaining({
        limitCents: 200000,
        openDebtCents: 50000,
      }),
    });
  });

  it('reader answers null (switch off / no real group) → no `shared` key', async () => {
    const { service } = makeService({
      read: jest.fn(() => Promise.resolve(null)),
    });
    const detail = await service.findOne('c-n', { withCredit: true });
    expect(detail.credit).not.toHaveProperty('shared');
  });

  it('without the reader (legacy constructors) → no `shared` key; without withCredit nothing is read', async () => {
    const reader = { read: jest.fn() };
    const legacy = makeService();
    expect(
      (await legacy.service.findOne('c-n', { withCredit: true })).credit,
    ).not.toHaveProperty('shared');
    const hidden = makeService(reader);
    const detail = await hidden.service.findOne('c-n');
    expect(detail).not.toHaveProperty('credit');
    expect(reader.read).not.toHaveBeenCalled();
  });
});
