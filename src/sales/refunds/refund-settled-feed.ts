/**
 * bot-sale-cancel / T3 (S13; bot contract §7.5, doc 74 §5.6) — after a
 * settlement leaves a refund at zero, the bot tells the customer through the
 * chatbot feed item `refund.settled`, only for the refund of a BOT sale:
 *
 *   - a sale the bot created (`channel: ONLINE`), or one the bot cancelled
 *     (`canceledVia: BOT`), or one whose staff cancellation the bot was told
 *     about (`sale.canceled_by_staff` exists: the customer had asked the bot
 *     to cancel it, T2) — i.e. every refund the bot knows of;
 *   - refunds created before T1 (one per payment, `salePaymentId` set) never
 *     reach the bot (contract §9).
 *
 * Partial settlements produce nothing (contract §5.3). Exactly once per refund
 * (partial unique index + ON CONFLICT DO NOTHING in the writer). Runs on the
 * settlement's transaction, after the refund row lock (the feed lock comes
 * last, as for every sale item).
 */
import { FEED_TYPE } from '../../chatbot-requests/domain/chatbot-feed';
import { enqueueRefundSettled } from '../../chatbot-requests/infrastructure/sale-feed-writes';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { maskDestination } from '../domain/refund-destination';

type TenantClient = ReturnType<TenantPrismaService['getClient']>;

export async function enqueueRefundSettledIfBotSale(
  tx: TenantClient,
  tenantId: string,
  refundId: string,
): Promise<boolean> {
  const refund = await tx.saleRefund.findFirst({
    where: { tenantId, id: refundId },
    select: {
      id: true,
      salePaymentId: true,
      amountCents: true,
      destinationType: true,
      destinationClabe: true,
      destinationHolderName: true,
      sale: {
        select: {
          id: true,
          folio: true,
          customerId: true,
          channel: true,
          canceledVia: true,
        },
      },
      settlements: {
        select: {
          amountCents: true,
          method: true,
          reference: true,
          settledAt: true,
          createdAt: true,
        },
        orderBy: [{ settledAt: 'asc' }, { createdAt: 'asc' }],
      },
    },
  });
  if (!refund || refund.salePaymentId !== null) return false;
  if (refund.settlements.length === 0) return false;
  // bot-sale-cancel / T4 — a store credit payout has no sale: not a bot sale
  // refund, no `refund.settled` (doc 74 §8.3).
  const { sale } = refund;
  if (!sale) return false;
  const botSale =
    sale.channel === 'ONLINE' ||
    sale.canceledVia === 'BOT' ||
    (await tx.chatbotFeedItem.count({
      where: {
        tenantId,
        saleId: sale.id,
        type: FEED_TYPE.saleCanceledByStaff,
      },
    })) > 0;
  if (!botSale) return false;

  const settlements = refund.settlements.map((row) => ({
    amountCents: row.amountCents,
    method: row.method,
    reference: row.reference,
    settledAt: row.settledAt,
  }));
  // The settlement that completed it: the last one recorded.
  const completing = refund.settlements.reduce((latest, row) =>
    row.createdAt >= latest.createdAt ? row : latest,
  );
  return enqueueRefundSettled(tx, tenantId, {
    sale: { id: sale.id, folio: sale.folio, customerId: sale.customerId },
    refundId: refund.id,
    amountCents: refund.amountCents,
    last: {
      amountCents: completing.amountCents,
      method: completing.method,
      reference: completing.reference,
      settledAt: completing.settledAt,
    },
    destination: maskDestination({
      type: refund.destinationType,
      clabe: refund.destinationClabe,
      holderName: refund.destinationHolderName,
    }),
    settlements,
  });
}
