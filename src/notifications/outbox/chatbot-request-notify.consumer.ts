/**
 * Dedicated consumer of `chatbot_request.notify` rows (unit 6; contract §5.1).
 *
 * Each row is processed in ONE local transaction (no external call inside):
 * claim the row (`FOR UPDATE SKIP LOCKED`, so replicas never share one),
 * resolve its recipients from permissions, insert the in-app notifications
 * (idempotent per `dedupKey`), insert one email job per person whose
 * preference allows it, call the realtime hook, and mark the row PUBLISHED.
 * A crash rolls everything back and the row stays PENDING, so there is no
 * lease and no half-done notice. A row that keeps failing backs off and ends
 * FAILED (visible to an administrator) without blocking the rest.
 *
 * It never reads `NotificationSettings` (R8): a tenant without it still gets
 * request notices.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { OutboxEventStatus, type Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma/prisma.service';
import {
  NOTICE_EMAIL_EVENT_TYPE,
  NOTICE_NOTIFY_EVENT_TYPE,
  NOTICE_TYPES,
  SLA_NOTICE_TYPES,
  batchWindowEnd,
  emailModeOf,
  slaNoticeDropReason,
  type ChatbotRequestNotice,
  type NoticePayload,
  type NoticeReason,
  type SlaDropReason,
  type SlaNoticeRequestFacts,
} from '../domain/chatbot-request-notice';
import {
  NOTIFICATION_EVENTS,
  type NotificationEventsPort,
} from '../domain/notification-events.port';
import {
  BACKORDER_NOTICE_GRANTS,
  asBackorderNotice,
  type BackorderNotice,
  type BackorderNoticePayload,
} from '../domain/backorder-notice';
import {
  SALE_HOLD_REVIEW_GRANTS,
  asSaleHoldReviewNotice,
  type SaleHoldReviewNotice,
  type SaleHoldReviewPayload,
} from '../domain/sale-hold-notice';
import {
  TRANSFER_NOTICE_GRANTS,
  asTransferNotice,
  type TransferNotice,
  type TransferNoticePayload,
} from '../domain/transfer-notice';
import {
  CREDIT_NOTICE_GRANTS,
  asCreditNotice,
  creditNoticePayload,
  type CreditNotice,
} from '../domain/credit-notice';
import {
  SALE_CANCEL_APPROVAL_GRANTS,
  asSaleCancelApprovalNotice,
  saleCancelApprovalPayload,
  type SaleCancelApprovalNotice,
} from '../domain/sale-cancel-approval-notice';
import {
  REFUND_NOTICE_GRANTS,
  asRefundNotice,
  refundNoticePayload,
  type RefundNotice,
} from '../domain/refund-notice';
import {
  SALE_MOVED_GRANTS,
  asSaleMovedNotice,
  saleMovedRecipients,
  type SaleMovedNotice,
  type SaleMovedPayload,
} from '../domain/sale-moved-notice';
import {
  STAFF_MOVED_GRANTS,
  asStaffMovedNotice,
  staffMovedRecipients,
  type StaffMovedNotice,
  type StaffMovedPayload,
} from '../domain/staff-moved-notice';
import {
  CUSTOMER_MOVED_GRANTS,
  asCustomerMovedNotice,
  type CustomerMovedNotice,
  type CustomerMovedPayload,
} from '../domain/customer-moved-notice';
import {
  emailDisabledAmong,
  resolveRecipients,
  usersWithGrants,
} from '../infrastructure/notice-recipients';

export const NOTICE_NOTIFY_BATCH_SIZE = Symbol.for('NoticeNotifyBatchSize');
export const NOTICE_NOTIFY_MAX_RETRIES = Symbol.for('NoticeNotifyMaxRetries');
export const NOTICE_CLOCK = Symbol.for('NoticeClock');

const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_MAX_RETRIES = 5;
/** Backoff per failed attempt (1-based), capped at the last entry. */
const BACKOFF_MS = [2_000, 5_000, 15_000, 60_000, 300_000];

interface NotifyRow {
  id: string;
  tenantId: string;
  payload: unknown;
  retryCount: number;
}

/** Carries the row id out of a rolled-back transaction. */
class RowFailure extends Error {
  constructor(
    readonly row: NotifyRow,
    readonly reason: unknown,
  ) {
    super('notify row failed');
  }
}

@Injectable()
export class ChatbotRequestNotifyConsumer {
  private readonly logger = new Logger(ChatbotRequestNotifyConsumer.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(NOTIFICATION_EVENTS)
    private readonly events: NotificationEventsPort,
    @Inject(NOTICE_CLOCK) private readonly now: () => Date,
    @Inject(NOTICE_NOTIFY_BATCH_SIZE)
    private readonly batchSize: number = DEFAULT_BATCH_SIZE,
    @Inject(NOTICE_NOTIFY_MAX_RETRIES)
    private readonly maxRetries: number = DEFAULT_MAX_RETRIES,
  ) {}

  /** In-app notices should feel live, so this ticks every second. */
  @Interval(1000)
  async poll(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      let handled = 0;
      while (handled < this.batchSize && (await this.processOne())) handled++;
      return handled;
    } finally {
      this.running = false;
    }
  }

  /** Processes the oldest due row; `false` when there is none. */
  async processOne(): Promise<boolean> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const [row] = await tx.$queryRaw<NotifyRow[]>`
          SELECT id, "tenantId", payload, "retryCount"
          FROM outbox_events
          WHERE status = 'PENDING' AND "eventType" = ${NOTICE_NOTIFY_EVENT_TYPE}
            AND "nextAttemptAt" <= NOW()
          ORDER BY "createdAt" ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED`;
        if (!row) return false;
        try {
          await this.apply(tx, row);
        } catch (error) {
          throw new RowFailure(row, error);
        }
        return true;
      });
    } catch (error) {
      if (!(error instanceof RowFailure)) throw error;
      await this.markFailed(error.row, error.reason);
      return true;
    }
  }

  private async apply(tx: Prisma.TransactionClient, row: NotifyRow) {
    const saleNotice = asSaleHoldReviewNotice(row.payload);
    if (saleNotice) {
      await this.applySaleHoldReview(tx, row, saleNotice);
      return;
    }
    const backorderNotice = asBackorderNotice(row.payload);
    if (backorderNotice) {
      await this.applyBackorderNotice(tx, row, backorderNotice);
      return;
    }
    const transferNotice = asTransferNotice(row.payload);
    if (transferNotice) {
      await this.applyTransferNotice(tx, row, transferNotice);
      return;
    }
    const creditNotice = asCreditNotice(row.payload);
    if (creditNotice) {
      await this.applyCreditNotice(tx, row, creditNotice);
      return;
    }
    const refundNotice = asRefundNotice(row.payload);
    if (refundNotice) {
      await this.applyRefundNotice(tx, row, refundNotice);
      return;
    }
    const approvalNotice = asSaleCancelApprovalNotice(row.payload);
    if (approvalNotice) {
      await this.applySaleCancelApprovalNotice(tx, row, approvalNotice);
      return;
    }
    const movedNotice = asSaleMovedNotice(row.payload);
    if (movedNotice) {
      await this.applySaleMovedNotice(tx, row, movedNotice);
      return;
    }
    const staffMoved = asStaffMovedNotice(row.payload);
    if (staffMoved) {
      await this.applyStaffMovedNotice(tx, row, staffMoved);
      return;
    }
    const customerMoved = asCustomerMovedNotice(row.payload);
    if (customerMoved) {
      await this.applyCustomerMovedNotice(tx, row, customerMoved);
      return;
    }
    const notice = parseNotice(row.payload);
    // An SLA notice can be held until an opening: judge it against the request
    // as it is NOW. A drop is done, not failed (no retry), and delivers nothing.
    const dropped = await this.dropReason(tx, row.tenantId, notice);
    if (dropped) {
      await tx.outboxEvent.update({
        where: { id: row.id },
        data: {
          status: OutboxEventStatus.PUBLISHED,
          publishedAt: new Date(),
          lastError: `DROPPED:${dropped}`,
        },
      });
      // Ids only: a notice never carries customer data, and neither does a log.
      this.logger.log(
        `notify row dropped (${row.id}, tenant ${row.tenantId}, request ${notice.requestId}, ${notice.type}): ${dropped}`,
      );
      return;
    }
    const recipients = await resolveRecipients(tx, row.tenantId, notice);
    if (recipients.length > 0) {
      // Per person: `reason` (S10) is why the escalation reached THEM, so it is
      // decided here, when the row is created, and never recomputed.
      const payloadOf = (reason: NoticeReason | null): NoticePayload => ({
        folio: notice.folio,
        subtype: notice.subtype,
        ...(notice.cause ? { cause: notice.cause } : {}),
        ...(reason ? { reason } : {}),
        ...(notice.level ? { level: notice.level } : {}),
      });
      // `skipDuplicates` is ON CONFLICT DO NOTHING on (tenant, user, dedupKey):
      // only rows inserted now are returned, so a re-run never mails twice.
      const created = await tx.notification.createManyAndReturn({
        data: recipients.map(({ userId, reason }) => ({
          tenantId: row.tenantId,
          userId,
          type: notice.type,
          requestId: notice.requestId,
          // SAFETY: NoticePayload holds only numbers and strings.
          payload: payloadOf(reason) as unknown as Prisma.InputJsonObject,
          dedupKey: notice.dedupKey,
        })),
        skipDuplicates: true,
        select: { id: true, userId: true, type: true, requestId: true },
      });
      await this.enqueueEmails(tx, row.tenantId, notice, created);
      const events = created.map((item) => ({
        tenantId: row.tenantId,
        userId: item.userId,
        notificationId: item.id,
        type: item.type,
        requestId: item.requestId,
      }));
      if (this.events.publishCreatedMany) {
        await this.events.publishCreatedMany(tx, events);
      } else {
        for (const event of events) {
          await this.events.publishCreated(tx, event);
        }
      }
    }
    await tx.outboxEvent.update({
      where: { id: row.id },
      data: {
        status: OutboxEventStatus.PUBLISHED,
        publishedAt: new Date(),
        lastError: null,
      },
    });
  }

  /**
   * pay-in-store-pickup / T2 (S4): a sale notice. Same delivery as a request
   * notice (idempotent per `dedupKey`, realtime hook, row PUBLISHED in this
   * transaction) but no request (`requestId` null), recipients from
   * `update:Sale`, and no email.
   */
  private async applySaleHoldReview(
    tx: Prisma.TransactionClient,
    row: NotifyRow,
    notice: SaleHoldReviewNotice,
  ): Promise<void> {
    const payload: SaleHoldReviewPayload = {
      saleId: notice.saleId,
      saleFolio: notice.saleFolio,
      reason: notice.reason,
    };
    await this.deliverStaffNotice(tx, row, {
      type: notice.type,
      grants: SALE_HOLD_REVIEW_GRANTS,
      // SAFETY: the payload holds only strings.
      payload: payload as unknown as Prisma.InputJsonObject,
      dedupKey: notice.dedupKey,
    });
  }

  /**
   * restock-backorder / T2b: a backorder notice (reserved, expired, or the bot
   * could not deliver the arrival notice). Same delivery as the sale notice:
   * no request (`requestId` null), recipients from `read:Backorder`, no email.
   */
  private async applyBackorderNotice(
    tx: Prisma.TransactionClient,
    row: NotifyRow,
    notice: BackorderNotice,
  ): Promise<void> {
    const payload: BackorderNoticePayload = {
      backorderId: notice.backorderId,
      folio: notice.folio,
      productName: notice.productName,
      variantName: notice.variantName,
      quantity: notice.quantity,
      ...(notice.feedType ? { feedType: notice.feedType } : {}),
      ...(notice.reason ? { reason: notice.reason } : {}),
    };
    await this.deliverStaffNotice(tx, row, {
      type: notice.type,
      grants: BACKORDER_NOTICE_GRANTS,
      // SAFETY: the payload holds only strings and a number.
      payload: payload as unknown as Prisma.InputJsonObject,
      dedupKey: notice.dedupKey,
    });
  }

  /**
   * branch-transfers / T2 (S10): a transfer notice (sent, or received with
   * differences). Same delivery as the backorder notice: no request
   * (`requestId` null), recipients from the type's grant in the row's
   * sucursal (`receive` / `send:BranchTransfer`), no email.
   */
  private async applyTransferNotice(
    tx: Prisma.TransactionClient,
    row: NotifyRow,
    notice: TransferNotice,
  ): Promise<void> {
    const payload: TransferNoticePayload = {
      transferId: notice.transferId,
      folio: notice.folio,
      branchName: notice.branchName,
      quantity: notice.quantity,
    };
    await this.deliverStaffNotice(tx, row, {
      type: notice.type,
      grants: TRANSFER_NOTICE_GRANTS[notice.type],
      // SAFETY: the payload holds only strings and a number.
      payload: payload as unknown as Prisma.InputJsonObject,
      dedupKey: notice.dedupKey,
    });
  }

  /**
   * customer-credit / T2 (S6, S7): a customer credit notice (`credit.overdue`,
   * `credit.bot_over_limit`). Same delivery as the transfer notice: no
   * request, recipients from `read:CustomerCredit`, no email.
   */
  private async applyCreditNotice(
    tx: Prisma.TransactionClient,
    row: NotifyRow,
    notice: CreditNotice,
  ): Promise<void> {
    await this.deliverStaffNotice(tx, row, {
      type: notice.type,
      grants: CREDIT_NOTICE_GRANTS,
      // SAFETY: the payload holds only strings, numbers, null and a string list.
      payload: creditNoticePayload(notice) as unknown as Prisma.InputJsonObject,
      dedupKey: notice.dedupKey,
    });
  }

  /**
   * bot-sale-cancel / T1 (S6): `refund.bot_cancel_pending`. Same delivery as
   * the credit notice: no request, recipients from `read:SaleRefund`, no
   * email.
   */
  private async applyRefundNotice(
    tx: Prisma.TransactionClient,
    row: NotifyRow,
    notice: RefundNotice,
  ): Promise<void> {
    await this.deliverStaffNotice(tx, row, {
      type: notice.type,
      grants: REFUND_NOTICE_GRANTS,
      // SAFETY: the payload holds only strings, numbers and null.
      payload: refundNoticePayload(notice) as unknown as Prisma.InputJsonObject,
      dedupKey: notice.dedupKey,
    });
  }

  /**
   * bot-sale-cancel / T2 (S9, L6): `sale.cancel_approval_pending` /
   * `_reminder`. Same delivery as the refund notice: recipients from
   * `approve:SaleCancellation`, no email; the request id travels in the
   * payload (the notification row keeps `requestId` null like every
   * non-request notice).
   */
  private async applySaleCancelApprovalNotice(
    tx: Prisma.TransactionClient,
    row: NotifyRow,
    notice: SaleCancelApprovalNotice,
  ): Promise<void> {
    await this.deliverStaffNotice(tx, row, {
      type: notice.type,
      grants: SALE_CANCEL_APPROVAL_GRANTS,
      // SAFETY: the payload holds only strings, numbers and null.
      payload: saleCancelApprovalPayload(
        notice,
      ) as unknown as Prisma.InputJsonObject,
      dedupKey: notice.dedupKey,
    });
  }

  /**
   * move-sale / T4 (doc 79 §7): `SALE_MOVED`, one row per branch of a move.
   * Recipients in the row's branch: `move:Sale` holders, plus (origin only)
   * the owner of each origin till the money left while still an active
   * member there, flagged with the post-close line when their till was
   * already counted / closed. Per-person payload, no email, idempotent per
   * `dedupKey` (one per move and branch), realtime hook, row PUBLISHED.
   */
  private async applySaleMovedNotice(
    tx: Prisma.TransactionClient,
    row: NotifyRow,
    notice: SaleMovedNotice,
  ): Promise<void> {
    const sideTenant =
      notice.side === 'ORIGIN' ? notice.originTenantId : notice.targetTenantId;
    // The row must belong to the branch it names (never notify another one).
    if (row.tenantId !== sideTenant)
      throw new Error('sale moved notice written for another branch');
    const holders = await usersWithGrants(tx, row.tenantId, SALE_MOVED_GRANTS);
    const owners = notice.side === 'ORIGIN' ? notice.tillOwners : [];
    const ownerIds = [...new Set(owners.map((owner) => owner.userId))];
    const members = new Set(
      ownerIds.length === 0
        ? []
        : (
            await tx.tenantMembership.findMany({
              where: {
                tenantId: row.tenantId,
                userId: { in: ownerIds },
                user: { isActive: true },
              },
              select: { userId: true },
            })
          ).map((member) => member.userId),
    );
    const recipients = saleMovedRecipients(holders, owners, members);
    if (recipients.length > 0) {
      const branches = await tx.tenant.findMany({
        where: { id: { in: [notice.originTenantId, notice.targetTenantId] } },
        select: { id: true, name: true },
      });
      const nameOf = (id: string) =>
        branches.find((branch) => branch.id === id)?.name ?? null;
      const base: SaleMovedPayload = {
        side: notice.side,
        saleId: notice.saleId,
        saleFolio:
          notice.side === 'ORIGIN' ? notice.originFolio : notice.targetFolio,
        originFolio: notice.originFolio,
        originBranchName: nameOf(notice.originTenantId),
        targetFolio: notice.targetFolio,
        targetBranchName: nameOf(notice.targetTenantId),
        movedByName: notice.movedByName,
        reason: notice.reason,
      };
      const created = await tx.notification.createManyAndReturn({
        data: recipients.map((recipient) => ({
          tenantId: row.tenantId,
          userId: recipient.userId,
          type: notice.type,
          requestId: null,
          // SAFETY: the payload holds only strings, null and `true` flags.
          payload: {
            ...base,
            ...(recipient.tillOwner ? { tillOwner: true } : {}),
            ...(recipient.postClose ? { postCloseCorrection: true } : {}),
          } as unknown as Prisma.InputJsonObject,
          dedupKey: notice.dedupKey,
        })),
        skipDuplicates: true,
        select: { id: true, userId: true, type: true },
      });
      const events = created.map((item) => ({
        tenantId: row.tenantId,
        userId: item.userId,
        notificationId: item.id,
        type: item.type,
        requestId: null,
      }));
      if (this.events.publishCreatedMany) {
        await this.events.publishCreatedMany(tx, events);
      } else {
        for (const event of events) {
          await this.events.publishCreated(tx, event);
        }
      }
    }
    await tx.outboxEvent.update({
      where: { id: row.id },
      data: {
        status: OutboxEventStatus.PUBLISHED,
        publishedAt: new Date(),
        lastError: null,
      },
    });
  }

  /** Both branch names of a move, resolved at delivery. */
  private async branchNames(
    tx: Prisma.TransactionClient,
    ids: string[],
  ): Promise<(id: string) => string | null> {
    const branches = await tx.tenant.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    return (id) => branches.find((branch) => branch.id === id)?.name ?? null;
  }

  /**
   * move-user-customer / T8 (doc 80 §3.5): `STAFF_MOVED`, one row per
   * branch of a move. Recipients in the row's branch: `move:User` holders,
   * plus (target only) the moved person while still an active member there,
   * flagged `self`. Per-person payload, no email, idempotent per `dedupKey`
   * (one per move and branch), realtime hook, row PUBLISHED.
   */
  private async applyStaffMovedNotice(
    tx: Prisma.TransactionClient,
    row: NotifyRow,
    notice: StaffMovedNotice,
  ): Promise<void> {
    const sideTenant =
      notice.side === 'ORIGIN' ? notice.fromTenantId : notice.toTenantId;
    // The row must belong to the branch it names (never notify another one).
    if (row.tenantId !== sideTenant)
      throw new Error('staff moved notice written for another branch');
    const holders = await usersWithGrants(tx, row.tenantId, STAFF_MOVED_GRANTS);
    const movedIsMember =
      notice.side === 'TARGET' &&
      (await tx.tenantMembership.count({
        where: {
          tenantId: row.tenantId,
          userId: notice.userId,
          user: { isActive: true },
        },
      })) > 0;
    const recipients = staffMovedRecipients(
      holders,
      notice.userId,
      notice.side,
      movedIsMember,
    );
    if (recipients.length > 0) {
      const nameOf = await this.branchNames(tx, [
        notice.fromTenantId,
        notice.toTenantId,
      ]);
      const base: StaffMovedPayload = {
        side: notice.side,
        moveId: notice.moveId,
        userId: notice.userId,
        userName: notice.userName,
        fromBranchName: nameOf(notice.fromTenantId),
        toBranchName: nameOf(notice.toTenantId),
        keepOrigin: notice.keepOrigin,
        movedByName: notice.movedByName,
        reason: notice.reason,
      };
      const created = await tx.notification.createManyAndReturn({
        data: recipients.map((recipient) => ({
          tenantId: row.tenantId,
          userId: recipient.userId,
          type: notice.type,
          requestId: null,
          // SAFETY: the payload holds only strings, null, a boolean and `true`.
          payload: {
            ...base,
            ...(recipient.self ? { self: true } : {}),
          } as unknown as Prisma.InputJsonObject,
          dedupKey: notice.dedupKey,
        })),
        skipDuplicates: true,
        select: { id: true, userId: true, type: true },
      });
      const events = created.map((item) => ({
        tenantId: row.tenantId,
        userId: item.userId,
        notificationId: item.id,
        type: item.type,
        requestId: null,
      }));
      if (this.events.publishCreatedMany) {
        await this.events.publishCreatedMany(tx, events);
      } else {
        for (const event of events) {
          await this.events.publishCreated(tx, event);
        }
      }
    }
    await tx.outboxEvent.update({
      where: { id: row.id },
      data: {
        status: OutboxEventStatus.PUBLISHED,
        publishedAt: new Date(),
        lastError: null,
      },
    });
  }

  /**
   * move-user-customer / T8 (doc 80 §4.3): `CUSTOMER_MOVED`, one row per
   * branch of a move. Recipients: `move:Customer` holders of the row's
   * branch; the payload points at that branch's customer. Same delivery as
   * the other staff notices (no email, idempotent per `dedupKey`).
   */
  private async applyCustomerMovedNotice(
    tx: Prisma.TransactionClient,
    row: NotifyRow,
    notice: CustomerMovedNotice,
  ): Promise<void> {
    const sideTenant =
      notice.side === 'ORIGIN' ? notice.fromTenantId : notice.toTenantId;
    if (row.tenantId !== sideTenant)
      throw new Error('customer moved notice written for another branch');
    const nameOf = await this.branchNames(tx, [
      notice.fromTenantId,
      notice.toTenantId,
    ]);
    const payload: CustomerMovedPayload = {
      side: notice.side,
      moveId: notice.moveId,
      customerId: notice.customerId,
      customerName: notice.customerName,
      fromBranchName: nameOf(notice.fromTenantId),
      toBranchName: nameOf(notice.toTenantId),
      quotationsMoved: notice.quotationsMoved,
      movedByName: notice.movedByName,
      reason: notice.reason,
    };
    await this.deliverStaffNotice(tx, row, {
      type: notice.type,
      grants: CUSTOMER_MOVED_GRANTS,
      // SAFETY: the payload holds only strings, null and a number.
      payload: payload as unknown as Prisma.InputJsonObject,
      dedupKey: notice.dedupKey,
    });
  }

  /**
   * The shared tail of a non-request notice: in-app rows for everyone holding
   * the grants (idempotent per `dedupKey`), the realtime hook, and the outbox
   * row PUBLISHED, all in the caller's transaction. No email.
   */
  private async deliverStaffNotice(
    tx: Prisma.TransactionClient,
    row: NotifyRow,
    notice: {
      type: string;
      grants: ReadonlyArray<readonly [string, string]>;
      payload: Prisma.InputJsonObject;
      dedupKey: string;
    },
  ): Promise<void> {
    const recipients = await usersWithGrants(tx, row.tenantId, notice.grants);
    if (recipients.length > 0) {
      const created = await tx.notification.createManyAndReturn({
        data: recipients.map((userId) => ({
          tenantId: row.tenantId,
          userId,
          type: notice.type,
          requestId: null,
          payload: notice.payload,
          dedupKey: notice.dedupKey,
        })),
        skipDuplicates: true,
        select: { id: true, userId: true, type: true },
      });
      const events = created.map((item) => ({
        tenantId: row.tenantId,
        userId: item.userId,
        notificationId: item.id,
        type: item.type,
        requestId: null,
      }));
      if (this.events.publishCreatedMany) {
        await this.events.publishCreatedMany(tx, events);
      } else {
        for (const event of events) {
          await this.events.publishCreated(tx, event);
        }
      }
    }
    await tx.outboxEvent.update({
      where: { id: row.id },
      data: {
        status: OutboxEventStatus.PUBLISHED,
        publishedAt: new Date(),
        lastError: null,
      },
    });
  }

  /** Why a held SLA notice no longer applies; `null` for the rest and live ones. */
  private async dropReason(
    tx: Prisma.TransactionClient,
    tenantId: string,
    notice: ChatbotRequestNotice,
  ): Promise<SlaDropReason | null> {
    if (!SLA_NOTICE_TYPES.has(notice.type)) return null;
    const [facts] = await tx.$queryRaw<
      { status: SlaNoticeRequestFacts['status']; claimStart: Date }[]
    >`
      SELECT r."status"::text AS "status",
             GREATEST(
               r."createdAt", coalesce(r."scheduledFor", r."createdAt"),
               coalesce((
                 SELECT max(e."createdAt") FROM "chatbot_request_events" e
                 WHERE e."tenantId" = r."tenantId" AND e."requestId" = r."id"
                   AND e."type" IN ('RELEASED', 'AUTO_RELEASED')), r."createdAt")
             ) AS "claimStart"
      FROM "chatbot_requests" r
      WHERE r."tenantId" = ${tenantId} AND r."id" = ${notice.requestId}`;
    return slaNoticeDropReason(notice, facts ?? null);
  }

  /** One job per notification of a person who did not turn email off. */
  private async enqueueEmails(
    tx: Prisma.TransactionClient,
    tenantId: string,
    notice: ChatbotRequestNotice,
    created: { id: string; userId: string }[],
  ): Promise<void> {
    const mode = emailModeOf(notice.type, notice.subtype);
    if (mode === 'NONE' || created.length === 0) return;
    const off = await emailDisabledAmong(
      tx,
      created.map((item) => item.userId),
    );
    const dueAt = mode === 'BATCH' ? batchWindowEnd(this.now()) : this.now();
    const jobs = created.filter((item) => !off.has(item.userId));
    if (jobs.length === 0) return;
    await tx.outboxEvent.createMany({
      data: jobs.map((item) => ({
        tenantId,
        aggregateType: 'Notification',
        aggregateId: item.id,
        eventType: NOTICE_EMAIL_EVENT_TYPE,
        payload: { notificationId: item.id, userId: item.userId, mode },
        nextAttemptAt: dueAt,
      })),
    });
  }

  /** Backoff or FAILED, outside the rolled-back transaction. */
  private async markFailed(row: NotifyRow, reason: unknown): Promise<void> {
    const message = reason instanceof Error ? reason.message : String(reason);
    const retryCount = row.retryCount + 1;
    const exhausted = retryCount >= this.maxRetries;
    const delay = BACKOFF_MS[Math.min(retryCount, BACKOFF_MS.length) - 1];
    // Guarded on PENDING: another replica may have finished the row meanwhile.
    await this.prisma.outboxEvent.updateMany({
      where: { id: row.id, status: OutboxEventStatus.PENDING },
      data: {
        status: exhausted
          ? OutboxEventStatus.FAILED
          : OutboxEventStatus.PENDING,
        retryCount,
        lastError: message.slice(0, 500),
        nextAttemptAt: new Date(this.now().getTime() + delay),
      },
    });
    // Ids only: a notice never carries customer data, and neither does a log.
    this.logger.error(
      `notify row ${exhausted ? 'FAILED' : 'will retry'} (${row.id}, tenant ${row.tenantId}, attempt ${retryCount})`,
    );
  }
}

/** The row is written by our producer; anything else is a poison row. */
function parseNotice(payload: unknown): ChatbotRequestNotice {
  const notice = payload as Partial<ChatbotRequestNotice> | null;
  if (
    !notice ||
    !NOTICE_TYPES.includes(notice.type as never) ||
    typeof notice.requestId !== 'string' ||
    typeof notice.folio !== 'number' ||
    typeof notice.subtype !== 'string' ||
    typeof notice.dedupKey !== 'string'
  ) {
    throw new Error('malformed chatbot_request.notify payload');
  }
  return notice as ChatbotRequestNotice;
}
