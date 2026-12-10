/**
 * bot-sale-cancel / T1 (S6) — producer of `refund.bot_cancel_pending`. Same
 * contract as `credit-notice.writer.ts`: one outbox insert on the caller's
 * transaction (the bot cancel), so a rollback leaves no notice behind;
 * recipients (`read:SaleRefund`) are resolved later by
 * `ChatbotRequestNotifyConsumer`. No lock is taken here.
 */
import type { Prisma } from '@prisma/client';
import type { OutboxClient } from './chatbot-request-notice.writer';
import { NOTICE_NOTIFY_EVENT_TYPE } from '../domain/chatbot-request-notice';
import {
  REFUND_BOT_CANCEL_PENDING_NOTICE,
  refundBotCancelPendingDedupKey,
  type RefundBotCancelPendingPayload,
  type RefundNotice,
} from '../domain/refund-notice';

export async function enqueueRefundBotCancelPendingNotice(
  tx: Pick<OutboxClient, 'outboxEvent'>,
  tenantId: string,
  payload: RefundBotCancelPendingPayload,
): Promise<void> {
  const notice: RefundNotice = {
    type: REFUND_BOT_CANCEL_PENDING_NOTICE,
    ...payload,
    dedupKey: refundBotCancelPendingDedupKey(payload.refundId),
  };
  await tx.outboxEvent.create({
    data: {
      tenantId,
      aggregateType: 'Sale',
      aggregateId: payload.saleId,
      eventType: NOTICE_NOTIFY_EVENT_TYPE,
      payload: { ...notice } as unknown as Prisma.InputJsonObject,
    },
  });
}
