/**
 * bot-sale-cancel / T3 (doc 74 §5.1) — THE refund object, the same in the
 * list (`GET /sales/refunds`), the detail (`GET /sales/refunds/:id`, which
 * adds `history`) and the responses of the PATCH routes (deductions,
 * destination):
 *
 *   id, version, origin (SALE_CANCEL; T4: STORE_CREDIT_PAYOUT, a store
 *   credit converted to a bank transfer — no sale: `sale`, `saleId`,
 *   `canceledVia`, `cancelReason` null, `originalMethods` [], the customer
 *   from the refund itself), status
 *   (computed: PENDING nothing paid, PARTIALLY_SETTLED, SETTLED remaining 0),
 *   grossCents, deductions[], netCents, settledCents, remainingCents,
 *   canceledVia / cancelReason (of the sale), sale {id, folio,
 *   deliveryMethod}, customer {id, name, phone} (phone masked unless
 *   read:CustomerPhone, like the inbox), destination (masked, never the
 *   CLABE), originalMethods (the sale's payment methods, lower case),
 *   createdAt, settledAt (when it reached zero), settlements[] ({id,
 *   amountCents, method, reference, byUser, at}, in order) and the doc 06
 *   fields kept for compatibility: saleId, method, amountCents (= net),
 *   outstandingCents (= remaining), reason.
 *
 * Legacy refunds (one per payment, before T1) read with grossCents =
 * amountCents, deductions [], destination null.
 */
import type { Prisma } from '@prisma/client';
import { toStaffPhone } from '../../chatbot-requests/domain/staff-phone';
import type { PermissionCheck } from '../../chatbot-requests/domain/resolve-permissions';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  readAppliedDeductions,
  type AppliedDeduction,
} from '../domain/refund-deductions';
import {
  maskDestination,
  type MaskedRefundDestination,
} from '../domain/refund-destination';

type TenantClient = ReturnType<TenantPrismaService['getClient']>;

export type RefundStatus = 'PENDING' | 'PARTIALLY_SETTLED' | 'SETTLED';

export interface RefundSettlementView {
  id: string;
  amountCents: number;
  method: string;
  reference: string | null;
  byUser: { id: string; name: string } | null;
  at: string;
}

export interface RefundView {
  id: string;
  version: number;
  origin: 'SALE_CANCEL' | 'STORE_CREDIT_PAYOUT';
  status: RefundStatus;
  grossCents: number;
  deductions: AppliedDeduction[];
  netCents: number;
  settledCents: number;
  remainingCents: number;
  canceledVia: 'BOT' | 'POS' | 'SYSTEM' | null;
  cancelReason: string | null;
  sale: {
    id: string;
    folio: string | null;
    deliveryMethod: string | null;
  } | null;
  customer: { id: string; name: string; phone: string | null } | null;
  destination: MaskedRefundDestination | null;
  originalMethods: string[];
  createdAt: string;
  settledAt: string | null;
  settlements: RefundSettlementView[];
  saleId: string | null;
  method: string;
  amountCents: number;
  outstandingCents: number;
  reason: string;
}

/** What every refund read selects (never more than the view needs). */
export const REFUND_VIEW_SELECT = {
  id: true,
  version: true,
  saleId: true,
  method: true,
  amountCents: true,
  grossCents: true,
  settledCents: true,
  deductions: true,
  reason: true,
  createdAt: true,
  origin: true,
  // bot-sale-cancel / T4 — the customer of a payout (no sale).
  customer: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      phoneCountryCode: true,
      phone: true,
    },
  },
  destinationType: true,
  destinationClabe: true,
  destinationHolderName: true,
  sale: {
    select: {
      id: true,
      folio: true,
      deliveryMethod: true,
      canceledVia: true,
      cancelReason: true,
      customer: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          phoneCountryCode: true,
          phone: true,
        },
      },
      payments: {
        select: { method: true },
        orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
      },
    },
  },
  settlements: {
    select: {
      id: true,
      amountCents: true,
      method: true,
      reference: true,
      settledAt: true,
      createdAt: true,
      settledBy: { select: { id: true, name: true } },
    },
    orderBy: [{ settledAt: 'asc' as const }, { createdAt: 'asc' as const }],
  },
} satisfies Prisma.SaleRefundSelect;

export type RefundViewRow = Prisma.SaleRefundGetPayload<{
  select: typeof REFUND_VIEW_SELECT;
}>;

export function refundStatusOf(
  amountCents: number,
  settledCents: number,
): RefundStatus {
  if (amountCents - settledCents <= 0) return 'SETTLED';
  return settledCents > 0 ? 'PARTIALLY_SETTLED' : 'PENDING';
}

export function toRefundView(
  row: RefundViewRow,
  ability: PermissionCheck,
): RefundView {
  const remainingCents = Math.max(0, row.amountCents - row.settledCents);
  const status = refundStatusOf(row.amountCents, row.settledCents);
  const customer = row.sale ? row.sale.customer : row.customer;
  const settlements = row.settlements.map((settlement) => ({
    id: settlement.id,
    amountCents: settlement.amountCents,
    method: settlement.method.toLowerCase(),
    reference: settlement.reference,
    byUser: settlement.settledBy
      ? { id: settlement.settledBy.id, name: settlement.settledBy.name }
      : null,
    at: settlement.settledAt.toISOString(),
  }));
  const lastSettlement = row.settlements.reduce<
    RefundViewRow['settlements'][number] | null
  >(
    (latest, item) =>
      latest === null || item.createdAt >= latest.createdAt ? item : latest,
    null,
  );
  return {
    id: row.id,
    version: row.version,
    origin: row.origin,
    status,
    grossCents: row.grossCents ?? row.amountCents,
    deductions: readAppliedDeductions(row.deductions),
    netCents: row.amountCents,
    settledCents: row.settledCents,
    remainingCents,
    canceledVia: row.sale?.canceledVia ?? null,
    cancelReason: row.sale?.cancelReason ?? null,
    sale: row.sale
      ? {
          id: row.sale.id,
          folio: row.sale.folio,
          deliveryMethod: row.sale.deliveryMethod,
        }
      : null,
    customer: customer
      ? {
          id: customer.id,
          name: [customer.firstName, customer.lastName]
            .filter(Boolean)
            .join(' '),
          phone: toStaffPhone(
            { countryCode: customer.phoneCountryCode, phone: customer.phone },
            ability,
          ),
        }
      : null,
    destination: maskDestination({
      type: row.destinationType,
      clabe: row.destinationClabe,
      holderName: row.destinationHolderName,
    }),
    originalMethods: [
      ...new Set((row.sale?.payments ?? []).map((p) => p.method.toLowerCase())),
    ],
    createdAt: row.createdAt.toISOString(),
    settledAt:
      status !== 'SETTLED'
        ? null
        : (lastSettlement?.settledAt ?? row.createdAt).toISOString(),
    settlements,
    saleId: row.saleId,
    method: row.method.toLowerCase(),
    amountCents: row.amountCents,
    outstandingCents: remainingCents,
    reason: row.reason,
  };
}

/** One refund as the view, on the caller's client (null when unknown). */
export async function loadRefundView(
  tx: TenantClient,
  tenantId: string,
  refundId: string,
  ability: PermissionCheck,
): Promise<RefundView | null> {
  const row = await tx.saleRefund.findFirst({
    where: { tenantId, id: refundId },
    select: REFUND_VIEW_SELECT,
  });
  return row ? toRefundView(row, ability) : null;
}
