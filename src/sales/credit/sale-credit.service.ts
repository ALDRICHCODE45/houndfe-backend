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
import { enqueueCreditBotOverLimitNotice } from '../../notifications/infrastructure/credit-notice.writer';
import { botSaleCreditReasons } from './sale-credit-check';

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

  /**
   * customer-credit / T2 (S6) — a bot sale is never refused, but when it
   * leaves the customer over the effective limit, with overdue debt, or the
   * customer has no credit (each under the branch policy, see
   * `botSaleCreditReasons`), staff get `credit.bot_over_limit` (one per
   * sale). Call it inside the confirmation transaction BEFORE the sale is
   * CONFIRMED (the debt read must not include it yet); the outbox row commits
   * or rolls back with the sale. Reads only (no lock): the bot checkout
   * already serializes per customer. Returns the reasons (empty = no notice).
   */
  async noticeBotSale(input: {
    customer: CustomerCreditFields & {
      id: string;
      firstName: string;
      lastName: string | null;
    };
    saleId: string;
    folio: string | null;
    requestedCents: number;
    overdueBefore: Date;
  }): Promise<string[]> {
    if (input.requestedCents <= 0) return [];
    const tenantId = this.tenantPrisma.getTenantId();
    const prisma = this.tenantPrisma.getClient();
    const [debt] = await prisma.$queryRaw<
      Array<{
        openDebtCents: bigint | number;
        overdueDebtCents: bigint | number;
      }>
    >(
      customerSalesMetricsSql({
        tenantId,
        customerId: Prisma.sql`${input.customer.id}`,
        overdueBefore: input.overdueBefore,
      }),
    );
    const branch = await this.branchCredit();
    const credit = effectiveCredit(input.customer, branch);
    const openDebtCents = Number(debt?.openDebtCents ?? 0);
    const overdueDebtCents = Number(debt?.overdueDebtCents ?? 0);
    const reasons = botSaleCreditReasons({
      credit,
      branch,
      openDebtCents,
      overdueDebtCents,
      requestedCents: input.requestedCents,
    });
    if (reasons.length === 0) return reasons;
    await enqueueCreditBotOverLimitNotice(prisma, tenantId, {
      customerId: input.customer.id,
      customerName: [input.customer.firstName, input.customer.lastName]
        .filter((part): part is string => Boolean(part && part.trim()))
        .join(' '),
      saleId: input.saleId,
      saleFolio: input.folio,
      reasons,
      limitCents: credit.limitCents,
      openDebtCents: openDebtCents + input.requestedCents,
      requestedCents: input.requestedCents,
      overdueDebtCents,
    });
    return reasons;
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
