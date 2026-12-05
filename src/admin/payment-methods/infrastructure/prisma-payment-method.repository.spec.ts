/**
 * WU1 — PrismaPaymentMethodRepository spec.
 *
 * Mocks `TenantPrismaService.getClient()` to return a fake prisma client,
 * then exercises:
 *   - `create` happy path + P2002 → DUPLICATE_NAME.
 *   - `update` happy path + P2025 → EntityNotFoundError + P2002 → DUPLICATE_NAME.
 *   - `findById` tenant scoping: cross-tenant returns null (the WHERE has
 *     `tenantId` injected, so a different tenant's row simply misses).
 *   - `findAll` orderBy updatedAt DESC.
 *   - `findAllActive` filter by isActive=true + orderBy name ASC.
 */
import { Prisma } from '@prisma/client';
import { PrismaPaymentMethodRepository } from './prisma-payment-method.repository';
import { PaymentMethod } from '../domain/payment-method.entity';
import {
  BusinessRuleViolationError,
  EntityNotFoundError,
} from '../../../shared/domain/domain-error';

const NOW = new Date('2026-08-24T00:00:00.000Z');

type RecordShape = {
  id: string;
  tenantId: string;
  name: string;
  category: string;
  subtitle: string | null;
  isActive: boolean;
  metadataJson: unknown;
  createdAt: Date;
  updatedAt: Date;
};

function makeRecord(overrides: Partial<RecordShape> = {}): RecordShape {
  return {
    id: 'pm-1',
    tenantId: 'tenant-1',
    name: 'Mercado Pago',
    category: 'TRANSFER',
    subtitle: null,
    isActive: true,
    metadataJson: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeTenantPrisma() {
  const client = {
    paymentMethod: {
      create: jest.fn(),
      update: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    $queryRaw: jest.fn(),
  };
  const tenantPrisma = {
    getClient: jest.fn(() => client),
    getTenantId: jest.fn(() => 'tenant-1'),
  };
  return { tenantPrisma, client };
}

describe('PrismaPaymentMethodRepository', () => {
  describe('create', () => {
    it('persists the entity and returns the reloaded domain object', async () => {
      const { tenantPrisma, client } = makeTenantPrisma();
      client.paymentMethod.create.mockResolvedValue(makeRecord());
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      const entity = PaymentMethod.create({
        id: 'pm-1',
        tenantId: 'tenant-1',
        name: 'Mercado Pago',
        category: 'transfer',
      });

      const result = await repo.create(entity);

      expect(client.paymentMethod.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          id: 'pm-1',
          tenantId: 'tenant-1',
          name: 'Mercado Pago',
          category: 'TRANSFER',
          subtitle: null,
          isActive: true,
        }),
      });
      expect(result).toBeInstanceOf(PaymentMethod);
      expect(result.id).toBe('pm-1');
      expect(result.category).toBe('transfer'); // coerced to lowercase
    });

    it('translates Prisma P2002 on create into DUPLICATE_NAME', async () => {
      const { tenantPrisma, client } = makeTenantPrisma();
      const p2002 = new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed',
        {
          clientVersion: Prisma.prismaVersion.client,
          code: 'P2002',
          meta: { target: ['tenantId', 'name'] },
        },
      );
      client.paymentMethod.create.mockRejectedValue(p2002);
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      const entity = PaymentMethod.create({
        id: 'pm-1',
        tenantId: 'tenant-1',
        name: 'Mercado Pago',
        category: 'transfer',
      });

      await expect(repo.create(entity)).rejects.toMatchObject({
        code: 'DUPLICATE_NAME',
      });
      await expect(repo.create(entity)).rejects.toBeInstanceOf(
        BusinessRuleViolationError,
      );
    });
  });

  describe('update', () => {
    it('updates by id and returns the reloaded entity', async () => {
      const { tenantPrisma, client } = makeTenantPrisma();
      client.paymentMethod.update.mockResolvedValue(
        makeRecord({ subtitle: 'QR' }),
      );
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      const entity = PaymentMethod.create({
        id: 'pm-1',
        tenantId: 'tenant-1',
        name: 'Mercado Pago',
        category: 'transfer',
      });
      entity.update({ subtitle: 'QR' });

      const result = await repo.update(entity);

      expect(client.paymentMethod.update).toHaveBeenCalledWith({
        where: { id: 'pm-1' },
        data: expect.objectContaining({
          subtitle: 'QR',
        }),
      });
      expect(result.subtitle).toBe('QR');
    });

    it('translates P2025 (row missing) into EntityNotFoundError', async () => {
      const { tenantPrisma, client } = makeTenantPrisma();
      const p2025 = new Prisma.PrismaClientKnownRequestError(
        'Record not found',
        { clientVersion: Prisma.prismaVersion.client, code: 'P2025' },
      );
      client.paymentMethod.update.mockRejectedValue(p2025);
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      const entity = PaymentMethod.create({
        id: 'pm-missing',
        tenantId: 'tenant-1',
        name: 'Mercado Pago',
        category: 'transfer',
      });

      await expect(repo.update(entity)).rejects.toBeInstanceOf(
        EntityNotFoundError,
      );
    });

    it('translates P2002 on update into DUPLICATE_NAME', async () => {
      const { tenantPrisma, client } = makeTenantPrisma();
      const p2002 = new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed',
        {
          clientVersion: Prisma.prismaVersion.client,
          code: 'P2002',
        },
      );
      client.paymentMethod.update.mockRejectedValue(p2002);
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      const entity = PaymentMethod.create({
        id: 'pm-1',
        tenantId: 'tenant-1',
        name: 'OXXO Pay',
        category: 'transfer',
      });

      await expect(repo.update(entity)).rejects.toMatchObject({
        code: 'DUPLICATE_NAME',
      });
    });
  });

  describe('findById', () => {
    it('scopes the query by tenantId (cross-tenant returns null)', async () => {
      const { tenantPrisma, client } = makeTenantPrisma();
      client.paymentMethod.findFirst.mockResolvedValue(null);
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      const result = await repo.findById('pm-1', 'tenant-2');

      expect(client.paymentMethod.findFirst).toHaveBeenCalledWith({
        where: { id: 'pm-1', tenantId: 'tenant-2' },
      });
      expect(result).toBeNull();
    });

    it('returns the reloaded entity on hit', async () => {
      const { tenantPrisma, client } = makeTenantPrisma();
      client.paymentMethod.findFirst.mockResolvedValue(makeRecord());
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      const result = await repo.findById('pm-1', 'tenant-1');

      expect(result).toBeInstanceOf(PaymentMethod);
      expect(result?.id).toBe('pm-1');
      expect(result?.category).toBe('transfer');
    });
  });

  describe('findAll', () => {
    it('orders by updatedAt DESC', async () => {
      const { tenantPrisma, client } = makeTenantPrisma();
      client.paymentMethod.findMany.mockResolvedValue([makeRecord()]);
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      const result = await repo.findAll('tenant-1');

      expect(client.paymentMethod.findMany).toHaveBeenCalledWith({
        where: { tenantId: 'tenant-1' },
        orderBy: { updatedAt: 'desc' },
      });
      expect(result).toHaveLength(1);
    });
  });

  describe('findAllActive', () => {
    it('filters by isActive=true and orders by name ASC', async () => {
      const { tenantPrisma, client } = makeTenantPrisma();
      client.paymentMethod.findMany.mockResolvedValue([makeRecord()]);
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      const result = await repo.findAllActive('tenant-1');

      expect(client.paymentMethod.findMany).toHaveBeenCalledWith({
        where: { tenantId: 'tenant-1', isActive: true },
        orderBy: { name: 'asc' },
      });
      expect(result).toHaveLength(1);
    });

    it('returns an empty array when no active rows exist', async () => {
      const { tenantPrisma, client } = makeTenantPrisma();
      client.paymentMethod.findMany.mockResolvedValue([]);
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      const result = await repo.findAllActive('tenant-1');
      expect(result).toEqual([]);
    });
  });

  describe('D31 — voucher / other categories', () => {
    it.each([
      ['VOUCHER', 'voucher'],
      ['OTHER', 'other'],
    ])('maps persisted %s to %s', async (stored, expected) => {
      const { tenantPrisma, client } = makeTenantPrisma();
      client.paymentMethod.findFirst.mockResolvedValue(
        makeRecord({ category: stored }),
      );
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      const result = await repo.findById('pm-1', 'tenant-1');

      expect(result?.category).toBe(expected);
    });

    it('writes the uppercase enum on create', async () => {
      const { tenantPrisma, client } = makeTenantPrisma();
      client.paymentMethod.create.mockResolvedValue(
        makeRecord({ name: 'Vales', category: 'VOUCHER' }),
      );
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      await repo.create(
        PaymentMethod.create({
          id: 'pm-1',
          tenantId: 'tenant-1',
          name: 'Vales',
          category: 'voucher',
        }),
      );

      expect(client.paymentMethod.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ category: 'VOUCHER' }),
      });
    });
  });

  describe('deleteIfUnused (ADMIN-SISTEMA-17)', () => {
    function sqlOf(call: unknown[]): string {
      return (call[0] as TemplateStringsArray).join('?');
    }

    it('returns deleted when the guarded DELETE removes the row', async () => {
      const { tenantPrisma, client } = makeTenantPrisma();
      client.$queryRaw.mockResolvedValueOnce([{ id: 'pm-1' }]);
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      await expect(repo.deleteIfUnused('pm-1', 'tenant-1')).resolves.toBe(
        'deleted',
      );

      expect(client.$queryRaw).toHaveBeenCalledTimes(1);
      const call = client.$queryRaw.mock.calls[0] as unknown[];
      const sql = sqlOf(call);
      expect(sql).toContain('DELETE FROM payment_methods');
      expect(sql).toContain('sale_payments');
      expect(sql).toContain('cash_movements');
      expect(sql).toContain('sale_collections');
      expect(call.slice(1)).toEqual(
        expect.arrayContaining(['pm-1', 'tenant-1', 'PM:pm-1']),
      );
    });

    it('returns in_use when the row exists but a payment references it', async () => {
      const { tenantPrisma, client } = makeTenantPrisma();
      client.$queryRaw.mockResolvedValueOnce([]);
      client.paymentMethod.findFirst.mockResolvedValueOnce(makeRecord());
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      await expect(repo.deleteIfUnused('pm-1', 'tenant-1')).resolves.toBe(
        'in_use',
      );
      expect(client.paymentMethod.findFirst).toHaveBeenCalledWith({
        where: { id: 'pm-1', tenantId: 'tenant-1' },
      });
    });

    it('returns not_found when no row matches in the tenant', async () => {
      const { tenantPrisma, client } = makeTenantPrisma();
      client.$queryRaw.mockResolvedValueOnce([]);
      client.paymentMethod.findFirst.mockResolvedValueOnce(null);
      const repo = new PrismaPaymentMethodRepository(tenantPrisma as any);

      await expect(repo.deleteIfUnused('pm-1', 'tenant-2')).resolves.toBe(
        'not_found',
      );
    });
  });
});
