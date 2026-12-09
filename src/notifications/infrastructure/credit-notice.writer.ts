/**
 * customer-credit / T2 (S6, S7) — producer of the customer credit staff
 * notices. Same contract as `sale-hold-notice.writer.ts`: one outbox insert on
 * the caller's transaction (the sweep's, or the bot sale confirmation's), so a
 * rollback leaves no notice behind; recipients (`read:CustomerCredit`) are
 * resolved later by `ChatbotRequestNotifyConsumer`. No lock is taken here.
 */
import type { Prisma } from '@prisma/client';
import type { OutboxClient } from './chatbot-request-notice.writer';
import { NOTICE_NOTIFY_EVENT_TYPE } from '../domain/chatbot-request-notice';
import {
  CREDIT_BOT_OVER_LIMIT_NOTICE,
  CREDIT_OVERDUE_NOTICE,
  creditBotOverLimitDedupKey,
  creditOverdueDedupKey,
  type CreditBotOverLimitPayload,
  type CreditNotice,
  type CreditOverduePayload,
} from '../domain/credit-notice';

/** The caller's (tenant or transaction) client; only `outboxEvent` is used. */
type NoticeOutbox = Pick<OutboxClient, 'outboxEvent'>;

async function enqueue(
  tx: NoticeOutbox,
  tenantId: string,
  aggregate: { type: string; id: string },
  notice: CreditNotice,
): Promise<void> {
  await tx.outboxEvent.create({
    data: {
      tenantId,
      aggregateType: aggregate.type,
      aggregateId: aggregate.id,
      eventType: NOTICE_NOTIFY_EVENT_TYPE,
      payload: { ...notice } as unknown as Prisma.InputJsonObject,
    },
  });
}

/** S7 — the daily overdue notice of one customer. */
export function enqueueCreditOverdueNotice(
  tx: NoticeOutbox,
  tenantId: string,
  payload: CreditOverduePayload,
): Promise<void> {
  return enqueue(
    tx,
    tenantId,
    { type: 'Customer', id: payload.customerId },
    {
      type: CREDIT_OVERDUE_NOTICE,
      ...payload,
      dedupKey: creditOverdueDedupKey(payload.customerId, payload.day),
    },
  );
}

/** S6 — a bot sale left the customer outside its credit. */
export function enqueueCreditBotOverLimitNotice(
  tx: NoticeOutbox,
  tenantId: string,
  payload: CreditBotOverLimitPayload,
): Promise<void> {
  return enqueue(
    tx,
    tenantId,
    { type: 'Sale', id: payload.saleId },
    {
      type: CREDIT_BOT_OVER_LIMIT_NOTICE,
      ...payload,
      dedupKey: creditBotOverLimitDedupKey(payload.saleId),
    },
  );
}
