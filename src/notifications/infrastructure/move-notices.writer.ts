/**
 * move-user-customer / T8 (doc 80 §3.3 step 6, §4.3 step 6) — producers of
 * the STAFF_MOVED and CUSTOMER_MOVED staff notices. Same contract as
 * `sale-moved-notice.writer.ts`: one `chatbot_request.notify` outbox insert
 * on the caller's (the move's) transaction with an EXPLICIT tenantId — the
 * branch to tell — so a rollback leaves no notice and an idempotent replay
 * (which returns before any write) writes none; recipients are resolved
 * later by `ChatbotRequestNotifyConsumer` from the permissions held then.
 * `outbox_events` is not tenant-scoped: the tenantId written is the one
 * given. No lock is taken here.
 */
import type { Prisma } from '@prisma/client';
import { NOTICE_NOTIFY_EVENT_TYPE } from '../domain/chatbot-request-notice';
import {
  CUSTOMER_MOVED_NOTICE,
  customerMovedDedupKey,
  type CustomerMovedNotice,
} from '../domain/customer-moved-notice';
import {
  STAFF_MOVED_NOTICE,
  staffMovedDedupKey,
  type StaffMovedNotice,
} from '../domain/staff-moved-notice';

/** The caller's transaction (only the outbox delegate is used). */
type NoticeOutbox = Pick<Prisma.TransactionClient, 'outboxEvent'>;

export type StaffMovedNoticeInput = Omit<
  StaffMovedNotice,
  'type' | 'side' | 'dedupKey'
>;

/** Both STAFF_MOVED rows of a move: origin and target. */
export async function enqueueStaffMovedNotices(
  tx: NoticeOutbox,
  input: StaffMovedNoticeInput,
): Promise<void> {
  const base = {
    type: STAFF_MOVED_NOTICE,
    ...input,
    dedupKey: staffMovedDedupKey(input.moveId),
  } as const;
  const rows: Array<[string, StaffMovedNotice]> = [
    [input.fromTenantId, { ...base, side: 'ORIGIN' }],
    [input.toTenantId, { ...base, side: 'TARGET' }],
  ];
  for (const [tenantId, notice] of rows)
    await tx.outboxEvent.create({
      data: {
        tenantId,
        aggregateType: 'StaffMove',
        aggregateId: input.moveId,
        eventType: NOTICE_NOTIFY_EVENT_TYPE,
        payload: { ...notice } as unknown as Prisma.InputJsonObject,
      },
    });
}

export type CustomerMovedNoticeInput = Omit<
  CustomerMovedNotice,
  'type' | 'side' | 'customerId' | 'dedupKey'
>;

/** Both CUSTOMER_MOVED rows of a move: origin and target. */
export async function enqueueCustomerMovedNotices(
  tx: NoticeOutbox,
  input: CustomerMovedNoticeInput,
): Promise<void> {
  const base = {
    type: CUSTOMER_MOVED_NOTICE,
    ...input,
    dedupKey: customerMovedDedupKey(input.moveId),
  } as const;
  const rows: Array<[string, CustomerMovedNotice]> = [
    [
      input.fromTenantId,
      { ...base, side: 'ORIGIN', customerId: input.fromCustomerId },
    ],
    [
      input.toTenantId,
      { ...base, side: 'TARGET', customerId: input.toCustomerId },
    ],
  ];
  for (const [tenantId, notice] of rows)
    await tx.outboxEvent.create({
      data: {
        tenantId,
        aggregateType: 'CustomerMove',
        aggregateId: input.moveId,
        eventType: NOTICE_NOTIFY_EVENT_TYPE,
        payload: { ...notice } as unknown as Prisma.InputJsonObject,
      },
    });
}
