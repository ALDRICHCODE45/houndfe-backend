/**
 * customer-credit / T1 (S4, S6) — the database side of the charge credit
 * check: locks the customer row and reads its credit override, its open /
 * overdue debt and the branch credit settings, inside the caller's ambient
 * (charge) transaction. The decision itself is `evaluateCreditCharge`.
 *
 * Injected into SalesService as an optional collaborator (like the stock and
 * the cash ledger): SalesModule always provides it; direct unit constructors
 * without it keep the legacy behaviour (no credit check, 15-day term), which
 * is exactly what the default settings do.
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  DEFAULT_BRANCH_CREDIT,
  effectiveCredit,
  type BranchCreditSettings,
  type CustomerCreditFields,
  type EffectiveCredit,
} from '../../customers/credit/customer-credit';
import { readBranchCredit } from '../../customers/credit/customer-credit.reader';
import { customerSalesMetricsSql } from '../../customers/listing/customer-sales-metrics.sql';

export interface ChargeCreditSnapshot {
  credit: EffectiveCredit;
  branch: BranchCreditSettings;
  openDebtCents: number;
  overdueDebtCents: number;
}

@Injectable()
export class SaleCreditService {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  /**
   * Locks the customer row `FOR NO KEY UPDATE` (two charges for the same
   * customer serialize here, while the FK key-share of unrelated sale writes
   * is not blocked), then reads the debt with `customerSalesMetricsSql` (the
   * numbers of the customer reads) and the branch settings. Must run inside
   * the charge transaction, after the sale row lock and before any stock
   * lock (sale row → customer → donor sales → products …).
   */
  async lockForCharge(
    customerId: string,
    overdueBefore: Date,
  ): Promise<ChargeCreditSnapshot> {
    const tenantId = this.tenantPrisma.getTenantId();
    const prisma = this.tenantPrisma.getClient();
    const locked = await prisma.$queryRaw<CustomerCreditFields[]>(Prisma.sql`
      SELECT "creditEnabled", "creditLimitCents", "creditDays", "creditNote"
      FROM "customers"
      WHERE "id" = ${customerId} AND "tenantId" = ${tenantId}
      FOR NO KEY UPDATE`);
    if (locked.length === 0) {
      throw new BusinessRuleViolationError(
        'CUSTOMER_NOT_FOUND',
        'CUSTOMER_NOT_FOUND',
      );
    }
    const [debt] = await prisma.$queryRaw<
      Array<{
        openDebtCents: bigint | number;
        overdueDebtCents: bigint | number;
      }>
    >(
      customerSalesMetricsSql({
        tenantId,
        customerId: Prisma.sql`${customerId}`,
        overdueBefore,
      }),
    );
    const branch = await this.branchCredit();
    return {
      credit: effectiveCredit(locked[0], branch),
      branch,
      openDebtCents: Number(debt?.openDebtCents ?? 0),
      overdueDebtCents: Number(debt?.overdueDebtCents ?? 0),
    };
  }

  /** S5 / S6 — the effective term of a customer row (no lock). */
  async creditDays(customer: CustomerCreditFields): Promise<number> {
    return effectiveCredit(customer, await this.branchCredit()).days;
  }

  /** The branch settings, or the defaults when the branch has no row. */
  private async branchCredit(): Promise<BranchCreditSettings> {
    return (
      (await readBranchCredit(
        this.tenantPrisma.getClient(),
        this.tenantPrisma.getTenantId(),
      )) ?? DEFAULT_BRANCH_CREDIT
    );
  }
}
