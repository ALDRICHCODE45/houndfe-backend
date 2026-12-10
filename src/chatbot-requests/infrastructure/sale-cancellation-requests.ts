/**
 * bot-sale-cancel / T2 (S9; bot contract §4.7, §6; doc 74 §4) — the
 * CANCELLATION chatbot request: a paid sale the bot asked to cancel while the
 * branch requires approval. Created by the backend inside the bot's `POST
 * /chatbot-api/sales/:saleId/cancel` (never through `POST
 * /chatbot-api/requests`), wrapping a `sale_cancellation_requests` row.
 *
 *   - kind DECISION, subtype CANCELLATION, customer = the sale's customer,
 *     `conversationRef` = the customer's mirrored chat (like a receipt) or
 *     null; summary «Cancelación de {folio} · pagado $X»; `context` = the
 *     snapshot of the sale at request time (never bank data);
 *   - NO SLA clock (no claim / resolve deadlines, never `overdueAt`): the
 *     approval reminder (`nextReminderAt`, every
 *     `botCancelApprovalReminderHours`) replaces it (owner L5: it never
 *     expires);
 *   - `sale.cancel_approval_pending` to the `approve:SaleCancellation`
 *     holders instead of the generic REQUEST_CREATED notice.
 *
 * Lock order: whoever cancels a sale takes the sale's open CANCELLATION
 * request rows (`lockOpenCancellationRequests`) BEFORE the sale row, like the
 * inbox resolve (request → sale) does, so the POS cancel, the bot cancel and
 * an APPROVE_CANCELLATION never cross. Everything runs on the caller's
 * transaction. bot-sale-cancel / T4 — every one of them takes the sale's
 * customer row before all of this (follow-up D1 for the inbox resolve).
 *
 * T2 verifier follow-up — one open request per sale, and every cancel closes
 * all of them: the per-sale cancel lock (`lockSaleCancellation`, a
 * transaction advisory lock) is the FIRST lock of every flow that creates or
 * resolves a CANCELLATION request or cancels the sale through the POS / the
 * bot (the inbox resolve takes it before the request row, see
 * `lockSaleCancellationOfRequest`). A creator (the bot cancel) decides
 * «already one open?» under it, and a canceller reads the open requests
 * under it, so neither can miss a request committed by the other. Full
 * order: customer (T4) → sale-cancel lock → CANCELLATION requests → receipt requests →
 * receipts → sale → the feed's per-tenant lock → customer groups (the group
 * refresh is the LAST write: `closeCancellationRequestsOfCanceledSale`
 * returns the customer keys instead of refreshing them).
 */
import { Prisma } from '@prisma/client';
import { CUSTOMER_REPLY_WINDOW_MS } from '../../delivery-zones/domain/delivery-zone.policy';
import { enqueueClosedNotice } from '../../notifications/infrastructure/chatbot-request-notice.writer';
import { enqueueSaleCancelApprovalPendingNotice } from '../../notifications/infrastructure/sale-cancel-approval-notice.writer';
import type { ChatbotRequestRow } from '../application/chatbot-request-commands.service';
import {
  allocateFolio,
  lockOpenWrapping,
  refreshCustomerGroup,
  type TenantClient,
} from './chatbot-request-writes';
import {
  customerConversation,
  normalizedPhone,
} from './chatbot-request-wrapper';
import { SALE_CANCELED_REASON } from './sale-cancel-receipts';
import {
  maskDestination,
  destinationColumns,
  type StoredRefundDestination,
} from '../../sales/domain/refund-destination';

/** `chatbot_requests.source` of a backend-created CANCELLATION request. */
export const SALE_CANCEL_REQUEST_SOURCE = 'BOT:SALE_CANCEL';

const SUMMARY_MAX = 140;
const OPEN = ['NEW', 'IN_PROGRESS'] as const;

/** es-MX amount: `$1,250.00`. */
function money(cents: number): string {
  const pesos = Math.trunc(cents / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `$${pesos}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;
}

/** The open CANCELLATION request of a sale (unlocked read), or null. */
export async function findOpenCancellationRequest(
  tx: TenantClient,
  tenantId: string,
  saleId: string,
): Promise<{ id: string; folio: number; createdAt: Date } | null> {
  return tx.chatbotRequest.findFirst({
    where: {
      tenantId,
      subtype: 'CANCELLATION',
      status: { in: [...OPEN] },
      saleCancellationRequest: { saleId },
    },
    select: { id: true, folio: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });
}

/**
 * The per-sale cancel lock (transaction-scoped advisory lock), the first lock
 * of the bot cancel, the POS cancel and the inbox resolve of a CANCELLATION
 * request. Re-entrant within a transaction.
 */
export async function lockSaleCancellation(
  tx: TenantClient,
  tenantId: string,
  saleId: string,
): Promise<void> {
  const key = `sale-cancel:${tenantId}:${saleId}`;
  // Prisma cannot decode `void`; the cast keeps the transaction-scoped lock.
  await tx.$queryRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
  );
}

/**
 * Before the request row lock of a resolve: the sale's customer row
 * (`FOR NO KEY UPDATE`), then the cancel lock of the sale a CANCELLATION
 * request wraps (unlocked read of an immutable link; a no-op for any other
 * request).
 *
 * bot-sale-cancel / T4 follow-up D1 — the POS cancel and the bot cancel take
 * customer → sale-cancel lock → open requests (the store credit ledger locks
 * the customer first); the APPROVE used to take sale-cancel lock → request
 * → customer and deadlocked with them (40P01). The customer comes first here
 * too, so every path is customer → sale-cancel lock → request → … → sale.
 * The resolve re-locks the (current) customer of the sale later
 * (`lockDraftCustomer`), a no-op when it did not change.
 */
export async function lockSaleCancellationOfRequest(
  tx: TenantClient,
  tenantId: string,
  requestId: string,
): Promise<void> {
  const [row] = await tx.$queryRaw<{ saleId: string }[]>(Prisma.sql`
    SELECT scr."saleId"
    FROM "chatbot_requests" cr
    JOIN "sale_cancellation_requests" scr
      ON scr."tenantId" = cr."tenantId" AND scr."id" = cr."saleCancellationRequestId"
    WHERE cr."tenantId" = ${tenantId} AND cr."id" = ${requestId}`);
  if (!row) return;
  // Same statement as SaleCreditService.lockDraftCustomer (customer → sale).
  await tx.$queryRaw(Prisma.sql`
    SELECT c."id"
    FROM "customers" c
    WHERE c."tenantId" = ${tenantId}
      AND c."id" = (
        SELECT s."customerId" FROM "sales" s
        WHERE s."id" = ${row.saleId} AND s."tenantId" = ${tenantId}
      )
    FOR NO KEY UPDATE OF c`);
  await lockSaleCancellation(tx, tenantId, row.saleId);
}

/**
 * Before the sale row lock (and after `lockSaleCancellation`): the sale's
 * open CANCELLATION requests (id order).
 */
export function lockOpenCancellationRequests(
  tx: TenantClient,
  tenantId: string,
  saleId: string,
): Promise<ChatbotRequestRow[]> {
  return lockOpenWrapping(tx, tenantId, { cancellationOfSaleId: saleId });
}

export interface NewCancellationRequest {
  sale: {
    id: string;
    folio: string | null;
    customerId: string;
    paidCents: number;
    totalCents: number;
    deliveryStatus: string | null;
    fulfillmentMode: string | null;
  };
  reason: string;
  requestedByUserId: string | null;
  sourceRequestId: string;
  credentialId: string | null;
  /** The `refundPreview` of the 202 (snapshot in `context`). */
  refundPreview: Record<string, unknown>;
  reminderHours: number;
  /**
   * bot-sale-cancel / T3 (S10) — the destination the customer gave (stored
   * on the wrapped row, copied to the refund on approval; only its masked
   * form goes to the request `context`). Null = none (nothing owed).
   */
  /** T4 — BANK_TRANSFER (CLABE + holder) or STORE_CREDIT. */
  refundDestination?: StoredRefundDestination | null;
  now: Date;
}

/**
 * Inserts the wrapped row, the request (folio after every read), its CREATED
 * event, the approval notice and the customer group. The caller holds the
 * sale's cancel lock and its row lock and found no open request under them
 * (one open request per sale is decided there).
 */
export async function createCancellationRequest(
  tx: TenantClient,
  tenantId: string,
  input: NewCancellationRequest,
): Promise<{ id: string; folio: number; createdAt: Date }> {
  const { sale, now } = input;
  const customer = await tx.customer.findFirst({
    where: { tenantId, id: sale.customerId },
    select: {
      firstName: true,
      lastName: true,
      phoneCountryCode: true,
      phone: true,
    },
  });
  const phoneKey =
    customer?.phoneCountryCode && customer.phone
      ? normalizedPhone(customer.phoneCountryCode, customer.phone)
      : null;
  const wrapped = await tx.saleCancellationRequest.create({
    data: {
      tenantId,
      saleId: sale.id,
      reason: input.reason as 'CUSTOMER_REQUEST',
      requestedByUserId: input.requestedByUserId,
      nextReminderAt: new Date(now.getTime() + input.reminderHours * 3_600_000),
      ...(input.refundDestination
        ? (() => {
            const columns = destinationColumns(input.refundDestination);
            return {
              refundDestinationType: columns.type,
              refundClabe: columns.clabe,
              refundHolderName: columns.holderName,
            };
          })()
        : {}),
      createdAt: now,
    },
    select: { id: true },
  });
  const customerKey = phoneKey?.customerKey ?? `unknown:${wrapped.id}`;
  const chat = phoneKey?.customerKey
    ? await customerConversation(tx, tenantId, phoneKey.customerKey)
    : null;
  const folio = await allocateFolio(tx, tenantId);
  const summary = `Cancelación de ${sale.folio ?? sale.id} · pagado ${money(
    sale.paidCents,
  )}`.slice(0, SUMMARY_MAX);
  const created = await tx.chatbotRequest.create({
    data: {
      tenantId,
      folio,
      kind: 'DECISION',
      subtype: 'CANCELLATION',
      customerKey,
      customerId: sale.customerId,
      ambiguousCustomer: false,
      phoneCountryCode: phoneKey?.phoneCountryCode ?? null,
      phone: phoneKey?.phone ?? null,
      conversationRef: chat?.conversationRef ?? null,
      ...(chat?.lastCustomerMessageAt
        ? {
            lastCustomerMessageAt: chat.lastCustomerMessageAt,
            whatsappWindowClosesAt: new Date(
              chat.lastCustomerMessageAt.getTime() + CUSTOMER_REPLY_WINDOW_MS,
            ),
          }
        : {}),
      summary,
      context: {
        saleId: sale.id,
        folio: sale.folio,
        reason: input.reason,
        paidCents: sale.paidCents,
        totalCents: sale.totalCents,
        deliveryStatus: sale.deliveryStatus,
        fulfillmentMode: sale.fulfillmentMode,
        refundPreview: input.refundPreview,
        // T3 — masked: the CLABE stays on the wrapped row.
        destination: maskDestination(
          destinationColumns(input.refundDestination ?? null),
        ),
      } as never,
      source: SALE_CANCEL_REQUEST_SOURCE,
      sourceRequestId: input.sourceRequestId,
      submittedCredentialId: input.credentialId,
      saleCancellationRequestId: wrapped.id,
      createdAt: now,
    },
    select: { id: true, folio: true, createdAt: true },
  });
  await tx.chatbotRequestEvent.create({
    data: {
      tenantId,
      requestId: created.id,
      type: 'CREATED',
      actorKind: input.credentialId ? 'SERVICE' : 'SYSTEM',
      actorId: input.credentialId,
      toStatus: 'NEW',
      version: 1,
      data: { subtype: 'CANCELLATION', wrapped: true, saleId: sale.id },
    },
  });
  await enqueueSaleCancelApprovalPendingNotice(tx, tenantId, {
    requestId: created.id,
    saleId: sale.id,
    saleFolio: sale.folio,
    amountCents: sale.paidCents,
    customerId: sale.customerId,
    customerName: customer
      ? [customer.firstName, customer.lastName].filter(Boolean).join(' ')
      : null,
    requestedAt: created.createdAt.toISOString(),
  });
  await refreshCustomerGroup(tx, tenantId, customerKey);
  return created;
}

/**
 * After the sale was cancelled by staff (POS) while a CANCELLATION request
 * was open (doc 74 §3, §4.1; bot contract §6.3): each locked request is
 * CANCELLED with `cancelReason: 'SALE_CANCELED'` by the SYSTEM (audit event
 * without an actor), whoever attended it hears it closed, its reminders
 * stop. No `request.cancelled` item: the bot learns it from
 * `sale.canceled_by_staff`.
 *
 * Returns the customer keys to refresh: the caller refreshes them LAST,
 * after its feed items (an enqueuer never holds a group lock while it waits
 * on the feed lock, chatbot-feed-writes.ts).
 */
export async function closeCancellationRequestsOfCanceledSale(
  tx: TenantClient,
  tenantId: string,
  saleId: string,
  requests: readonly ChatbotRequestRow[],
  actorUserId: string | null,
  now: Date = new Date(),
): Promise<string[]> {
  for (const request of requests) {
    const version = request.version + 1;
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
    // The row is locked, so the CAS cannot lose; a miss is a broken invariant.
    if (count !== 1) throw new Error('chatbot request CAS missed a locked row');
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
    if (request.saleCancellationRequestId) {
      await stopReminders(tx, tenantId, request.saleCancellationRequestId);
    }
    await enqueueClosedNotice(
      tx,
      tenantId,
      request,
      'CANCELLED_BY_OTHER',
      actorUserId ?? undefined,
    );
  }
  return requests.map((request) => request.customerKey);
}

/** A closed request stops reminding (the sweep also cleans it up). */
export async function stopReminders(
  tx: TenantClient,
  tenantId: string,
  saleCancellationRequestId: string,
): Promise<void> {
  await tx.saleCancellationRequest.updateMany({
    where: { tenantId, id: saleCancellationRequestId },
    data: { nextReminderAt: null },
  });
}
