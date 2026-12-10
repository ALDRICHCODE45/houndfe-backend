/**
 * bot-sale-cancel / T2 (S9, owner L5 + L6; doc 74 §2, §9; bot contract §6.4,
 * §7.3) — the approval reminders of a pending CANCELLATION request. A request
 * never expires nor decides itself (L5): every `botCancelApprovalReminderHours`
 * while it stays open, the `approve:SaleCancellation` holders get
 * `sale.cancel_approval_reminder` (repeated, L6); the FIRST reminder only
 * also feeds the bot `sale.cancel_still_pending` (L6: «el bot le avisa al
 * cliente solo la primera vez»). `reminderCount` / `lastReminderAt` are shown
 * on the request (`GET /chatbot-requests/:id` → `decision`).
 *
 * It rides the hold sweep's clock (`SaleHoldSweepScheduler.poll`, like the
 * payment reminders and the credit sweeps) — no timer of its own. One
 * candidate = ONE short tenant transaction:
 *
 *   1. due rows are read WITHOUT locks through the partial index
 *      `sale_cancellation_requests_reminder_due_idx` (`nextReminderAt <=
 *      now`), oldest first, bounded;
 *   2. the wrapping request row is taken `FOR UPDATE SKIP LOCKED` (a resolve,
 *      a POS cancel or another replica holding it means "not now"), then the
 *      wrapped row; a request already closed only clears `nextReminderAt`;
 *   3. the counter, `lastReminderAt` and the next due instant (now + the
 *      branch's CURRENT period) commit with the notice and, on the first
 *      reminder, the feed item (its unique index keeps it single anyway).
 *
 * T2 verifier follow-up — a request whose sale is no longer CONFIRMED stops
 * reminding (`closed`): when the sale is CANCELED (a legacy race left the
 * request open) the request itself closes CANCELLED (`SALE_CANCELED`), like
 * a POS cancel closes it (`SalesService.closeCancellationRequestsOfCanceled`).
 *
 * Lock order: request row, then the wrapped row, then the feed's per-tenant
 * advisory lock, then the customer group — the same order as a resolve
 * (request → wrapped row). The sweep never waits on a sale's cancel lock.
 * Not held until the branch opens (unlike the SLA notices): a documented T2
 * simplification.
 */
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { describePrismaError } from '../chatbot-requests/infrastructure/prisma-error-detail';
import { enqueueSaleCancelRequestItem } from '../chatbot-requests/infrastructure/sale-feed-writes';
import { formatFolio } from '../chatbot-requests/application/chatbot-request-commands.service';
import { enqueueSaleCancelApprovalReminderNotice } from '../notifications/infrastructure/sale-cancel-approval-notice.writer';
import { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { TenantRunnerService } from '../shared/tenant/tenant-runner.service';
import { lockRequestRow } from '../chatbot-requests/infrastructure/chatbot-request-writes';
import { readBotCancelSettings } from './refunds/cancel-refund-policy';
import { SalesService } from './sales.service';

export interface CancelApprovalReminderResult {
  candidates: number;
  /** Staff reminders written (each repeat counts). */
  reminded: number;
  /** `sale.cancel_still_pending` items written (first reminders). */
  botNotified: number;
  /** The request was already closed: its reminders were switched off. */
  closed: number;
  /** Moved meanwhile (not due any more). */
  stale: number;
  /** Locked by someone else or gone. */
  skipped: number;
  failed: number;
}

interface Candidate {
  id: string;
  tenantId: string;
}

type Outcome = 'reminded' | 'closed' | 'stale' | 'skipped';

const BATCH = 100;
const HOUR_MS = 3_600_000;

export const emptyCancelApprovalReminderResult =
  (): CancelApprovalReminderResult => ({
    candidates: 0,
    reminded: 0,
    botNotified: 0,
    closed: 0,
    stale: 0,
    skipped: 0,
    failed: 0,
  });

@Injectable()
export class CancelApprovalReminderSweepStore {
  private readonly logger = new Logger(CancelApprovalReminderSweepStore.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly tenantRunner: TenantRunnerService,
    private readonly sales: SalesService,
  ) {}

  /** One bounded run (oldest due first): the seam of the specs. */
  async tick(now: Date = new Date()): Promise<CancelApprovalReminderResult> {
    const result = emptyCancelApprovalReminderResult();
    const candidates = await this.prisma.$queryRaw<Candidate[]>(Prisma.sql`
      SELECT scr."id", scr."tenantId"
      FROM "sale_cancellation_requests" scr
      WHERE scr."nextReminderAt" IS NOT NULL AND scr."nextReminderAt" <= ${now}
      ORDER BY scr."nextReminderAt", scr."id"
      LIMIT ${BATCH}`);
    result.candidates = candidates.length;
    for (const candidate of candidates) {
      try {
        const { outcome, botNotified } = await this.tenantRunner.runWithTenant(
          candidate.tenantId,
          () =>
            this.tenantPrisma.runInTransaction(() =>
              this.handle(candidate, now),
            ),
        );
        result[outcome] += 1;
        if (botNotified) result.botNotified += 1;
      } catch (error) {
        result.failed += 1;
        // Ids and tenant only: no customer data in logs.
        this.logger.error(
          `cancel approval reminder failed for ${candidate.id} tenant ${candidate.tenantId}: ${describePrismaError(error)}`,
        );
      }
    }
    return result;
  }

  private async handle(
    candidate: Candidate,
    now: Date,
  ): Promise<{ outcome: Outcome; botNotified: boolean }> {
    const tx = this.tenantPrisma.getClient();
    const { id, tenantId } = candidate;
    const [request] = await tx.$queryRaw<
      Array<{ id: string; folio: number; status: string; createdAt: Date }>
    >(Prisma.sql`
      SELECT cr."id", cr."folio", cr."status"::text AS "status", cr."createdAt"
      FROM "chatbot_requests" cr
      WHERE cr."tenantId" = ${tenantId} AND cr."saleCancellationRequestId" = ${id}
      FOR UPDATE SKIP LOCKED`);
    if (!request) return { outcome: 'skipped', botNotified: false };
    const [wrapped] = await tx.$queryRaw<
      Array<{
        saleId: string;
        reminderCount: number;
        nextReminderAt: Date | null;
      }>
    >(Prisma.sql`
      SELECT "saleId", "reminderCount", "nextReminderAt"
      FROM "sale_cancellation_requests"
      WHERE "tenantId" = ${tenantId} AND "id" = ${id}
      FOR UPDATE`);
    if (!wrapped?.nextReminderAt || wrapped.nextReminderAt > now) {
      return { outcome: 'stale', botNotified: false };
    }
    if (request.status !== 'NEW' && request.status !== 'IN_PROGRESS') {
      await tx.saleCancellationRequest.updateMany({
        where: { tenantId, id },
        data: { nextReminderAt: null },
      });
      return { outcome: 'closed', botNotified: false };
    }
    const saleState = await tx.sale.findFirst({
      where: { tenantId, id: wrapped.saleId },
      select: { status: true },
    });
    if (saleState?.status !== 'CONFIRMED') {
      if (saleState?.status === 'CANCELED') {
        // Re-entrant: the row is already ours (SKIP LOCKED above).
        const row = await lockRequestRow(tx, tenantId, request.id);
        if (row) {
          await this.sales.closeCancellationRequestsOfCanceled(
            wrapped.saleId,
            [row],
            null,
          );
        }
      }
      await tx.saleCancellationRequest.updateMany({
        where: { tenantId, id },
        data: { nextReminderAt: null },
      });
      return { outcome: 'closed', botNotified: false };
    }

    const settings = await readBotCancelSettings(tx, tenantId);
    const reminderNumber = wrapped.reminderCount + 1;
    await tx.saleCancellationRequest.updateMany({
      where: { tenantId, id, reminderCount: wrapped.reminderCount },
      data: {
        reminderCount: reminderNumber,
        lastReminderAt: now,
        nextReminderAt: new Date(
          now.getTime() + settings.botCancelApprovalReminderHours * HOUR_MS,
        ),
      },
    });
    const sale = await tx.sale.findFirstOrThrow({
      where: { tenantId, id: wrapped.saleId },
      select: {
        id: true,
        folio: true,
        paidCents: true,
        customerId: true,
        customer: { select: { firstName: true, lastName: true } },
      },
    });
    await enqueueSaleCancelApprovalReminderNotice(tx, tenantId, {
      requestId: request.id,
      saleId: sale.id,
      saleFolio: sale.folio,
      amountCents: sale.paidCents,
      customerId: sale.customerId,
      customerName: sale.customer
        ? [sale.customer.firstName, sale.customer.lastName]
            .filter(Boolean)
            .join(' ')
        : null,
      requestedAt: request.createdAt.toISOString(),
      reminderNumber,
    });
    let botNotified = false;
    if (reminderNumber === 1) {
      botNotified = await enqueueSaleCancelRequestItem(
        tx,
        tenantId,
        { id: sale.id, folio: sale.folio, customerId: sale.customerId },
        { requestId: request.id, requestFolio: formatFolio(request.folio) },
        { type: 'still_pending', requestedAt: request.createdAt },
      );
    }
    return { outcome: 'reminded', botNotified };
  }
}
