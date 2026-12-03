-- shipping-support-policy / T5b (S6, inbox) — registers the SHIPPING_CHARGE
-- chatbot request subtype. Enum-only and in its own file so no later statement
-- in the same transaction uses the new member (mirrors
-- 20261106010000_delivery_zone_notification_action). The link column, its FK
-- and the CHECKs that name the member are in
-- 20261203400100_chatbot_request_shipping_charge_link.
--
-- Rollback (manual): PostgreSQL has no DROP VALUE; recreate the type without
-- the member after deleting any chatbot_requests row that uses it.
ALTER TYPE "ChatbotRequestSubtype" ADD VALUE IF NOT EXISTS 'SHIPPING_CHARGE';
