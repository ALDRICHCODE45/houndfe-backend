/**
 * pay-in-store-pickup / T3 (S2, S3, S6) — the sale-level items of the bot
 * feed: `sale.pickup_reminder`, `sale.pickup_expired`, `sale.pickup_extended`
 * and (T6 / S12) `sale.pickup_expired_review`. Every pickup payload carries
 * the branch display name (`branchName`, the tenant's `name`).
 * payment-reminders / T1 adds `sale.payment_reminder` (`enqueuePaymentReminder`,
 * at the end of this file).
 *
 * Always on the caller's transaction (the hold change and its item commit or
 * roll back together) through `insertFeedItems`, so they share the feed's
 * per-tenant advisory lock (cursor order is commit order) and its `NOTIFY`.
 * Lock order: the caller already holds the sale row (`FOR UPDATE`) and takes
 * the feed lock after it, the same order as a receipt confirmation (sale
 * payment, then the request's feed item); nothing takes a sale row while
 * holding the feed lock.
 *
 * Exactly once per (sale, type, holdVersion): the partial unique index
 * `chatbot_feed_items_sale_hold_uq` (migration 20261118020000) with
 * `ON CONFLICT DO NOTHING`, so a retry, a second sweep replica or a repeated
 * call is a no-op (`false`).
 */
import { canonicalPhone } from '../domain/canonical-phone';
import {
  buildSaleCancelApprovedPayload,
  buildSaleCancelRejectedPayload,
  buildSaleCancelStillPendingPayload,
  buildSaleCanceledByStaffPayload,
  buildRefundSettledPayload,
  type MaskedFeedDestination,
  type RefundSettledSettlement,
  type SaleCancelRequestRef,
  buildPaymentReminderPayload,
  buildPickupExpiredPayload,
  buildPickupExpiredReviewPayload,
  buildPickupExtendedPayload,
  buildPickupReminderPayload,
  FEED_TYPE,
  type SaleCancelRefundBlock,
} from '../domain/chatbot-feed';
import { insertFeedItems } from './chatbot-feed-writes';
import type { TenantClient } from './chatbot-request-writes';
import { customerConversation } from './chatbot-request-wrapper';

/** What an enqueue needs of the sale (the caller has it under its row lock). */
export interface PickupFeedSale {
  id: string;
  folio: string | null;
  holdExpiresAt: Date | null;
  customerId: string | null;
}

/**
 * The customer's mirrored chat, resolved like the receipt wrapper does: the
 * one `chatbot_conversations` row of the tenant whose `customerKey` is the
 * canonical key of the sale customer's phone. No customer, no phone, no chat
 * or several chats: `null` (the bot then maps `saleId` to its own checkout
 * conversation, or ACKs `STALE`).
 */
export async function saleConversationRef(
  tx: TenantClient,
  tenantId: string,
  customerId: string | null,
): Promise<string | null> {
  if (!customerId) return null;
  const customer = await tx.customer.findFirst({
    where: { tenantId, id: customerId },
    select: { phoneCountryCode: true, phone: true },
  });
  if (!customer?.phoneCountryCode || !customer.phone) return null;
  const key = canonicalPhone(customer.phoneCountryCode, customer.phone);
  if (!key) return null;
  const chat = await customerConversation(tx, tenantId, key);
  return chat?.conversationRef ?? null;
}

const missingDeadline = (): never => {
  throw new Error('feed pickup: the sale has no hold deadline');
};

/** Display name of the sale's branch (the tenant), or null if unreadable. */
async function branchNameOf(
  tx: TenantClient,
  tenantId: string,
): Promise<string | null> {
  const tenant = await tx.tenant.findUnique({
    where: { id: tenantId },
    select: { name: true },
  });
  return tenant?.name ?? null;
}

interface SaleItemContext {
  conversationRef: string | null;
  branchName: string | null;
}

async function enqueueSaleItem(
  tx: TenantClient,
  tenantId: string,
  sale: PickupFeedSale,
  type: string,
  build: (context: SaleItemContext) => Record<string, unknown>,
): Promise<boolean> {
  const conversationRef = await saleConversationRef(
    tx,
    tenantId,
    sale.customerId,
  );
  const branchName = await branchNameOf(tx, tenantId);
  const inserted = await insertFeedItems(
    tx,
    tenantId,
    [
      {
        saleId: sale.id,
        type,
        conversationRef,
        payload: build({ conversationRef, branchName }),
      },
    ],
    { skipDuplicates: true },
  );
  return inserted > 0;
}

/** `sale.pickup_reminder` (S3): the T2 sweep's reminder stage. */
export function enqueuePickupReminder(
  tx: TenantClient,
  tenantId: string,
  sale: PickupFeedSale,
  holdVersion: number,
): Promise<boolean> {
  const holdUntil = sale.holdExpiresAt ?? missingDeadline();
  return enqueueSaleItem(
    tx,
    tenantId,
    sale,
    FEED_TYPE.pickupReminder,
    (context) =>
      buildPickupReminderPayload({
        saleId: sale.id,
        folio: sale.folio,
        holdUntil,
        holdVersion,
        ...context,
      }),
  );
}

/**
 * `sale.pickup_expired` (S2): the unpaid sale was cancelled HOLD_EXPIRED, by
 * the T2 sweep or by a staff manual expiry (T6). Same payload either way.
 */
export function enqueuePickupExpired(
  tx: TenantClient,
  tenantId: string,
  sale: PickupFeedSale,
  holdVersion: number,
): Promise<boolean> {
  return enqueueSaleItem(
    tx,
    tenantId,
    sale,
    FEED_TYPE.pickupExpired,
    (context) =>
      buildPickupExpiredPayload({
        saleId: sale.id,
        folio: sale.folio,
        holdVersion,
        ...context,
      }),
  );
}

/**
 * `sale.pickup_expired_review` (T6 / S12): the expiry decision was REVIEW (a
 * payment or a pending receipt; no cancel), from the sweep or a manual
 * expiry. Once per (sale, holdVersion) like the other sale items.
 */
export function enqueuePickupExpiredReview(
  tx: TenantClient,
  tenantId: string,
  sale: PickupFeedSale,
  holdVersion: number,
): Promise<boolean> {
  return enqueueSaleItem(
    tx,
    tenantId,
    sale,
    FEED_TYPE.pickupExpiredReview,
    (context) =>
      buildPickupExpiredReviewPayload({
        saleId: sale.id,
        folio: sale.folio,
        holdVersion,
        ...context,
      }),
  );
}

/**
 * `sale.pickup_extended` (S5, informational): staff moved the deadline. T6 /
 * S12: `previousHoldExpiresAt` is the deadline before the edit (payload
 * `previousHoldUntil` + `direction`).
 */
export function enqueuePickupExtended(
  tx: TenantClient,
  tenantId: string,
  sale: PickupFeedSale & { previousHoldExpiresAt: Date | null },
  holdVersion: number,
): Promise<boolean> {
  const holdUntil = sale.holdExpiresAt ?? missingDeadline();
  return enqueueSaleItem(
    tx,
    tenantId,
    sale,
    FEED_TYPE.pickupExtended,
    (context) =>
      buildPickupExtendedPayload({
        saleId: sale.id,
        folio: sale.folio,
        holdUntil,
        previousHoldUntil: sale.previousHoldExpiresAt,
        holdVersion,
        ...context,
      }),
  );
}

/** What a payment reminder needs of the sale (under the sweep's row lock). */
export interface PaymentReminderFeedSale {
  id: string;
  folio: string | null;
  totalCents: number;
  paymentDueAt: Date;
  customerId: string | null;
}

/**
 * `sale.payment_reminder` (payment-reminders / T1, S4): the payment reminder
 * sweep's AFTER_ORDER or BEFORE_DUE item, on the caller's transaction (the
 * stage write commits with it). Exactly once per (sale, kind): the partial
 * unique index `chatbot_feed_items_sale_payment_reminder_uq` (migration
 * 20261220000000) with `ON CONFLICT DO NOTHING`, so a replica or a retry is a
 * no-op (`false`). Payload per the v0.3 wire contract (no branch name).
 */
export async function enqueuePaymentReminder(
  tx: TenantClient,
  tenantId: string,
  sale: PaymentReminderFeedSale,
  kind: 'AFTER_ORDER' | 'BEFORE_DUE',
): Promise<boolean> {
  const conversationRef = await saleConversationRef(
    tx,
    tenantId,
    sale.customerId,
  );
  const inserted = await insertFeedItems(
    tx,
    tenantId,
    [
      {
        saleId: sale.id,
        type: FEED_TYPE.paymentReminder,
        conversationRef,
        payload: buildPaymentReminderPayload({
          saleId: sale.id,
          folio: sale.folio,
          totalCents: sale.totalCents,
          dueAt: sale.paymentDueAt,
          conversationRef,
          kind,
        }),
      },
    ],
    { skipDuplicates: true },
  );
  return inserted > 0;
}

/** What `sale.canceled_by_staff` needs of the sale (under the cancel lock). */
export interface CanceledByStaffFeedSale {
  id: string;
  folio: string | null;
  customerId: string | null;
  canceledAt: Date;
  cancelReason: string;
}

/**
 * `sale.canceled_by_staff` (bot-sale-cancel / T1, S7; bot contract §7.4):
 * staff cancelled from the POS a sale the bot created. On the cancel's
 * transaction (the sale row is already locked; the feed lock comes after it,
 * like every sale item). Exactly once per sale: the partial unique index
 * `chatbot_feed_items_sale_canceled_by_staff_uq` (migration 20270104000000)
 * with `ON CONFLICT DO NOTHING`, so a replay is a no-op (`false`).
 */
export async function enqueueSaleCanceledByStaff(
  tx: TenantClient,
  tenantId: string,
  sale: CanceledByStaffFeedSale,
  refund: SaleCancelRefundBlock | null,
): Promise<boolean> {
  const customer = sale.customerId
    ? await tx.customer.findFirst({
        where: { tenantId, id: sale.customerId },
        select: { firstName: true, phoneCountryCode: true, phone: true },
      })
    : null;
  return enqueueSaleItem(
    tx,
    tenantId,
    {
      id: sale.id,
      folio: sale.folio,
      holdExpiresAt: null,
      customerId: sale.customerId,
    },
    FEED_TYPE.saleCanceledByStaff,
    (context) =>
      buildSaleCanceledByStaffPayload({
        saleId: sale.id,
        folio: sale.folio,
        branchName: context.branchName,
        customerFirstName: customer?.firstName ?? null,
        phoneCountryCode: customer?.phoneCountryCode ?? null,
        phone: customer?.phone ?? null,
        conversationRef: context.conversationRef,
        canceledAt: sale.canceledAt,
        cancelReason: sale.cancelReason,
        refund,
      }),
  );
}

/** What a CANCELLATION outcome item needs of the sale. */
export interface CancelRequestFeedSale {
  id: string;
  folio: string | null;
  customerId: string | null;
}

type CancelRequestItem =
  | {
      type: 'approved';
      canceledAt: Date;
      cancelReason: string;
      refund: SaleCancelRefundBlock | null;
    }
  | { type: 'rejected'; rejectedAt: Date; customerReason: string }
  | { type: 'still_pending'; requestedAt: Date };

/**
 * bot-sale-cancel / T2 (S9; bot contract §7.1–§7.3) — `sale.cancel_approved`,
 * `sale.cancel_rejected` and `sale.cancel_still_pending`: sale items (no
 * request on the envelope; `requestId` / `requestFolio` in the payload). On
 * the caller's transaction (the resolve, or the reminder sweep). Exactly once
 * per (request, type): the partial unique index
 * `chatbot_feed_items_sale_cancel_request_uq` (migration 20270105000100) with
 * `ON CONFLICT DO NOTHING` (`false` when it already existed).
 */
export async function enqueueSaleCancelRequestItem(
  tx: TenantClient,
  tenantId: string,
  sale: CancelRequestFeedSale,
  request: SaleCancelRequestRef,
  item: CancelRequestItem,
): Promise<boolean> {
  const customer = sale.customerId
    ? await tx.customer.findFirst({
        where: { tenantId, id: sale.customerId },
        select: { firstName: true, phoneCountryCode: true, phone: true },
      })
    : null;
  const type =
    item.type === 'approved'
      ? FEED_TYPE.saleCancelApproved
      : item.type === 'rejected'
        ? FEED_TYPE.saleCancelRejected
        : FEED_TYPE.saleCancelStillPending;
  return enqueueSaleItem(
    tx,
    tenantId,
    { ...sale, holdExpiresAt: null },
    type,
    (context) => {
      const base = {
        saleId: sale.id,
        folio: sale.folio,
        branchName: context.branchName,
        customerFirstName: customer?.firstName ?? null,
        phoneCountryCode: customer?.phoneCountryCode ?? null,
        phone: customer?.phone ?? null,
        conversationRef: context.conversationRef,
        ...request,
      };
      if (item.type === 'approved') {
        return buildSaleCancelApprovedPayload({
          ...base,
          canceledAt: item.canceledAt,
          cancelReason: item.cancelReason,
          refund: item.refund,
        });
      }
      if (item.type === 'rejected') {
        return buildSaleCancelRejectedPayload({
          ...base,
          rejectedAt: item.rejectedAt,
          customerReason: item.customerReason,
        });
      }
      return buildSaleCancelStillPendingPayload({
        ...base,
        requestedAt: item.requestedAt,
      });
    },
  );
}

/** What `refund.settled` needs (read on the settlement's transaction). */
export interface RefundSettledFeedInput {
  sale: CancelRequestFeedSale;
  refundId: string;
  amountCents: number;
  last: RefundSettledSettlement;
  destination: MaskedFeedDestination | null;
  settlements: RefundSettledSettlement[];
}

/**
 * bot-sale-cancel / T3 (S13; bot contract §7.5) — `refund.settled`: the refund
 * of a bot sale reached zero. On the settlement's transaction (the refund row
 * is locked; the feed lock comes after it). Exactly once per refund: the
 * partial unique index `chatbot_feed_items_refund_settled_uq` (migration
 * 20270106000000) with `ON CONFLICT DO NOTHING` (`false` when it existed).
 */
export async function enqueueRefundSettled(
  tx: TenantClient,
  tenantId: string,
  input: RefundSettledFeedInput,
): Promise<boolean> {
  const { sale } = input;
  const customer = sale.customerId
    ? await tx.customer.findFirst({
        where: { tenantId, id: sale.customerId },
        select: { firstName: true, phoneCountryCode: true, phone: true },
      })
    : null;
  return enqueueSaleItem(
    tx,
    tenantId,
    { ...sale, holdExpiresAt: null },
    FEED_TYPE.refundSettled,
    (context) =>
      buildRefundSettledPayload({
        saleId: sale.id,
        folio: sale.folio,
        branchName: context.branchName,
        customerFirstName: customer?.firstName ?? null,
        phoneCountryCode: customer?.phoneCountryCode ?? null,
        phone: customer?.phone ?? null,
        conversationRef: context.conversationRef,
        refundId: input.refundId,
        amountCents: input.amountCents,
        last: input.last,
        destination: input.destination,
        settlements: input.settlements,
      }),
  );
}
