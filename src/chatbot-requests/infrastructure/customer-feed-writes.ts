/**
 * customer-credit / T2 (S8) — the customer-level item of the bot feed:
 * `customer.credit_reminder`, one reminder per customer and stage listing
 * every open debt.
 *
 * Always on the caller's transaction (the sweep's: the stage rows and the item
 * commit or roll back together) through `insertFeedItems`, so it shares the
 * feed's per-tenant advisory lock and its `NOTIFY`. Lock order: the caller
 * holds the per-customer reminder lock (an advisory lock, no row) and takes
 * the feed lock after it; nothing takes the customer lock while holding the
 * feed lock.
 *
 * Exactly once per (customer, reminderKey): the partial unique index
 * `chatbot_feed_items_customer_reminder_uq` (migration 20261226000000) with
 * `ON CONFLICT DO NOTHING`, so a retry is a no-op (`false`).
 */
import {
  buildCreditReminderPayload,
  FEED_TYPE,
  type CreditReminderPayloadSale,
} from '../domain/chatbot-feed';
import { insertFeedItems } from './chatbot-feed-writes';
import type { TenantClient } from './chatbot-request-writes';
import { saleConversationRef } from './sale-feed-writes';

export interface CreditReminderFeedInput {
  customerId: string;
  customerFirstName: string;
  customerName: string;
  phoneCountryCode: string;
  phone: string;
  reminderKey: string;
  asOf: string;
  stages: ReadonlyArray<{ dueDate: string; offsetDays: number }>;
  sales: readonly CreditReminderPayloadSale[];
  totalOpenDebtCents: number;
  overdueDebtCents: number;
}

export async function enqueueCreditReminder(
  tx: TenantClient,
  tenantId: string,
  input: CreditReminderFeedInput,
): Promise<boolean> {
  const conversationRef = await saleConversationRef(
    tx,
    tenantId,
    input.customerId,
  );
  const tenant = await tx.tenant.findUnique({
    where: { id: tenantId },
    select: { name: true },
  });
  const inserted = await insertFeedItems(
    tx,
    tenantId,
    [
      {
        customerId: input.customerId,
        type: FEED_TYPE.creditReminder,
        conversationRef,
        payload: buildCreditReminderPayload({
          ...input,
          conversationRef,
          branchName: tenant?.name ?? null,
        }),
      },
    ],
    { skipDuplicates: true },
  );
  return inserted > 0;
}
