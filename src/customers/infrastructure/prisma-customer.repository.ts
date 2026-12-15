import { Injectable } from '@nestjs/common';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { Customer } from '../domain/customer.entity';
import type { ICustomerRepository } from '../domain/customer.repository';
import { Prisma, type Customer as PrismaCustomer } from '@prisma/client';
import { CustomerHasActiveBackordersError } from '../domain/customer-has-active-backorders.error';
import { CustomerHasOpenDebtError } from '../domain/customer-has-open-debt.error';
import { CustomerHasStoreCreditError } from '../domain/customer-has-store-credit.error';
import { mapDeadlockToConflict } from '../domain/concurrent-lock-conflict.error';
import { customerMovedError } from '../domain/customer-moved.error';

/** Backorders that still hold a place in the queue or a reservation. */
const ACTIVE_BACKORDER_STATUSES = ['WAITING', 'RESERVED'] as const;
/** Finished backorders; deleted together with their customer (owner, L5). */
const TERMINAL_BACKORDER_STATUSES = [
  'CONFIRMED',
  'EXPIRED',
  'CANCELLED',
] as const;

/**
 * audit-fixes D14 — a customer's open debt: Σ `openDebtCents` of its
 * CONFIRMED sales (the listing metrics definition). The ONE place of that
 * rule: the DELETE refusal below and the customer move (doc 80 §4.1,
 * CUSTOMER_HAS_OPEN_DEBT) both read it here. `tenantId` is required on an
 * unscoped client (the move); a tenant-scoped client already filters.
 */
export async function customerOpenDebtCents(
  db: {
    sale: {
      aggregate(args: {
        where: Prisma.SaleWhereInput;
        _sum: { openDebtCents: true };
      }): PromiseLike<{ _sum: { openDebtCents: number | null } }>;
    };
  },
  customerId: string,
  tenantId?: string,
): Promise<number> {
  const debt = await db.sale.aggregate({
    where: {
      ...(tenantId ? { tenantId } : {}),
      customerId,
      status: 'CONFIRMED',
    },
    _sum: { openDebtCents: true },
  });
  return debt._sum.openDebtCents ?? 0;
}

/**
 * bot-sale-cancel / S11 — the customer's store credit («saldo a favor»):
 * the balance column of its row, read under the row lock by whoever must
 * not race the ledger (DELETE, the customer move).
 */
export function customerStoreCreditCents(
  row: { storeCreditBalanceCents: number | bigint | null } | undefined,
): number {
  return Number(row?.storeCreditBalanceCents ?? 0);
}

@Injectable()
export class PrismaCustomerRepository implements ICustomerRepository {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  async findById(id: string): Promise<Customer | null> {
    const prisma = this.tenantPrisma.getClient();
    const data = await prisma.customer.findUnique({ where: { id } });
    return data ? this.toDomain(data) : null;
  }

  async findByPhone(
    tenantId: string,
    countryCode: string,
    phone: string,
  ): Promise<Customer | null> {
    const prisma = this.tenantPrisma.getClient();
    const data = await prisma.customer.findFirst({
      where: {
        tenantId,
        phoneCountryCode: countryCode,
        phone,
      },
      orderBy: { createdAt: 'desc' },
    });

    return data ? this.toDomain(data) : null;
  }

  async findAll(): Promise<Customer[]> {
    const prisma = this.tenantPrisma.getClient();
    const data = await prisma.customer.findMany({
      orderBy: { createdAt: 'desc' },
    });
    return data.map((d) => this.toDomain(d));
  }

  async save(customer: Customer): Promise<Customer> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const p = customer.toPersistence();
    const saved = await prisma.customer.upsert({
      where: { id: p.id },
      update: {
        firstName: p.firstName,
        lastName: p.lastName,
        phoneCountryCode: p.phoneCountryCode,
        phone: p.phone,
        email: p.email,
        globalPriceListId: p.globalPriceListId,
        comments: p.comments,
        preferredPaymentMethod: p.preferredPaymentMethod,
        businessName: p.businessName,
        fiscalZipCode: p.fiscalZipCode,
        rfc: p.rfc,
        fiscalRegime: p.fiscalRegime,
        billingStreet: p.billingStreet,
        billingExteriorNumber: p.billingExteriorNumber,
        billingInteriorNumber: p.billingInteriorNumber,
        billingZipCode: p.billingZipCode,
        billingNeighborhood: p.billingNeighborhood,
        billingMunicipality: p.billingMunicipality,
        billingCity: p.billingCity,
        billingState: p.billingState,
        // customers-listing T4: only when set on this instance, so a save that
        // never touched it (chatbot upsert) keeps a concurrent PATCH's value.
        ...(customer.isTrustedDirty ? { isTrusted: p.isTrusted } : {}),
        updatedAt: new Date(),
      },
      create: {
        id: p.id,
        firstName: p.firstName,
        lastName: p.lastName,
        phoneCountryCode: p.phoneCountryCode,
        phone: p.phone,
        email: p.email,
        globalPriceListId: p.globalPriceListId,
        comments: p.comments,
        preferredPaymentMethod: p.preferredPaymentMethod,
        businessName: p.businessName,
        fiscalZipCode: p.fiscalZipCode,
        rfc: p.rfc,
        fiscalRegime: p.fiscalRegime,
        billingStreet: p.billingStreet,
        billingExteriorNumber: p.billingExteriorNumber,
        billingInteriorNumber: p.billingInteriorNumber,
        billingZipCode: p.billingZipCode,
        billingNeighborhood: p.billingNeighborhood,
        billingMunicipality: p.billingMunicipality,
        billingCity: p.billingCity,
        billingState: p.billingState,
        isTrusted: p.isTrusted,
        tenantId,
      } as Prisma.CustomerUncheckedCreateInput,
    });
    return this.toDomain(saved);
  }

  /**
   * One transaction: lock the customer row, refuse while a WAITING/RESERVED
   * backorder exists, otherwise delete the terminal backorders and the
   * customer. `FOR UPDATE` conflicts with the key-share lock a concurrent
   * backorder insert takes on the customer, so an active backorder can neither
   * slip in after the check nor be missed by it. The business FKs are RESTRICT,
   * hence the explicit delete of the terminal rows first. Lock order:
   * customer → its sale rows → its pets, then the cascades.
   *
   * audit-fixes D14: refused first while the customer owes money (Σ
   * `openDebtCents` of its CONFIRMED sales, the listing metrics definition);
   * the sale rows are already locked, so a payment cannot race the check.
   *
   * bot-sale-cancel / S11 (owner 2026-12-10) — then refused while the
   * customer has store credit (409 CUSTOMER_HAS_STORE_CREDIT {balanceCents}),
   * read from the customer row locked first (the ledger's lock order).
   *
   * customer-credit / T3 (verify N1): the POS charge now takes the same
   * order (customer, then its draft sale row), so the two no longer
   * deadlock; any remaining lock race (deadlock victim) answers the
   * retryable 409 CONCURRENT_UPDATE_CONFLICT instead of a 500.
   */
  async delete(id: string): Promise<void> {
    const tenantId = this.tenantPrisma.getTenantId();
    await mapDeadlockToConflict(() =>
      this.tenantPrisma.runInTransaction(async () => {
        const tx = this.tenantPrisma.getClient();
        // bot-sale-cancel / S11 — the balance is read from this locked row:
        // the store credit ledger locks the same row first, so no credit can
        // land after the check.
        const locked = await tx.$queryRaw<
          Array<{
            id: string;
            storeCreditBalanceCents: number;
            movedToTenantId?: string | null;
            movedToCustomerId?: string | null;
          }>
        >`
        SELECT id, "storeCreditBalanceCents", "movedToTenantId", "movedToCustomerId" FROM customers WHERE id = ${id} AND "tenantId" = ${tenantId} FOR UPDATE
      `;
        // move-user-customer / T8 (doc 80 §4.4) — a customer archived by a
        // move is never deleted (its trail and the target's movedFrom point
        // at it). Read on the locked row: the move takes it FOR UPDATE too.
        const moved = locked?.[0];
        if (moved?.movedToTenantId && moved.movedToCustomerId) {
          const target = await tx.tenant.findUnique({
            where: { id: moved.movedToTenantId },
            select: { name: true },
          });
          throw customerMovedError({
            tenantId: moved.movedToTenantId,
            name: target?.name ?? '',
            customerId: moved.movedToCustomerId,
          });
        }
        // customer-pets / T3 — the cascades below SET NULL the customer's sales
        // and delete its pets (which SET NULL their sale lines). POS draft writes
        // lock sales row → pets → lines, so take the same order up front instead
        // of leaving it to the order the FK triggers happen to fire in:
        // customer → its sale rows → its pets (each in id order).
        await tx.$queryRaw`
        SELECT id FROM sales WHERE "customerId" = ${id} AND "tenantId" = ${tenantId} ORDER BY id FOR UPDATE
      `;
        await tx.$queryRaw`
        SELECT id FROM customer_pets WHERE "customerId" = ${id} AND "tenantId" = ${tenantId} ORDER BY id FOR UPDATE
      `;
        if ((await customerOpenDebtCents(tx, id)) > 0) {
          throw new CustomerHasOpenDebtError();
        }
        const storeCreditCents = customerStoreCreditCents(locked?.[0]);
        if (storeCreditCents > 0) {
          throw new CustomerHasStoreCreditError(storeCreditCents);
        }
        const active = await tx.backorder.findFirst({
          where: {
            customerId: id,
            status: { in: [...ACTIVE_BACKORDER_STATUSES] },
          },
          select: { id: true },
        });
        if (active) throw new CustomerHasActiveBackordersError();
        await tx.backorder.deleteMany({
          where: {
            customerId: id,
            status: { in: [...TERMINAL_BACKORDER_STATUSES] },
          },
        });
        await tx.customer.delete({ where: { id } });
      }),
    );
  }

  private toDomain(data: PrismaCustomer): Customer {
    return Customer.fromPersistence({
      id: data.id,
      firstName: data.firstName,
      lastName: data.lastName,
      phoneCountryCode: data.phoneCountryCode,
      phone: data.phone,
      email: data.email,
      globalPriceListId: data.globalPriceListId,
      comments: data.comments,
      preferredPaymentMethod: data.preferredPaymentMethod,
      isTrusted: data.isTrusted,
      businessName: data.businessName,
      fiscalZipCode: data.fiscalZipCode,
      rfc: data.rfc,
      fiscalRegime: data.fiscalRegime,
      billingStreet: data.billingStreet,
      billingExteriorNumber: data.billingExteriorNumber,
      billingInteriorNumber: data.billingInteriorNumber,
      billingZipCode: data.billingZipCode,
      billingNeighborhood: data.billingNeighborhood,
      billingMunicipality: data.billingMunicipality,
      billingCity: data.billingCity,
      billingState: data.billingState,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
    });
  }
}
