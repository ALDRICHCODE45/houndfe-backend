-- payment-reminders / T1 (chatbot S25; owner D1-D3, 2026-12-08) — payment
-- reminders for unpaid bot orders. Additive only: no existing row, column or
-- index changes meaning.
--
--   1. "sales"."paymentDueAt" TIMESTAMP(3) NULL: the business payment deadline
--      of a bot sale, `confirmedAt + paymentDeadlineHours`, stored at confirm
--      (D1). Separate from the 15-day credit "dueDate", which is unchanged.
--      NOT backfilled (D3): sales confirmed before this deploy keep NULL and
--      never get a reminder. A pay-in-store sale has it cleared (NULL).
--   2. "sales"."paymentReminderStage" INTEGER NOT NULL DEFAULT 0: 0 none,
--      1 AFTER_ORDER sent, 2 done (BEFORE_DUE sent, or closed at the
--      deadline). Written only by the payment reminder sweep.
--   3. "chatbot_attention_settings"."paymentDeadlineHours" INTEGER NOT NULL
--      DEFAULT 48, CHECK 1..720 (D1: per branch), and
--      "paymentRemindersEnabled" BOOLEAN NOT NULL DEFAULT false (D2: off
--      until the owner turns it on per branch).
--   4. Partial UNIQUE index "chatbot_feed_items_sale_payment_reminder_uq" on
--      ("tenantId", "saleId", "type", payload->>'kind') WHERE "type" =
--      'sale.payment_reminder': at most one item per sale and kind
--      (AFTER_ORDER, BEFORE_DUE). The writer inserts with ON CONFLICT DO
--      NOTHING. The existing "chatbot_feed_items_sale_hold_uq" keys on
--      payload->>'holdVersion', NULL for this type, so it never collides.
--   5. Partial index "sales_payment_reminder_due_idx" on "paymentDueAt" over
--      the OPEN rows only (stage < 2, deadline set, CONFIRMED, ONLINE, CREDIT,
--      nothing paid, no payment intent, no pay-in-store hold). Its WHERE is
--      exactly the sweep's `PAYMENT_REMINDER_OPEN_PREDICATE`
--      (src/sales/payment-reminder-sweep.store.ts), so the candidate read and
--      the deadline close both use it. A row leaves the index when it is
--      paid, cancelled or marked pay-in-store (no stage write), when its
--      reminders are done (stage 2), or when its deadline passes: such rows
--      are closed at stage 2 by the sweep
--      whatever the switch, in bounded batches every tick. So the index holds
--      only unpaid bot orders whose deadline has not passed yet, also for
--      branches whose switch stays off.
--
-- Locks: ADD COLUMN with no default or a constant default is metadata-only
-- (PostgreSQL 11+), but still takes ACCESS EXCLUSIVE on "sales" and
-- "chatbot_attention_settings" until COMMIT. The CHECK is a plain ADD
-- CONSTRAINT: Prisma runs this file in ONE transaction, so a NOT VALID +
-- VALIDATE split would keep the ACCESS EXCLUSIVE lock until COMMIT anyway;
-- it scans "chatbot_attention_settings" (one row per branch).
--
-- R4-002: CREATE INDEX "sales_payment_reminder_due_idx" holds a
-- SHARE lock on "sales" for the whole build: it scans the full table (it
-- matches zero rows, no sale has "paymentDueAt" yet, but the scan is the
-- cost) and, while it runs, every sale write (charge, payment, cancel, bot
-- checkout) waits; reads go on. CREATE INDEX CONCURRENTLY would avoid that, but it cannot run inside
-- a transaction block and Prisma runs each migration file in one transaction,
-- so it is not possible here. Deploy this migration at low traffic. The feed
-- index scans "chatbot_feed_items" (purged after 30 days) the same way.
-- `SET LOCAL lock_timeout` bounds every lock WAIT to 5 s (it does not bound
-- the build itself).
--
-- Failed deploy (e.g. lock timeout): nothing was applied (one transaction).
-- Run
--   npx prisma migrate resolve --rolled-back 20261220000000_payment_reminders
-- and redeploy at low traffic.
--
-- Rollback (manual, after turning every switch off and stopping the sweep):
--   DELETE FROM "chatbot_feed_items" WHERE "type" = 'sale.payment_reminder';
--   DROP INDEX "chatbot_feed_items_sale_payment_reminder_uq";
--   DROP INDEX "sales_payment_reminder_due_idx";
--   ALTER TABLE "chatbot_attention_settings"
--     DROP CONSTRAINT "chatbot_attention_settings_payment_deadline_check",
--     DROP COLUMN "paymentDeadlineHours",
--     DROP COLUMN "paymentRemindersEnabled";
--   ALTER TABLE "sales" DROP COLUMN "paymentDueAt",
--     DROP COLUMN "paymentReminderStage";
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "sales" ADD COLUMN "paymentDueAt" TIMESTAMP(3),
ADD COLUMN "paymentReminderStage" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "chatbot_attention_settings"
  ADD COLUMN "paymentDeadlineHours" INTEGER NOT NULL DEFAULT 48,
  ADD COLUMN "paymentRemindersEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT "chatbot_attention_settings_payment_deadline_check"
    CHECK ("paymentDeadlineHours" BETWEEN 1 AND 720);

-- CreateIndex (partial, expression; not expressible in schema.prisma, the
-- migration is authoritative)
CREATE UNIQUE INDEX "chatbot_feed_items_sale_payment_reminder_uq"
  ON "chatbot_feed_items" ("tenantId", "saleId", "type", (("payload" ->> 'kind')))
  WHERE "type" = 'sale.payment_reminder';

-- CreateIndex (partial; not expressible in schema.prisma, the migration is
-- authoritative)
CREATE INDEX "sales_payment_reminder_due_idx" ON "sales" ("paymentDueAt")
  WHERE "paymentReminderStage" < 2 AND "paymentDueAt" IS NOT NULL
    AND "status" = 'CONFIRMED' AND "channel" = 'ONLINE'
    AND "paymentStatus" = 'CREDIT' AND "paidCents" = 0
    AND "paymentIntent" IS NULL AND "holdExpiresAt" IS NULL;
