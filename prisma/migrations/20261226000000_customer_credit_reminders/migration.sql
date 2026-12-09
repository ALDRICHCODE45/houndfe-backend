-- customer-credit / T2 (S7, S8): the daily overdue alert of the staff and the
-- customer debt reminders of the bot feed.
--
-- Additive only, hand-written (the shared test database is never diffed):
--   1. "tenant_pos_settings": "creditRemindersEnabled" BOOLEAN NOT NULL
--      DEFAULT false and "creditReminderOffsetsDays" INTEGER[] NOT NULL
--      DEFAULT {-3,0,7} (constant defaults: metadata-only on PostgreSQL 11+).
--      Every existing branch keeps reminders OFF. CHECK: at most 5 offsets,
--      each -30..90 (uniqueness is validated by the API).
--   2. "customer_credit_overdue_alerts" (tenant, customer, local day): the
--      daily `credit.overdue` notice was produced; the PK makes it once per
--      customer and day (ON CONFLICT DO NOTHING).
--   3. "customer_credit_reminder_stages" (tenant, customer, due day, offset):
--      a reminder stage was handled, SENT or NO_PHONE; the PK makes each
--      stage once.
--   4. "chatbot_feed_items": nullable "customerId" TEXT (metadata-only), the
--      CHECK "chatbot_feed_items_subject_chk" WIDENED to exactly one of
--      request / sale / backorder / customer (every existing row has
--      "customerId" NULL and one of the other three, so it validates), the FK
--      to "customers" (ON DELETE CASCADE like the other subjects: feed items
--      are disposable) and the partial UNIQUE index
--      "chatbot_feed_items_customer_reminder_uq" (one reminder per customer
--      and stage set, the writer inserts ON CONFLICT DO NOTHING), which also
--      serves the FK's cascade lookup.
--
-- Locks: Prisma runs this file in ONE transaction. The ALTERs of
-- "chatbot_feed_items" take ACCESS EXCLUSIVE until commit; the widened CHECK
-- and the FK validate with one sequential scan of it (purged after 30 days, so
-- small) and the FK probes "customers" only for rows with "customerId" set
-- (none). "tenant_pos_settings" is one row per branch. The new tables are
-- empty. `SET LOCAL lock_timeout` bounds every lock wait to 5 s; run it at low
-- traffic.
--
-- Rollback (manual, only while no customer item exists):
--   DELETE FROM "chatbot_feed_items" WHERE "customerId" IS NOT NULL;
--   DROP INDEX "chatbot_feed_items_customer_reminder_uq";
--   ALTER TABLE "chatbot_feed_items"
--     DROP CONSTRAINT "chatbot_feed_items_customerId_fkey",
--     DROP CONSTRAINT "chatbot_feed_items_subject_chk",
--     DROP COLUMN "customerId";
--   ALTER TABLE "chatbot_feed_items"
--     ADD CONSTRAINT "chatbot_feed_items_subject_chk"
--     CHECK (num_nonnulls("requestId", "saleId", "backorderId") = 1);
--   DROP TABLE "customer_credit_reminder_stages";
--   DROP TABLE "customer_credit_overdue_alerts";
--   ALTER TABLE "tenant_pos_settings"
--     DROP CONSTRAINT "tenant_pos_settings_credit_reminder_offsets_range",
--     DROP COLUMN "creditReminderOffsetsDays",
--     DROP COLUMN "creditRemindersEnabled";
SET LOCAL lock_timeout = '5s';

-- 1. Branch settings
ALTER TABLE "tenant_pos_settings"
  ADD COLUMN "creditRemindersEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "creditReminderOffsetsDays" INTEGER[] NOT NULL DEFAULT ARRAY[-3, 0, 7]::INTEGER[],
  ADD CONSTRAINT "tenant_pos_settings_credit_reminder_offsets_range" CHECK (
    coalesce(array_length("creditReminderOffsetsDays", 1), 0) <= 5
    AND -30 <= ALL ("creditReminderOffsetsDays")
    AND 90 >= ALL ("creditReminderOffsetsDays")
  );

-- 2. Overdue alert per customer and local day
CREATE TABLE "customer_credit_overdue_alerts" (
    "tenantId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_credit_overdue_alerts_pkey" PRIMARY KEY ("tenantId", "customerId", "day")
);
CREATE INDEX "customer_credit_overdue_alerts_day_idx" ON "customer_credit_overdue_alerts"("day");
ALTER TABLE "customer_credit_overdue_alerts" ADD CONSTRAINT "customer_credit_overdue_alerts_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "customer_credit_overdue_alerts" ADD CONSTRAINT "customer_credit_overdue_alerts_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 3. Reminder stage per customer, due day and offset
CREATE TABLE "customer_credit_reminder_stages" (
    "tenantId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "dueDate" DATE NOT NULL,
    "offsetDays" INTEGER NOT NULL,
    "outcome" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_credit_reminder_stages_pkey" PRIMARY KEY ("tenantId", "customerId", "dueDate", "offsetDays"),
    CONSTRAINT "customer_credit_reminder_stages_outcome_chk" CHECK ("outcome" IN ('SENT', 'NO_PHONE'))
);
CREATE INDEX "customer_credit_reminder_stages_dueDate_idx" ON "customer_credit_reminder_stages"("dueDate");
ALTER TABLE "customer_credit_reminder_stages" ADD CONSTRAINT "customer_credit_reminder_stages_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "customer_credit_reminder_stages" ADD CONSTRAINT "customer_credit_reminder_stages_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 4. Customer-level feed items
ALTER TABLE "chatbot_feed_items" ADD COLUMN "customerId" TEXT;

ALTER TABLE "chatbot_feed_items" DROP CONSTRAINT "chatbot_feed_items_subject_chk";
ALTER TABLE "chatbot_feed_items"
  ADD CONSTRAINT "chatbot_feed_items_subject_chk"
  CHECK (num_nonnulls("requestId", "saleId", "backorderId", "customerId") = 1) NOT VALID;
ALTER TABLE "chatbot_feed_items" VALIDATE CONSTRAINT "chatbot_feed_items_subject_chk";

ALTER TABLE "chatbot_feed_items"
  ADD CONSTRAINT "chatbot_feed_items_customerId_fkey"
  FOREIGN KEY ("customerId") REFERENCES "customers"("id")
  ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
ALTER TABLE "chatbot_feed_items" VALIDATE CONSTRAINT "chatbot_feed_items_customerId_fkey";

-- CreateIndex (partial, expression; not expressible in schema.prisma, the
-- migration is authoritative)
CREATE UNIQUE INDEX "chatbot_feed_items_customer_reminder_uq"
  ON "chatbot_feed_items" ("customerId", "type", (("payload" ->> 'reminderKey')))
  WHERE "customerId" IS NOT NULL;
