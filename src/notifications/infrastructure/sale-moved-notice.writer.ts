/**
 * move-sale / T4 (doc 79 §7) — producer of the SALE_MOVED staff notice. Same
 * contract as `transfer-notice.writer.ts`: one `chatbot_request.notify`
 * outbox insert on the caller's (the move's) transaction with an EXPLICIT
 * tenantId — the branch to tell — so a rollback leaves no notice; recipients
 * are resolved later by `ChatbotRequestNotifyConsumer` from the permissions
 * held then. `outbox_events` is not tenant-scoped: the tenantId written is
 * the one given. No lock is taken here.
 */
import type { Prisma } from '@prisma/client';
import { NOTICE_NOTIFY_EVENT_TYPE } from '../domain/chatbot-request-notice';
import {
  SALE_MOVED_NOTICE,
  saleMovedDedupKey,
  type SaleMovedNotice,
} from '../domain/sale-moved-notice';

/** The caller's transaction (only the outbox delegate is used). */
type NoticeOutbox = Pick<Prisma.TransactionClient, 'outboxEvent'>;

export async function enqueueSaleMovedNotice(
  tx: NoticeOutbox,
  tenantId: string,
  input: Omit<SaleMovedNotice, 'type' | 'dedupKey'>,
): Promise<void> {
  const notice: SaleMovedNotice = {
    type: SALE_MOVED_NOTICE,
    ...input,
    dedupKey: saleMovedDedupKey(input.moveOriginSaleId),
  };
  await tx.outboxEvent.create({
    data: {
      tenantId,
      aggregateType: 'Sale',
      aggregateId: input.saleId,
      eventType: NOTICE_NOTIFY_EVENT_TYPE,
      payload: { ...notice } as unknown as Prisma.InputJsonObject,
    },
  });
}
