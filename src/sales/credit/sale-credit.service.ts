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
import { Injectable, Optional } from '@nestjs/common';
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
import {
  mapLockRaceToConflict,
  SharedCredit,
} from '../../customer-links/shared-money/shared-credit';
import { enqueueCreditBotOverLimitNotice } from '../../notifications/infrastructure/credit-notice.writer';
import { botSaleCreditReasons } from './sale-credit-check';

export interface ChargeCreditSnapshot {
  credit: EffectiveCredit;
  branch: BranchCreditSettings;
  openDebtCents: number;
  overdueDebtCents: number;
}

type DebtRow = {
  openDebtCents: bigint | number;
  overdueDebtCents: bigint | number;
};

@Injectable()
export class SaleCreditService {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    // linked-customers / T12 (S6, doc 76 §9.6) — shared credit across the
    // customer's link group. Provided by the global SharedMoneyModule;
    // absent (direct unit constructors, modules booted without it) = the
    // per-branch behaviour, exactly as with the switch off.
    @Optional() private readonly sharedCredit?: SharedCredit,
  ) {}

  /**
   * customer-credit / T3 (verify N1) — the first lock of a POS charge: reads
   * the draft's `customerId` WITHOUT a lock and locks that customer row
   * `FOR NO KEY UPDATE`, BEFORE the charge locks the sale row. A customer
   * DELETE locks customer → its sales (and the bot checkout customer → sale),
   * so the charge must take the customer first too; sale row → customer
   * deadlocked with the DELETE. Returns the locked customer id (null = the
   * draft has none, or the customer row is gone). The caller re-checks the
   * id under the sale lock (a concurrent re-assignment answers a retryable
   * 409). Must run inside the charge transaction.
   */
  async lockDraftCustomer(saleId: string): Promise<string | null> {
    // linked-customers / T12 (S6) — a lost lock race (deadlock /
    // serialization failure) is the charge's retryable 409.
    return mapLockRaceToConflict(() => this.lockDraftCustomerInTx(saleId));
  }

  private async lockDraftCustomerInTx(saleId: string): Promise<string | null> {
    const tenantId = this.tenantPrisma.getTenantId();
    const prisma = this.tenantPrisma.getClient();
    // linked-customers / T12 (S6, §9.6) — with shared credit on, a charge
    // (the sale is still a DRAFT) of a customer in a real group first takes
    // the advisory locks of every member (sorted), BEFORE this customer row
    // lock: two charges in different sucursales cannot both pass a shared
    // limit, and linking / linked edits (advisory → customer row) keep one
    // order with the charge. Cancel paths (CONFIRMED sales) take no group
    // lock. Switch off: the statement below, unchanged.
    if (this.sharedCredit && (await this.sharedCredit.enabled(prisma))) {
      const [draft] = await prisma.$queryRaw<
        Array<{ customerId: string | null; status: string }>
      >(Prisma.sql`
        SELECT s."customerId", s."status" FROM "sales" s
        WHERE s."id" = ${saleId} AND s."tenantId" = ${tenantId}`);
      if (draft?.status === 'DRAFT') {
        // The row lock names the customer the group locks were computed for
        // (never a re-read of the sale's customer): if the draft's customer
        // changed meanwhile, the caller's re-check under the sale lock sees a
        // different id and aborts with the retryable 409 — the new
        // customer's row (and, in lockForCharge, its group) is never locked
        // under the first customer's group locks. No customer at the read =
        // nothing to lock (one assigned meanwhile is that same 409).
        if (!draft.customerId) return null;
        await this.sharedCredit.lockMembersOf(
          prisma,
          tenantId,
          draft.customerId,
        );
        const own = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT c."id"
          FROM "customers" c
          WHERE c."tenantId" = ${tenantId} AND c."id" = ${draft.customerId}
          FOR NO KEY UPDATE OF c`);
        return own[0]?.id ?? null;
      }
    }
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT c."id"
      FROM "customers" c
      WHERE c."tenantId" = ${tenantId}
        AND c."id" = (
          SELECT s."customerId" FROM "sales" s
          WHERE s."id" = ${saleId} AND s."tenantId" = ${tenantId}
        )
      FOR NO KEY UPDATE OF c`);
    return rows[0]?.id ?? null;
  }

  /**
   * Locks the customer row `FOR NO KEY UPDATE` (two charges for the same
   * customer serialize here, while the FK key-share of unrelated sale writes
   * is not blocked), then reads the debt with `customerSalesMetricsSql` (the
   * numbers of the customer reads) and the branch settings. Must run inside
   * the charge transaction; on the POS charge the customer is already locked
   * by `lockDraftCustomer` (re-locking is a no-op), so the order stays
   * customer → sale row → donor sales → products …
   */
  async lockForCharge(
    customerId: string,
    overdueBefore: Date,
  ): Promise<ChargeCreditSnapshot> {
    // linked-customers / T12 (S6) — a lost lock race (deadlock /
    // serialization failure) is the charge's retryable 409.
    return mapLockRaceToConflict(() =>
      this.lockForChargeInTx(customerId, overdueBefore),
    );
  }

  private async lockForChargeInTx(
    customerId: string,
    overdueBefore: Date,
  ): Promise<ChargeCreditSnapshot> {
    const tenantId = this.tenantPrisma.getTenantId();
    const prisma = this.tenantPrisma.getClient();
    // linked-customers / T12 (S6, §9.6) — shared credit: the group's advisory
    // locks (sorted; re-entrant, already held since lockDraftCustomer on the
    // POS charge) BEFORE the customer row; null = per-branch path.
    const group = this.sharedCredit
      ? await this.sharedCredit.lockGroupFor(prisma, tenantId, customerId)
      : null;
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
    // §9.6 — with a group: debt = every member's open debt, overdue = any
    // member's overdue debt; limit / days / policy stay this sucursal's.
    const debt: DebtRow | undefined = group
      ? await this.sharedCredit!.debtOf(prisma, group, overdueBefore)
      : (
          await prisma.$queryRaw<DebtRow[]>(
            customerSalesMetricsSql({
              tenantId,
              customerId: Prisma.sql`${customerId}`,
              overdueBefore,
            }),
          )
        )[0];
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
    // linked-customers / T12 (S6, §9.6) — the notice uses the group debt when
    // shared credit applies (reads only, like the per-branch path).
    const group = this.sharedCredit
      ? await this.sharedCredit.groupFor(prisma, tenantId, input.customer.id)
      : null;
    const debt: DebtRow | undefined = group
      ? await this.sharedCredit!.debtOf(prisma, group, input.overdueBefore)
      : (
          await prisma.$queryRaw<DebtRow[]>(
            customerSalesMetricsSql({
              tenantId,
              customerId: Prisma.sql`${input.customer.id}`,
              overdueBefore: input.overdueBefore,
            }),
          )
        )[0];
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
