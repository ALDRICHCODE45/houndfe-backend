/**
 * ADAPTER: PrismaPaymentMethodRepository — custom-payment-methods / WU1.
 *
 * Concrete implementation of `IPaymentMethodRepository` using Prisma.
 * Tenant scoping is delegated to `TenantPrismaService` (which extends the
 * Prisma client with a CLS-driven WHERE-injection — see
 * `src/shared/tenant/tenant-scoped-models.constant.ts`). Because
 * `PaymentMethod` was added to that allowlist, every read/write is
 * auto-filtered by `tenantId`; we additionally pass explicit
 * `where: { id, tenantId }` (and `tenantId` on `create`) as defense in
 * depth, mirroring the `PaymentDetail` precedent.
 *
 * Error mapping:
 *   - P2002 (`@@unique([tenantId, name])`) →
 *     `BusinessRuleViolationError('DUPLICATE_NAME', 'DUPLICATE_NAME')` → 409.
 *   - P2025 (row missing on update) →
 *     `EntityNotFoundError('PaymentMethod', id)` → 404.
 *
 * Logical delete (D2): the controller's `DELETE` calls `repo.update()`
 * with the entity returned by `entity.deactivate()`; the adapter performs
 * a normal `prisma.paymentMethod.update({ data: { isActive: false, ... } })`.
 * Hard delete (ADMIN-SISTEMA-17): `deleteIfUnused` runs ONE guarded
 * `DELETE ... WHERE NOT EXISTS (...)` so a referenced row is never removed.
 */
import { Injectable } from '@nestjs/common';
import { Prisma, PaymentMethodCategory } from '@prisma/client';
import { TenantPrismaService } from '../../../shared/prisma/tenant-prisma.service';
import {
  BusinessRuleViolationError,
  EntityNotFoundError,
} from '../../../shared/domain/domain-error';
import {
  PaymentMethod,
  isPaymentMethodCategory,
  type PaymentMethodCategory as DomainPaymentMethodCategory,
} from '../domain/payment-method.entity';
import type {
  IPaymentMethodRepository,
  PaymentMethodDeleteOutcome,
} from '../domain/payment-method.repository';

type PaymentMethodRecord = Prisma.PaymentMethodGetPayload<true>;

/**
 * Coerce the persisted Prisma enum (`CASH | CARD_CREDIT | CARD_DEBIT |
 * TRANSFER | VOUCHER | OTHER` — D31 added the last two) to the lowercase
 * union the entity guards at construction.
 */
function coerceCategory(
  value: PaymentMethodCategory | string,
): DomainPaymentMethodCategory {
  const normalized = String(value).toLowerCase();
  if (isPaymentMethodCategory(normalized)) {
    return normalized;
  }
  // Defensive: should be unreachable because `PaymentMethodCategory` is
  // a closed Prisma enum and the entity guard rejects anything else on
  // construction. If a future migration widens the enum, surface as a
  // 4xx rather than silently mislabel.
  throw new BusinessRuleViolationError('INVALID_CATEGORY', 'INVALID_CATEGORY');
}

@Injectable()
export class PrismaPaymentMethodRepository implements IPaymentMethodRepository {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  async create(paymentMethod: PaymentMethod): Promise<PaymentMethod> {
    const prisma = this.tenantPrisma.getClient();
    const data = paymentMethod.toPersistence();
    try {
      const created = await prisma.paymentMethod.create({
        data: {
          id: data.id,
          tenantId: data.tenantId,
          name: data.name,
          category: data.category,
          subtitle: data.subtitle,
          isActive: data.isActive,
          metadataJson:
            data.metadataJson === null
              ? Prisma.JsonNull
              : (data.metadataJson as Prisma.InputJsonValue),
        },
      });
      return this.toDomain(created);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new BusinessRuleViolationError(
          'A PaymentMethod with this name already exists for the tenant',
          'DUPLICATE_NAME',
        );
      }
      throw error;
    }
  }

  async update(paymentMethod: PaymentMethod): Promise<PaymentMethod> {
    const prisma = this.tenantPrisma.getClient();
    const data = paymentMethod.toPersistence();
    try {
      const updated = await prisma.paymentMethod.update({
        where: { id: data.id },
        data: {
          name: data.name,
          category: data.category,
          subtitle: data.subtitle,
          isActive: data.isActive,
          metadataJson:
            data.metadataJson === null
              ? Prisma.JsonNull
              : (data.metadataJson as Prisma.InputJsonValue),
          updatedAt: data.updatedAt,
        },
      });
      return this.toDomain(updated);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        throw new EntityNotFoundError('PaymentMethod', data.id);
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new BusinessRuleViolationError(
          'A PaymentMethod with this name already exists for the tenant',
          'DUPLICATE_NAME',
        );
      }
      throw error;
    }
  }

  async findById(id: string, tenantId: string): Promise<PaymentMethod | null> {
    const prisma = this.tenantPrisma.getClient();
    // Defense-in-depth: the tenant-scoped extension auto-injects
    // `tenantId` into the WHERE, so a cross-tenant row is filtered out
    // (returns null, not leaked). We pass `tenantId` explicitly via a
    // `where` clause to keep the API contract clear even when the
    // extension is bypassed.
    const record = await prisma.paymentMethod.findFirst({
      where: { id, tenantId },
    });
    return record ? this.toDomain(record) : null;
  }

  async findAll(tenantId: string): Promise<PaymentMethod[]> {
    const prisma = this.tenantPrisma.getClient();
    const records = await prisma.paymentMethod.findMany({
      where: { tenantId },
      orderBy: { updatedAt: 'desc' },
    });
    return records.map((r) => this.toDomain(r));
  }

  async findAllActive(tenantId: string): Promise<PaymentMethod[]> {
    const prisma = this.tenantPrisma.getClient();
    const records = await prisma.paymentMethod.findMany({
      where: { tenantId, isActive: true },
      orderBy: { name: 'asc' },
    });
    return records.map((r) => this.toDomain(r));
  }

  async deleteIfUnused(
    id: string,
    tenantId: string,
  ): Promise<PaymentMethodDeleteOutcome> {
    const prisma = this.tenantPrisma.getClient();
    const channelKey = `PM:${id}`;
    const collectionProbe = JSON.stringify([
      { catalog: { paymentMethodId: id } },
    ]);
    // One statement: the usage probe and the DELETE see the same snapshot.
    // References are snapshots (no FK), so this is the only guard.
    const deleted = await prisma.$queryRaw<Array<{ id: string }>>`
      DELETE FROM payment_methods pm
      WHERE pm.id = ${id} AND pm."tenantId" = ${tenantId}
        AND NOT EXISTS (
          SELECT 1 FROM sale_payments p
          WHERE p."tenantId" = ${tenantId}
            AND p."metadataJson" -> 'catalog' ->> 'paymentMethodId' = ${id}
        )
        AND NOT EXISTS (
          SELECT 1 FROM cash_movements m
          WHERE m."tenantId" = ${tenantId} AND m."channelKey" = ${channelKey}
        )
        AND NOT EXISTS (
          SELECT 1 FROM sale_collections c
          WHERE c."tenantId" = ${tenantId}
            AND c."tendersJson" @> ${collectionProbe}::jsonb
        )
      RETURNING pm.id
    `;
    if (deleted.length > 0) {
      return 'deleted';
    }
    const existing = await prisma.paymentMethod.findFirst({
      where: { id, tenantId },
    });
    return existing ? 'in_use' : 'not_found';
  }

  private toDomain(record: PaymentMethodRecord): PaymentMethod {
    return PaymentMethod.fromPersistence({
      id: record.id,
      tenantId: record.tenantId,
      name: record.name,
      category: coerceCategory(record.category),
      subtitle: record.subtitle,
      isActive: record.isActive,
      // Prisma's JSON column is typed as `Prisma.JsonValue`; coerce via
      // unknown so the entity's `metadataJson: Record<string, unknown>
      // | null` contract is preserved. Null is the absent case.
      metadataJson:
        record.metadataJson === null
          ? null
          : (record.metadataJson as unknown as Record<string, unknown>),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    });
  }
}
