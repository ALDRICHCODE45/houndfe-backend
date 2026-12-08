/**
 * payment-reminders / T1 (S3, S4) — the payment reminder sweep of unpaid bot
 * orders: `sale.payment_reminder` AFTER_ORDER (confirmedAt + 3 h) and
 * BEFORE_DUE (paymentDueAt − 24 h, deadlines over 24 h only). Same shape as
 * the hold sweep (`sale-hold-sweep.store.ts`); it runs on the hold sweep's
 * clock (`SaleHoldSweepScheduler.poll`), never with a timer of its own. One
 * candidate = ONE short transaction:
 *
 *   1. candidates are read WITHOUT locks through the partial index
 *      `sales_payment_reminder_due_idx` (stage < 2, deadline set, CONFIRMED,
 *      CREDIT, nothing paid, no pay-in-store hold), joined to the tenants
 *      whose `paymentRemindersEnabled` is ON, minus sales with a PENDING
 *      receipt, and only when something is due (AFTER_ORDER, BEFORE_DUE or
 *      the deadline itself). A switched-off tenant's rows are never read, so
 *      their stage never moves (S2: turning it on later sends what is due
 *      from then). Oldest deadline first, keyset (`paymentDueAt`, id);
 *   2. inside the tenant runner and one tenant transaction, the SALE row is
 *      taken `FOR UPDATE SKIP LOCKED` (a payment, a receipt confirmation, a
 *      pay-in-store mark or another replica holding it means "not now") and
 *      re-read with the switch and the PENDING receipt probe: a candidate
 *      whose stage moved is stale;
 *   3. `planPaymentReminder` decides from the locked facts (every candidate
 *      rule again, incl. `holdExpiresAt` / `paymentIntent`); the feed item
 *      and the new `paymentReminderStage` commit together, the stage write
 *      guarded by the stage read under the lock. The feed's unique index on
 *      (tenant, sale, type, kind) makes a second insert a no-op anyway.
 *
 * Lock order: the sale row first, then the feed's per-tenant advisory lock
 * (the enqueue), as every sale feed writer. A candidate whose transaction
 * throws is backed off in memory for a minute (per process).
 */
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { describePrismaError } from '../chatbot-requests/infrastructure/prisma-error-detail';
import { enqueuePaymentReminder } from '../chatbot-requests/infrastructure/sale-feed-writes';
import { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { TenantRunnerService } from '../shared/tenant/tenant-runner.service';
import {
  AFTER_ORDER_DELAY_MS,
  BEFORE_DUE_LEAD_MS,
  PAYMENT_REMINDER_STAGE,
  planPaymentReminder,
} from './domain/payment-reminder';

export interface PaymentReminderSweepResult {
  candidates: number;
  /** `sale.payment_reminder` kind AFTER_ORDER enqueued. */
  afterOrder: number;
  /** `sale.payment_reminder` kind BEFORE_DUE enqueued. */
  beforeDue: number;
  /** Deadline passed with nothing left to send: stage 2, no item. */
  closed: number;
  /** Moved by a payment, a hold, a receipt, the switch or another sweep. */
  stale: number;
  /** Locked or gone. */
  skipped: number;
  failed: number;
}

export interface PaymentReminderCursor {
  dueAt: Date;
  id: string;
}

export interface PaymentReminderCandidate {
  id: string;
  tenantId: string;
  paymentDueAt: Date;
  stage: number;
}

interface LockedSale {
  folio: string | null;
  channel: string;
  status: string;
  paymentStatus: string | null;
  paidCents: number;
  totalCents: number;
  customerId: string | null;
  paymentIntent: string | null;
  holdExpiresAt: Date | null;
  confirmedAt: Date | null;
  paymentDueAt: Date | null;
  stage: number;
}

type Outcome = keyof Omit<PaymentReminderSweepResult, 'candidates' | 'failed'>;

export const PAYMENT_REMINDER_FAILURE_BACKOFF_MS = 60_000;
const MAX_BACKED_OFF = 1_000;
const MAX_BATCHES_PER_TICK = 5;

export const emptyPaymentReminderResult = (): PaymentReminderSweepResult => ({
  candidates: 0,
  afterOrder: 0,
  beforeDue: 0,
  closed: 0,
  stale: 0,
  skipped: 0,
  failed: 0,
});

@Injectable()
export class PaymentReminderSweepStore {
  private readonly logger = new Logger(PaymentReminderSweepStore.name);
  readonly batchSize = 100;
  /** Sale id -> instant before which it is not retried. */
  private readonly backoff = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly tenantRunner: TenantRunnerService,
  ) {}

  /** One bounded run (5 × 100, oldest deadline first): the seam of the specs. */
  async tick(now: Date = new Date()): Promise<PaymentReminderSweepResult> {
    const total = emptyPaymentReminderResult();
    let after: PaymentReminderCursor | null = null;
    for (let batch = 0; batch < MAX_BATCHES_PER_TICK; batch++) {
      const { last, ...result } = await this.runBatch(now, after);
      for (const key of Object.keys(total) as Array<
        keyof PaymentReminderSweepResult
      >) {
        total[key] += result[key];
      }
      if (result.candidates < this.batchSize || last === null) break;
      after = last;
      if (batch === MAX_BATCHES_PER_TICK - 1) {
        this.logger.warn(
          `payment reminder sweep: per-tick cap of ${MAX_BATCHES_PER_TICK} batches reached; the rest continues next tick`,
        );
      }
    }
    return total;
  }

  /** The due candidates, oldest deadline first. Overridable seam of the specs. */
  protected readCandidates(
    now: Date,
    after: PaymentReminderCursor | null,
    excluded: string[],
  ): Promise<PaymentReminderCandidate[]> {
    const afterOrderCut = new Date(now.getTime() - AFTER_ORDER_DELAY_MS);
    const beforeDueCut = new Date(now.getTime() + BEFORE_DUE_LEAD_MS);
    return this.prisma.$queryRaw<PaymentReminderCandidate[]>(Prisma.sql`
      SELECT s."id", s."tenantId", s."paymentDueAt",
             s."paymentReminderStage" AS "stage"
      FROM "sales" s
      JOIN "chatbot_attention_settings" c
        ON c."tenantId" = s."tenantId" AND c."paymentRemindersEnabled"
      WHERE s."paymentReminderStage" < ${PAYMENT_REMINDER_STAGE.DONE}
        AND s."paymentDueAt" IS NOT NULL
        AND s."status" = 'CONFIRMED' AND s."paymentStatus" = 'CREDIT'
        AND s."paidCents" = 0 AND s."holdExpiresAt" IS NULL
        AND s."channel" = 'ONLINE' AND s."paymentIntent" IS NULL
        AND s."customerId" IS NOT NULL AND s."confirmedAt" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM "receipt_evidences" r
          WHERE r."tenantId" = s."tenantId" AND r."saleId" = s."id"
            AND r."status" = 'PENDING')
        AND (s."paymentDueAt" <= ${now}
             OR (s."paymentDueAt" <= ${beforeDueCut}
                 AND s."paymentDueAt" - s."confirmedAt"
                     > ${BEFORE_DUE_LEAD_MS} * interval '1 millisecond')
             OR (s."paymentReminderStage" = ${PAYMENT_REMINDER_STAGE.NONE}
                 AND s."confirmedAt" <= ${afterOrderCut}))
      ${after ? Prisma.sql`AND (s."paymentDueAt", s."id") > (${after.dueAt}, ${after.id})` : Prisma.empty}
      ${excluded.length > 0 ? Prisma.sql`AND s."id" NOT IN (${Prisma.join(excluded)})` : Prisma.empty}
      ORDER BY s."paymentDueAt", s."id" LIMIT ${this.batchSize}`);
  }

  async runBatch(
    now: Date = new Date(),
    after: PaymentReminderCursor | null = null,
  ): Promise<
    PaymentReminderSweepResult & { last: PaymentReminderCursor | null }
  > {
    const result = emptyPaymentReminderResult();
    const candidates = await this.readCandidates(
      now,
      after,
      this.backedOff(now),
    );
    result.candidates = candidates.length;
    const tail = candidates[candidates.length - 1];
    const last = tail ? { dueAt: tail.paymentDueAt, id: tail.id } : null;
    for (const candidate of candidates) {
      try {
        const outcome = await this.tenantRunner.runWithTenant(
          candidate.tenantId,
          () =>
            this.tenantPrisma.runInTransaction(() =>
              this.handle(candidate, now),
            ),
        );
        result[outcome] += 1;
      } catch (error) {
        result.failed += 1;
        // Ids and tenant only: no customer data in logs.
        this.logger.error(
          `payment reminder sweep failed for sale ${candidate.id} tenant ${candidate.tenantId}: ${describePrismaError(error)}`,
        );
        this.backOff(candidate.id, now);
      }
    }
    return { ...result, last };
  }

  private backOff(saleId: string, now: Date): void {
    this.backoff.delete(saleId);
    this.backoff.set(
      saleId,
      now.getTime() + PAYMENT_REMINDER_FAILURE_BACKOFF_MS,
    );
    while (this.backoff.size > MAX_BACKED_OFF) {
      const oldest = this.backoff.keys().next().value as string;
      this.backoff.delete(oldest);
    }
  }

  private backedOff(now: Date): string[] {
    const ids: string[] = [];
    for (const [id, until] of this.backoff) {
      if (until > now.getTime()) ids.push(id);
      else this.backoff.delete(id);
    }
    return ids;
  }

  protected async handle(
    candidate: PaymentReminderCandidate,
    now: Date,
  ): Promise<Outcome> {
    const tx = this.tenantPrisma.getClient();
    const { id, tenantId } = candidate;
    const [row] = await tx.$queryRaw<LockedSale[]>(Prisma.sql`
      SELECT "folio", "channel"::text AS "channel", "status"::text AS "status",
             "paymentStatus"::text AS "paymentStatus", "paidCents",
             "totalCents", "customerId",
             "paymentIntent"::text AS "paymentIntent", "holdExpiresAt",
             "confirmedAt", "paymentDueAt",
             "paymentReminderStage" AS "stage"
      FROM "sales"
      WHERE "tenantId" = ${tenantId} AND "id" = ${id}
      FOR UPDATE SKIP LOCKED`);
    if (!row) return 'skipped';
    // Under the lock the row is the truth: a replica moved the stage.
    if (row.stage !== candidate.stage) return 'stale';

    const [settings] = await tx.$queryRaw<
      Array<{ paymentRemindersEnabled: boolean }>
    >(Prisma.sql`
      SELECT "paymentRemindersEnabled" FROM "chatbot_attention_settings"
      WHERE "tenantId" = ${tenantId}`);
    const pending = await tx.$queryRaw<unknown[]>(Prisma.sql`
      SELECT 1 FROM "receipt_evidences"
      WHERE "tenantId" = ${tenantId} AND "saleId" = ${id}
        AND "status" = 'PENDING'
      LIMIT 1`);

    const plan = planPaymentReminder(
      {
        enabled: settings?.paymentRemindersEnabled === true,
        channel: row.channel,
        status: row.status,
        paymentStatus: row.paymentStatus,
        paidCents: row.paidCents,
        pendingReceipt: pending.length > 0,
        paymentIntent: row.paymentIntent,
        holdExpiresAt: row.holdExpiresAt,
        customerId: row.customerId,
        confirmedAt: row.confirmedAt,
        paymentDueAt: row.paymentDueAt,
        stage: row.stage,
      },
      now,
    );
    // Non-candidates and the switch OFF: no item and no stage write.
    if (plan.kind === 'wait') return 'stale';

    let outcome: Outcome;
    let nextStage: number;
    if (plan.kind === 'send') {
      await enqueuePaymentReminder(
        tx,
        tenantId,
        {
          id,
          folio: row.folio,
          totalCents: row.totalCents,
          // SAFETY: a `send` plan requires `paymentDueAt` (candidate rule).
          paymentDueAt: row.paymentDueAt as Date,
          customerId: row.customerId,
        },
        plan.reminder,
      );
      outcome = plan.reminder === 'AFTER_ORDER' ? 'afterOrder' : 'beforeDue';
      nextStage = plan.nextStage;
    } else {
      outcome = 'closed';
      nextStage = PAYMENT_REMINDER_STAGE.DONE;
    }
    // Guarded by the stage read under the lock.
    await tx.$executeRaw(Prisma.sql`
      UPDATE "sales" SET "paymentReminderStage" = ${nextStage}
      WHERE "tenantId" = ${tenantId} AND "id" = ${id}
        AND "paymentReminderStage" = ${row.stage}`);
    return outcome;
  }
}
