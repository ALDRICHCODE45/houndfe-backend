/**
 * bot-sale-cancel / T2 (S9, L6) — producer of `sale.cancel_approval_pending`
 * and `sale.cancel_approval_reminder`. Same contract as
 * `refund-notice.writer.ts`: one outbox insert on the caller's transaction (the
 * bot cancel, or the reminder sweep), so a rollback leaves no notice behind;
 * recipients (`approve:SaleCancellation`) are resolved later by
 * `ChatbotRequestNotifyConsumer`. No lock is taken here.
 */
import type { Prisma } from '@prisma/client';
import type { OutboxClient } from './chatbot-request-notice.writer';
import { NOTICE_NOTIFY_EVENT_TYPE } from '../domain/chatbot-request-notice';
import {
  SALE_CANCEL_APPROVAL_PENDING_NOTICE,
  SALE_CANCEL_APPROVAL_REMINDER_NOTICE,
  saleCancelApprovalPendingDedupKey,
  saleCancelApprovalReminderDedupKey,
  type SaleCancelApprovalNotice,
  type SaleCancelApprovalPayload,
} from '../domain/sale-cancel-approval-notice';

type NoticeOutbox = Pick<OutboxClient, 'outboxEvent'>;

async function enqueue(
  tx: NoticeOutbox,
  tenantId: string,
  notice: SaleCancelApprovalNotice,
): Promise<void> {
  await tx.outboxEvent.create({
    data: {
      tenantId,
      aggregateType: 'ChatbotRequest',
      aggregateId: notice.requestId,
      eventType: NOTICE_NOTIFY_EVENT_TYPE,
      payload: { ...notice } as unknown as Prisma.InputJsonObject,
    },
  });
}

/** The CANCELLATION request was created (once per request). */
export function enqueueSaleCancelApprovalPendingNotice(
  tx: NoticeOutbox,
  tenantId: string,
  payload: Omit<SaleCancelApprovalPayload, 'reminderNumber'>,
): Promise<void> {
  return enqueue(tx, tenantId, {
    type: SALE_CANCEL_APPROVAL_PENDING_NOTICE,
    ...payload,
    dedupKey: saleCancelApprovalPendingDedupKey(payload.requestId),
  });
}

/** Reminder number N of an open request (once per request and number). */
export function enqueueSaleCancelApprovalReminderNotice(
  tx: NoticeOutbox,
  tenantId: string,
  payload: SaleCancelApprovalPayload & { reminderNumber: number },
): Promise<void> {
  return enqueue(tx, tenantId, {
    type: SALE_CANCEL_APPROVAL_REMINDER_NOTICE,
    ...payload,
    dedupKey: saleCancelApprovalReminderDedupKey(
      payload.requestId,
      payload.reminderNumber,
    ),
  });
}
