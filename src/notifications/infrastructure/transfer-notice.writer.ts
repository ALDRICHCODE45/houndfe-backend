/**
 * branch-transfers / T2 (S10) — producer of the transfer staff notices. Same
 * contract as `backorder-notice.writer.ts`: one outbox insert on the caller's
 * transaction with an EXPLICIT tenantId (the sucursal that must be told, which
 * is not the acting one), so a rollback leaves no notice behind; recipients
 * are resolved later by `ChatbotRequestNotifyConsumer` from the permissions
 * held at that moment. `outbox_events` is not tenant-scoped, so the tenantId
 * written is the one given. No lock is taken here.
 */
import type { Prisma } from '@prisma/client';
import { NOTICE_NOTIFY_EVENT_TYPE } from '../domain/chatbot-request-notice';
import {
  TRANSFER_DIFFERENCES_NOTICE,
  TRANSFER_SENT_NOTICE,
  transferNoticeDedupKey,
  type TransferNotice,
  type TransferNoticeType,
} from '../domain/transfer-notice';

/** The caller's transaction (only the outbox delegate is used). */
type NoticeOutbox = Pick<Prisma.TransactionClient, 'outboxEvent'>;

export interface TransferNoticeSubject {
  transferId: string;
  folio: string;
  branchName: string;
  quantity: number;
}

async function enqueue(
  tx: NoticeOutbox,
  tenantId: string,
  type: TransferNoticeType,
  subject: TransferNoticeSubject,
): Promise<void> {
  const notice: TransferNotice = {
    type,
    ...subject,
    dedupKey: transferNoticeDedupKey(type, subject.transferId),
  };
  await tx.outboxEvent.create({
    data: {
      tenantId,
      aggregateType: 'BranchTransfer',
      aggregateId: subject.transferId,
      eventType: NOTICE_NOTIFY_EVENT_TYPE,
      payload: { ...notice } as Prisma.InputJsonObject,
    },
  });
}

/** On send: tell the DESTINATION (`destTenantId`). */
export function enqueueTransferSentNotice(
  tx: NoticeOutbox,
  destTenantId: string,
  subject: TransferNoticeSubject,
): Promise<void> {
  return enqueue(tx, destTenantId, TRANSFER_SENT_NOTICE, subject);
}

/** On a receipt with shortages: tell the SOURCE (`sourceTenantId`). */
export function enqueueTransferDifferencesNotice(
  tx: NoticeOutbox,
  sourceTenantId: string,
  subject: TransferNoticeSubject,
): Promise<void> {
  return enqueue(tx, sourceTenantId, TRANSFER_DIFFERENCES_NOTICE, subject);
}
