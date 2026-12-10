/**
 * bot-sale-cancel / T1 (S5, L2; bot contract §5.5, doc 74 §3.1) — what
 * happens to a PENDING transfer receipt when its sale is cancelled (by the
 * bot, at the POS or by the hold sweep):
 *
 *   - the receipt becomes `REJECTED` with `rejectionReason: 'SALE_CANCELED'`
 *     and no customer text, so nobody can approve a payment for a cancelled
 *     sale (the review queue already hides receipts of non-CONFIRMED sales;
 *     this closes them for good instead of leaving them PENDING forever);
 *   - its open `TRANSFER_RECEIPT` request is `CANCELLED` with
 *     `cancelReason: 'SALE_CANCELED'` by the SYSTEM (audit event without an
 *     actor), whoever was attending it hears it closed (REQUEST_CANCELLED
 *     notice, cause CANCELLED_BY_OTHER), and the bot gets `request.cancelled`
 *     with `reason: 'SALE_CANCELED'`, `cancelledBy: 'SYSTEM'` (it ACKs STALE:
 *     the customer already learns the cancellation elsewhere).
 *
 * The money of that receipt never counted as paid, so the refund is not
 * affected. Everything runs on the cancel's transaction.
 *
 * Lock order (docs/chatbot-requests-model.md): request row, then the wrapped
 * receipt; a receipt confirmation takes request → receipt → sale. The cancel
 * calls `lockReceiptRequestsOfSale` BEFORE it locks the sale row so the two
 * flows lock in the same order; `closePendingReceiptsOfCanceledSale` (after
 * the sale lock) re-locks the same rows re-entrantly.
 *
 * bot-sale-cancel / T2 (verifier follow-up) — `lockReceiptRequestsOfSale`
 * also locks the PENDING receipt rows themselves (id order) after their
 * requests and before the sale: a receipt without an open request (legacy,
 * or its request already closed) is confirmed receipt → sale, and the cancel
 * used to update it only after the sale lock (sale → receipt), a 40P01
 * window. Now every flow takes request → receipt → sale.
 */
import { Prisma } from '@prisma/client';
import { enqueueClosedNotice } from '../../notifications/infrastructure/chatbot-request-notice.writer';
import { FEED_TYPE, buildCancelPayload } from '../domain/chatbot-feed';
import { insertFeedItems } from './chatbot-feed-writes';
import { lockOpenWrapping, type TenantClient } from './chatbot-request-writes';

/** The receipt rejection reason and the request cancel reason (S5). */
export const SALE_CANCELED_REASON = 'SALE_CANCELED';

async function pendingReceiptIds(
  tx: TenantClient,
  tenantId: string,
  saleId: string,
): Promise<string[]> {
  const rows = await tx.receiptEvidence.findMany({
    where: { tenantId, saleId, status: 'PENDING' },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  return rows.map((row) => row.id);
}

/**
 * Before the sale row lock: the open requests wrapping its PENDING receipts,
 * then those receipt rows (both in id order).
 */
export async function lockReceiptRequestsOfSale(
  tx: TenantClient,
  tenantId: string,
  saleId: string,
): Promise<void> {
  const receiptIds = await pendingReceiptIds(tx, tenantId, saleId);
  for (const receiptEvidenceId of receiptIds) {
    await lockOpenWrapping(tx, tenantId, { receiptEvidenceId });
  }
  if (receiptIds.length > 0) {
    await tx.$queryRaw(Prisma.sql`
      SELECT "id" FROM "receipt_evidences"
      WHERE "tenantId" = ${tenantId} AND "id" IN (${Prisma.join(receiptIds)})
      ORDER BY "id"
      FOR UPDATE`);
  }
}

/**
 * After the sale was cancelled (same transaction, sale row locked). Returns
 * the rejected receipt ids and the customer keys whose group the caller
 * refreshes LAST, after every feed item of its transaction (T2 verifier
 * follow-up: an enqueuer never holds a group lock while it waits on the feed
 * lock). `actorUserId` (the person who cancelled, if any) is not told about
 * their own action.
 */
export async function closePendingReceiptsOfCanceledSale(
  tx: TenantClient,
  tenantId: string,
  saleId: string,
  actorUserId: string | null,
  now: Date = new Date(),
): Promise<{ receiptIds: string[]; customerKeys: string[] }> {
  const receiptIds = await pendingReceiptIds(tx, tenantId, saleId);
  const customerKeys: string[] = [];
  for (const receiptEvidenceId of receiptIds) {
    const requests = await lockOpenWrapping(tx, tenantId, {
      receiptEvidenceId,
    });
    await tx.receiptEvidence.updateMany({
      where: { tenantId, id: receiptEvidenceId, status: 'PENDING' },
      data: {
        status: 'REJECTED',
        rejectionReason: SALE_CANCELED_REASON,
        customerReason: null,
      },
    });
    for (const request of requests) {
      const version = request.version + 1;
      // The row is locked, so the CAS cannot lose; a miss is a broken invariant.
      const { count } = await tx.chatbotRequest.updateMany({
        where: { tenantId, id: request.id, version: request.version },
        data: {
          status: 'CANCELLED',
          cancelledAt: now,
          cancelReason: SALE_CANCELED_REASON,
          closedAt: now,
          nextSlaCheckAt: null,
          version,
        },
      });
      if (count !== 1) {
        throw new Error('chatbot request CAS missed a locked row');
      }
      await tx.chatbotRequestEvent.create({
        data: {
          tenantId,
          requestId: request.id,
          type: 'CANCELLED',
          actorKind: 'SYSTEM',
          actorId: null,
          actorDisplayName: null,
          fromStatus: request.status as 'NEW' | 'IN_PROGRESS',
          toStatus: 'CANCELLED',
          version,
          data: { reason: SALE_CANCELED_REASON, saleId },
        },
      });
      await enqueueClosedNotice(
        tx,
        tenantId,
        request,
        'CANCELLED_BY_OTHER',
        actorUserId ?? undefined,
      );
      await insertFeedItems(tx, tenantId, [
        {
          requestId: request.id,
          type: FEED_TYPE.cancelled,
          conversationRef: request.conversationRef,
          payload: buildCancelPayload({
            requestId: request.id,
            reason: SALE_CANCELED_REASON,
            cancelledBy: 'SYSTEM',
          }),
        },
      ]);
      customerKeys.push(request.customerKey);
    }
  }
  return { receiptIds, customerKeys };
}
