/**
 * customer-credit / T2 (S7, S8) — the customer credit sweeps, on the hold
 * sweep's clock (`SaleHoldSweepScheduler.poll`, like the payment reminders:
 * no timer of its own), at most every `CREDIT_SWEEP_MIN_INTERVAL_MS` per
 * process (`tickIfDue`):
 *
 *   S7 — `credit.overdue`: one staff notice per customer with overdue debt
 *        and LOCAL business day. Overdue = the cut of `GET /sales` (open debt
 *        whose due day is before today's local date). Candidates are the
 *        customers with overdue debt and no alert mark for today; per
 *        candidate ONE short tenant transaction re-reads the debt
 *        (`customerSalesMetricsSql`, the numbers of the customer reads),
 *        inserts the mark `ON CONFLICT DO NOTHING` and, only when it was
 *        inserted, the outbox notice (recipients: `read:CustomerCredit`,
 *        resolved by the notice consumer). Always on: there is no switch
 *        (in-app only, for the holders of the permission).
 *
 *   S8 — `customer.credit_reminder`: only for branches whose
 *        `creditRemindersEnabled` is ON (default OFF). Candidates are the
 *        customers (not archived) with an open sale whose latest reached
 *        stage (due day + offset, within the grace days, after the day of
 *        the sale) has not been handled — the SQL mirror of
 *        `planCreditReminder`. Per candidate ONE short tenant transaction
 *        takes the per-customer advisory lock, re-reads switch, offsets,
 *        customer, open sales and handled stages, plans, and writes the
 *        stage rows with the feed item (or `NO_PHONE` stage rows and no item
 *        for a customer without phone: skipped and counted, never retried).
 *
 * Both are idempotent (marks / stage rows keyed by their primary key, the
 * feed item by its partial unique index), bounded (keyset batches of 100, at
 * most 5 per tick, the rest next tick) and prune their old marks in one
 * bounded statement per tick. A candidate whose transaction throws is backed
 * off in memory for a minute (per process). Lock order (S8): customer
 * advisory lock → feed advisory lock, nothing else.
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { describePrismaError } from '../../chatbot-requests/infrastructure/prisma-error-detail';
import { enqueueCreditReminder } from '../../chatbot-requests/infrastructure/customer-feed-writes';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  customerSalesMetricsSql,
  overdueCutoff,
} from '../../customers/listing/customer-sales-metrics.sql';
import { safeTimeZone } from '../../customers/credit/customer-credit';
import { businessToday } from '../../inventory/domain/fefo-allocator';
import { enqueueCreditOverdueNotice } from '../../notifications/infrastructure/credit-notice.writer';
import { CREDIT_REMINDER_OFFSET_MAX } from '../../pos-settings/domain/pos-settings';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { TenantRunnerService } from '../../shared/tenant/tenant-runner.service';
import {
  CREDIT_REMINDER_GRACE_DAYS,
  addDays,
  creditReminderKey,
  planCreditReminder,
  type CreditReminderStage,
} from './credit-reminder';

export interface CreditAlertSweepResult {
  candidates: number;
  /** `credit.overdue` notices enqueued. */
  alerted: number;
  /** No overdue debt any more, or already alerted today. */
  stale: number;
  failed: number;
  /** Old alert marks pruned. */
  pruned: number;
}

export interface CreditReminderSweepResult {
  candidates: number;
  /** `customer.credit_reminder` items enqueued. */
  sent: number;
  /** Customers without phone: stages recorded NO_PHONE, no item. */
  noPhone: number;
  /** Nothing due under the lock (switch, payment, another replica). */
  stale: number;
  failed: number;
  /** Old stage rows pruned. */
  pruned: number;
}

export interface CustomerCreditSweepResult {
  alerts: CreditAlertSweepResult;
  reminders: CreditReminderSweepResult;
}

export interface CustomerCandidate {
  tenantId: string;
  customerId: string;
}

const emptyAlerts = (): CreditAlertSweepResult => ({
  candidates: 0,
  alerted: 0,
  stale: 0,
  failed: 0,
  pruned: 0,
});

const emptyReminders = (): CreditReminderSweepResult => ({
  candidates: 0,
  sent: 0,
  noPhone: 0,
  stale: 0,
  failed: 0,
  pruned: 0,
});

/** The credit sweeps run at most this often per process (their unit is a day). */
export const CREDIT_SWEEP_MIN_INTERVAL_MS = 5 * 60_000;
const FAILURE_BACKOFF_MS = 60_000;
const MAX_BACKED_OFF = 1_000;
const MAX_BATCHES_PER_TICK = 5;
const PRUNE_LIMIT = 500;
/** Alert marks are kept a week (only today's matter). */
const ALERT_RETENTION_DAYS = 7;

const toDate = (day: string) => Prisma.sql`${day}::date`;

@Injectable()
export class CustomerCreditSweepStore {
  private readonly logger = new Logger(CustomerCreditSweepStore.name);
  readonly batchSize = 100;
  private lastRunAt = 0;
  /** "tenant:customer:kind" -> instant before which it is not retried. */
  private readonly backoff = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly tenantRunner: TenantRunnerService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** The scheduler's entry: a tick when the last one is old enough. */
  async tickIfDue(
    now: Date = new Date(),
  ): Promise<CustomerCreditSweepResult | null> {
    if (now.getTime() - this.lastRunAt < CREDIT_SWEEP_MIN_INTERVAL_MS) {
      return null;
    }
    this.lastRunAt = now.getTime();
    return this.tick(now);
  }

  /** One bounded run of both sweeps: the seam of the specs. */
  async tick(now: Date = new Date()): Promise<CustomerCreditSweepResult> {
    const timeZone = this.timeZone();
    const today = businessToday(now, timeZone);
    const alerts = await this.runPaged(
      emptyAlerts(),
      (after, excluded) =>
        this.readOverdueCandidates(now, today, after, excluded),
      (candidate) => this.alert(candidate, now, today),
      'alert',
      now,
    );
    alerts.pruned = await this.pruneAlerts(today);
    const reminders = await this.runPaged(
      emptyReminders(),
      (after, excluded) => this.readReminderCandidates(today, after, excluded),
      (candidate) => this.remind(candidate, now, timeZone),
      'reminder',
      now,
    );
    reminders.pruned = await this.pruneStages(today);
    return { alerts, reminders };
  }

  private timeZone(): string {
    return safeTimeZone(
      this.config?.get<string>('PROMOTIONS_BUSINESS_TIMEZONE'),
      DEFAULT_BUSINESS_TIMEZONE,
    );
  }

  private async runPaged<
    R extends { candidates: number; failed: number },
    O extends keyof R,
  >(
    total: R,
    read: (
      after: CustomerCandidate | null,
      excluded: string[],
    ) => Promise<CustomerCandidate[]>,
    handle: (candidate: CustomerCandidate) => Promise<O>,
    kind: 'alert' | 'reminder',
    now: Date,
  ): Promise<R> {
    let after: CustomerCandidate | null = null;
    for (let batch = 0; batch < MAX_BATCHES_PER_TICK; batch++) {
      const candidates = await read(after, this.backedOff(kind, now));
      total.candidates += candidates.length;
      for (const candidate of candidates) {
        try {
          const outcome = await this.tenantRunner.runWithTenant(
            candidate.tenantId,
            () => this.tenantPrisma.runInTransaction(() => handle(candidate)),
          );
          (total[outcome] as number) += 1;
        } catch (error) {
          total.failed += 1;
          // Ids only: no customer data in logs.
          this.logger.error(
            `credit ${kind} sweep failed for customer ${candidate.customerId} tenant ${candidate.tenantId}: ${describePrismaError(error)}`,
          );
          this.backOff(kind, candidate.customerId, now);
        }
      }
      if (candidates.length < this.batchSize) break;
      after = candidates[candidates.length - 1];
      if (batch === MAX_BATCHES_PER_TICK - 1) {
        this.logger.warn(
          `credit ${kind} sweep: per-tick cap of ${MAX_BATCHES_PER_TICK} batches reached; the rest continues next tick`,
        );
      }
    }
    return total;
  }

  // ------------------------------------------------------------------ S7

  /** Customers with overdue debt and no alert today. Overridable seam. */
  protected readOverdueCandidates(
    now: Date,
    today: string,
    after: CustomerCandidate | null,
    excluded: string[],
  ): Promise<CustomerCandidate[]> {
    const cutoff = overdueCutoff(now, this.timeZone());
    return this.prisma.$queryRaw<CustomerCandidate[]>(Prisma.sql`
      SELECT DISTINCT s."tenantId", s."customerId"
      FROM "sales" s
      WHERE s."status" = 'CONFIRMED' AND s."openDebtCents" > 0
        AND s."customerId" IS NOT NULL
        AND s."dueDate" < (${cutoff.toISOString()}::timestamptz AT TIME ZONE 'UTC')
        AND NOT EXISTS (
          SELECT 1 FROM "customer_credit_overdue_alerts" a
          WHERE a."tenantId" = s."tenantId" AND a."customerId" = s."customerId"
            AND a."day" = ${toDate(today)})
        ${after ? Prisma.sql`AND (s."tenantId", s."customerId") > (${after.tenantId}, ${after.customerId})` : Prisma.empty}
        ${excluded.length > 0 ? Prisma.sql`AND s."customerId" NOT IN (${Prisma.join(excluded)})` : Prisma.empty}
      ORDER BY s."tenantId", s."customerId" LIMIT ${this.batchSize}`);
  }

  private async alert(
    candidate: CustomerCandidate,
    now: Date,
    today: string,
  ): Promise<'alerted' | 'stale'> {
    const tx = this.tenantPrisma.getClient();
    const { tenantId, customerId } = candidate;
    const [debt] = await tx.$queryRaw<
      Array<{
        openDebtCents: bigint | number;
        overdueDebtCents: bigint | number;
        overdueCount: number;
      }>
    >(
      customerSalesMetricsSql({
        tenantId,
        customerId: Prisma.sql`${customerId}`,
        overdueBefore: overdueCutoff(now, this.timeZone()),
      }),
    );
    const overdueDebtCents = Number(debt?.overdueDebtCents ?? 0);
    if (overdueDebtCents <= 0) return 'stale';
    const inserted = await tx.$executeRaw(Prisma.sql`
      INSERT INTO "customer_credit_overdue_alerts" ("tenantId", "customerId", "day")
      VALUES (${tenantId}, ${customerId}, ${toDate(today)})
      ON CONFLICT DO NOTHING`);
    if (inserted === 0) return 'stale';
    const customer = await tx.customer.findFirst({
      where: { tenantId, id: customerId },
      select: { firstName: true, lastName: true },
    });
    await enqueueCreditOverdueNotice(tx, tenantId, {
      customerId,
      customerName: displayName(customer),
      day: today,
      openDebtCents: Number(debt.openDebtCents),
      overdueDebtCents,
      overdueCount: Number(debt.overdueCount),
    });
    return 'alerted';
  }

  /** Alert marks older than a week (bounded). Overridable seam. */
  protected pruneAlerts(today: string): Promise<number> {
    return this.prisma.$executeRaw(Prisma.sql`
      DELETE FROM "customer_credit_overdue_alerts"
      WHERE ctid IN (
        SELECT ctid FROM "customer_credit_overdue_alerts"
        WHERE "day" < ${toDate(addDays(today, -ALERT_RETENTION_DAYS))}
        LIMIT ${PRUNE_LIMIT})`);
  }

  // ------------------------------------------------------------------ S8

  /**
   * Customers of switched-on branches with an unhandled due stage: per open
   * sale, the latest offset whose day (due day + offset) is reached, after
   * the day of the sale and at most the grace days late. The SQL mirror of
   * `planCreditReminder` (which decides again under the lock). Due days far
   * outside every possible stage are not read. Overridable seam.
   */
  protected readReminderCandidates(
    today: string,
    after: CustomerCandidate | null,
    excluded: string[],
  ): Promise<CustomerCandidate[]> {
    const from = addDays(
      today,
      -(CREDIT_REMINDER_OFFSET_MAX + CREDIT_REMINDER_GRACE_DAYS + 1),
    );
    const to = addDays(today, 31);
    return this.prisma.$queryRaw<CustomerCandidate[]>(Prisma.sql`
      SELECT DISTINCT s."tenantId", s."customerId"
      FROM "tenant_pos_settings" p
      JOIN "sales" s ON s."tenantId" = p."tenantId"
      JOIN "customers" c ON c."id" = s."customerId" AND c."tenantId" = s."tenantId"
      CROSS JOIN LATERAL (
        SELECT max(o) AS "offset" FROM unnest(p."creditReminderOffsetsDays") o
        WHERE (s."dueDate"::date + o) <= ${toDate(today)}
          AND (s."confirmedAt" IS NULL OR (s."dueDate"::date + o) > s."confirmedAt"::date)
      ) r
      WHERE p."creditRemindersEnabled"
        AND s."status" = 'CONFIRMED' AND s."openDebtCents" > 0
        AND s."dueDate" IS NOT NULL
        AND s."dueDate" >= ${toDate(from)} AND s."dueDate" < ${toDate(to)}
        AND c."archivedAt" IS NULL
        AND r."offset" IS NOT NULL
        AND ${toDate(today)} - (s."dueDate"::date + r."offset") <= ${CREDIT_REMINDER_GRACE_DAYS}
        AND NOT EXISTS (
          SELECT 1 FROM "customer_credit_reminder_stages" st
          WHERE st."tenantId" = s."tenantId" AND st."customerId" = s."customerId"
            AND st."dueDate" = s."dueDate"::date AND st."offsetDays" = r."offset")
        ${after ? Prisma.sql`AND (s."tenantId", s."customerId") > (${after.tenantId}, ${after.customerId})` : Prisma.empty}
        ${excluded.length > 0 ? Prisma.sql`AND s."customerId" NOT IN (${Prisma.join(excluded)})` : Prisma.empty}
      ORDER BY s."tenantId", s."customerId" LIMIT ${this.batchSize}`);
  }

  private async remind(
    candidate: CustomerCandidate,
    now: Date,
    timeZone: string,
  ): Promise<'sent' | 'noPhone' | 'stale'> {
    const tx = this.tenantPrisma.getClient();
    const { tenantId, customerId } = candidate;
    const key = `credit-reminder:${tenantId}:${customerId}`;
    await tx.$queryRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
    );
    const settings = await tx.tenantPosSettings.findUnique({
      where: { tenantId },
      select: { creditRemindersEnabled: true, creditReminderOffsetsDays: true },
    });
    if (!settings?.creditRemindersEnabled) return 'stale';
    const customer = await tx.customer.findFirst({
      where: { tenantId, id: customerId },
      select: {
        firstName: true,
        lastName: true,
        phoneCountryCode: true,
        phone: true,
        archivedAt: true,
      },
    });
    if (!customer || customer.archivedAt) return 'stale';
    const debts = await tx.sale.findMany({
      where: {
        tenantId,
        customerId,
        status: 'CONFIRMED',
        openDebtCents: { gt: 0 },
      },
      select: {
        id: true,
        folio: true,
        openDebtCents: true,
        confirmedAt: true,
        dueDate: true,
      },
    });
    const sent = await tx.$queryRaw<
      Array<{ dueDate: string; offsetDays: number }>
    >(Prisma.sql`
      SELECT to_char("dueDate", 'YYYY-MM-DD') AS "dueDate", "offsetDays"
      FROM "customer_credit_reminder_stages"
      WHERE "tenantId" = ${tenantId} AND "customerId" = ${customerId}`);
    const plan = planCreditReminder(
      {
        enabled: true,
        offsetsDays: settings.creditReminderOffsetsDays,
        debts: debts.map((sale) => ({
          saleId: sale.id,
          folio: sale.folio,
          openDebtCents: sale.openDebtCents,
          confirmedAt: sale.confirmedAt,
          dueDate: sale.dueDate,
        })),
        sentStages: sent,
      },
      now,
      timeZone,
    );
    if (plan.kind === 'none') return 'stale';

    const hasPhone = Boolean(customer.phoneCountryCode && customer.phone);
    await this.recordStages(
      tenantId,
      customerId,
      plan.stages,
      hasPhone ? 'SENT' : 'NO_PHONE',
    );
    if (!hasPhone) return 'noPhone';
    await enqueueCreditReminder(tx, tenantId, {
      customerId,
      customerFirstName: customer.firstName,
      customerName: displayName(customer),
      // SAFETY: `hasPhone` checked both.
      phoneCountryCode: customer.phoneCountryCode as string,
      phone: customer.phone as string,
      reminderKey: creditReminderKey(plan.stages),
      asOf: plan.today,
      stages: plan.stages,
      sales: plan.sales,
      totalOpenDebtCents: plan.totalOpenDebtCents,
      overdueDebtCents: plan.overdueDebtCents,
    });
    return 'sent';
  }

  private async recordStages(
    tenantId: string,
    customerId: string,
    stages: readonly CreditReminderStage[],
    outcome: 'SENT' | 'NO_PHONE',
  ): Promise<void> {
    const tx = this.tenantPrisma.getClient();
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "customer_credit_reminder_stages"
        ("tenantId", "customerId", "dueDate", "offsetDays", "outcome")
      VALUES ${Prisma.join(
        stages.map(
          (stage) =>
            Prisma.sql`(${tenantId}, ${customerId}, ${toDate(stage.dueDate)}, ${stage.offsetDays}, ${outcome})`,
        ),
      )}
      ON CONFLICT DO NOTHING`);
  }

  /**
   * Stage rows whose due day is past every possible stage (largest offset +
   * grace), bounded. Overridable seam.
   */
  protected pruneStages(today: string): Promise<number> {
    const before = addDays(
      today,
      -(CREDIT_REMINDER_OFFSET_MAX + CREDIT_REMINDER_GRACE_DAYS + 1),
    );
    return this.prisma.$executeRaw(Prisma.sql`
      DELETE FROM "customer_credit_reminder_stages"
      WHERE ctid IN (
        SELECT ctid FROM "customer_credit_reminder_stages"
        WHERE "dueDate" < ${toDate(before)}
        LIMIT ${PRUNE_LIMIT})`);
  }

  // ------------------------------------------------------------- backoff

  private backOff(kind: string, customerId: string, now: Date): void {
    const key = `${kind}:${customerId}`;
    this.backoff.delete(key);
    this.backoff.set(key, now.getTime() + FAILURE_BACKOFF_MS);
    while (this.backoff.size > MAX_BACKED_OFF) {
      const oldest = this.backoff.keys().next().value as string;
      this.backoff.delete(oldest);
    }
  }

  private backedOff(kind: string, now: Date): string[] {
    const ids: string[] = [];
    const prefix = `${kind}:`;
    for (const [key, until] of this.backoff) {
      if (!key.startsWith(prefix)) continue;
      if (until > now.getTime()) ids.push(key.slice(prefix.length));
      else this.backoff.delete(key);
    }
    return ids;
  }
}

/** «Ana López»; the first name alone without a last name. */
function displayName(
  customer: { firstName: string; lastName: string | null } | null,
): string {
  if (!customer) return '';
  return [customer.firstName, customer.lastName]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(' ')
    .trim();
}
