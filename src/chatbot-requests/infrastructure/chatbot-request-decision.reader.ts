/**
 * `decision` of the request detail (contract §12.6): the projection the old
 * screens already serve for the wrapped table, without new fields. Customer
 * phone and conversation reference of the wrapped rows are never read. Where
 * the staff-visible `resolution` goes is decided by the service (it comes from
 * the request row, the same for every subtype).
 */
import { toShippingChargeRecord } from '../../human-decisions/infrastructure/prisma-shipping-charge.repository';
import { toShippingChargeDecisionResponse } from '../../human-decisions/presentation/dto/shipping-charge-decision.response';
import { readDestinationCheck } from '../../receipts/domain/receipt-destination-check';
import type { ZoneImpactView } from '../application/chatbot-request-commands.service';
import type { ChatbotRequestSubtype } from '../domain/chatbot-request.commands';
import { readZoneImpact, type TenantClient } from './chatbot-request-writes';
import { computeRefundPreview } from '../../sales/refunds/cancel-refund-policy';
import { maskDestination } from '../../sales/domain/refund-destination';
import {
  INACTIVE_SHIPMENT_STATUSES,
  botCancelBlockReason,
} from '../../sales/domain/sale-cancel-eligibility';

export interface WrappedLinks {
  humanDecisionId: string | null;
  deliveryZoneRequestId: string | null;
  receiptEvidenceId: string | null;
  /** T5b; absent on callers that predate it. */
  shippingChargeRequestId?: string | null;
  /** bot-sale-cancel / T2; absent on callers that predate it. */
  saleCancellationRequestId?: string | null;
}

export interface DecisionRead {
  decision: Record<string, unknown> | null;
  zoneImpact: ZoneImpactView | null;
}

const NONE: DecisionRead = { decision: null, zoneImpact: null };
const iso = (value: Date | null) => (value ? value.toISOString() : null);

export async function readDecision(
  db: TenantClient,
  tenantId: string,
  subtype: ChatbotRequestSubtype,
  links: WrappedLinks,
): Promise<DecisionRead> {
  if (
    (subtype === 'RESTOCK' || subtype === 'EXPIRATION') &&
    links.humanDecisionId
  ) {
    const hd = await db.humanDecision.findFirst({
      where: { tenantId, id: links.humanDecisionId },
    });
    if (!hd) return NONE;
    const snapshot =
      subtype === 'RESTOCK'
        ? {
            branchName: hd.branchName,
            productId: hd.productId,
            productName: hd.productName,
            variantId: hd.variantId,
            sku: hd.sku,
            requestedQuantity: hd.requestedQuantity,
            observedStockAtRequest: hd.observedStockAtRequest,
            stockObservedAt: iso(hd.stockObservedAt),
          }
        : {
            branchId: hd.branchId,
            branchName: hd.branchName,
            productId: hd.productId,
            productName: hd.productName,
            unit: hd.productUnit,
            variantId: hd.variantId,
            variantName: hd.variantName,
            variantOption: hd.variantOption,
            variantValue: hd.variantValue,
          };
    return { decision: { subtype, snapshot }, zoneImpact: null };
  }
  if (subtype === 'DELIVERY_ZONE' && links.deliveryZoneRequestId) {
    const zone = await db.deliveryZoneRequest.findFirst({
      where: { tenantId, id: links.deliveryZoneRequestId },
      select: {
        validationId: true,
        zipCode: true,
        state: true,
        municipality: true,
        neighborhood: true,
        lastCustomerMessageAt: true,
      },
    });
    if (!zone) return NONE;
    const { validationId } = zone;
    const zoneImpact = validationId
      ? await readZoneImpact(db, tenantId, validationId)
      : null;
    // Same projection as the legacy zone screen: every requester of the
    // validation counts, whatever its state (`zoneImpact.requests` is only the
    // open ones, what resolving would settle).
    const requesterCount = validationId
      ? await db.deliveryZoneRequest.count({
          where: { tenantId, validationId },
        })
      : 1;
    return {
      decision: {
        subtype,
        validationId: zone.validationId,
        zipCode: zone.zipCode,
        state: zone.state,
        municipality: zone.municipality,
        neighborhood: zone.neighborhood,
        requesterCount,
        lastCustomerMessageAt: iso(zone.lastCustomerMessageAt),
      },
      zoneImpact,
    };
  }
  // shipping-support-policy / T5b: the projection of the T5 staff screen
  // (`GET /shipping-charge-decisions/:id`, docs/frontend-handoff/42): intake
  // snapshot (reasonCode, expectedTotalCents, items with names, destination),
  // pricing, urgency and resolution. Never the phone, the conversation nor
  // the signed quote id.
  if (subtype === 'SHIPPING_CHARGE' && links.shippingChargeRequestId) {
    const row = await db.shippingChargeRequest.findFirst({
      where: { tenantId, id: links.shippingChargeRequestId },
    });
    if (!row) return NONE;
    const record = toShippingChargeRecord(row);
    const ids = [...new Set(record.items.map((line) => line.productId))];
    const products =
      ids.length === 0
        ? []
        : await db.product.findMany({
            where: { tenantId, id: { in: ids } },
            select: { id: true, name: true },
          });
    const decision: Record<string, unknown> = {
      subtype,
      ...toShippingChargeDecisionResponse(
        record,
        new Map(products.map((p) => [p.id, p.name])),
        new Date(),
      ),
    };
    // `subtype` already says it; `type` is the T5 screen's own key.
    delete decision.type;
    return { decision, zoneImpact: null };
  }
  // bot-sale-cancel / T2 (doc 74 §4.1): the sale as it is NOW (cancellable,
  // the policy's expected deductions on what is paid now), the customer's
  // reason and the reminder bookkeeping. `deductions` / `netCents` stay null:
  // staff fix them when approving (the request holds no edited list).
  if (subtype === 'CANCELLATION' && links.saleCancellationRequestId) {
    const wrapped = await db.saleCancellationRequest.findFirst({
      where: { tenantId, id: links.saleCancellationRequestId },
      select: {
        saleId: true,
        reason: true,
        reminderCount: true,
        lastReminderAt: true,
        // T3 (S10) — masked below (the CLABE never leaves).
        refundDestinationType: true,
        refundClabe: true,
        refundHolderName: true,
        sale: {
          select: {
            folio: true,
            status: true,
            totalCents: true,
            paidCents: true,
            deliveryStatus: true,
            deliveryMethod: true,
            fulfillmentMode: true,
            shipments: {
              where: { status: { notIn: [...INACTIVE_SHIPMENT_STATUSES] } },
              select: { id: true },
              take: 1,
            },
          },
        },
      },
    });
    if (!wrapped) return NONE;
    const { sale } = wrapped;
    const cancelBlockReason = botCancelBlockReason({
      status: sale.status,
      deliveryStatus: sale.deliveryStatus,
      hasActiveShipment: sale.shipments.length > 0,
    });
    const paidCents = sale.status === 'CONFIRMED' ? sale.paidCents : 0;
    const preview = await computeRefundPreview(
      db,
      tenantId,
      wrapped.saleId,
      paidCents,
    );
    return {
      decision: {
        subtype,
        saleId: wrapped.saleId,
        saleFolio: sale.folio,
        reason: wrapped.reason,
        saleTotalCents: sale.totalCents,
        salePaidCents: sale.paidCents,
        saleStatus: sale.status,
        deliveryStatus: sale.deliveryStatus,
        deliveryMethod: sale.deliveryMethod,
        fulfillmentMode: sale.fulfillmentMode,
        cancellable: cancelBlockReason === null,
        cancelBlockReason,
        refundPreview: {
          grossCents: preview.paidCents,
          expectedDeductions: preview.expectedDeductions,
          expectedNetCents: preview.expectedNetCents,
          deductions: null,
          netCents: null,
          destination: maskDestination({
            type: wrapped.refundDestinationType,
            clabe: wrapped.refundClabe,
            holderName: wrapped.refundHolderName,
          }),
        },
        reminderCount: wrapped.reminderCount,
        lastReminderAt: iso(wrapped.lastReminderAt),
      },
      zoneImpact: null,
    };
  }
  if (subtype === 'TRANSFER_RECEIPT' && links.receiptEvidenceId) {
    const receipt = await db.receiptEvidence.findFirst({
      where: { tenantId, id: links.receiptEvidenceId },
      include: {
        sale: {
          select: {
            folio: true,
            totalCents: true,
            paidCents: true,
            debtCents: true,
          },
        },
      },
    });
    if (!receipt) return NONE;
    const base = `/sales/${receipt.saleId}/receipts/${receipt.id}`;
    const purged = receipt.purgedAt !== null;
    return {
      decision: {
        subtype,
        receiptId: receipt.id,
        saleId: receipt.saleId,
        saleFolio: receipt.sale.folio,
        declaredAmountCents: receipt.declaredAmountCents ?? 0,
        declaredAmountProvided: receipt.declaredAmountCents !== null,
        declaredDate: iso(receipt.declaredDate),
        declaredReference: receipt.declaredReference,
        saleTotalCents: receipt.sale.totalCents,
        salePaidCents: receipt.sale.paidCents,
        saleDebtCents: receipt.sale.debtCents,
        file: receipt.mimeType
          ? {
              mimeType: receipt.mimeType,
              sizeBytes: receipt.sizeBytes,
              previewStatus:
                receipt.previewStatus === 'READY' ? 'READY' : 'UNAVAILABLE',
              originalUrl: purged ? null : `${base}/file`,
              previewUrl:
                purged || receipt.previewStatus !== 'READY'
                  ? null
                  : `${base}/preview`,
            }
          : null,
        extracted: receipt.extracted ?? null,
        mismatch: receipt.mismatch ?? null,
        // N18 additive key, persisted at upload; older rows read 'unknown'.
        destinationCheck: readDestinationCheck(receipt.mismatch),
      },
      zoneImpact: null,
    };
  }
  return NONE;
}
