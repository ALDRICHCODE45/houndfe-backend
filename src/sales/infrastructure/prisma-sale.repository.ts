/**
 * PrismaSaleRepository - Infrastructure adapter for ISaleRepository.
 *
 * Implements persistence operations for Sales using Prisma ORM.
 */
import { Injectable, Optional } from '@nestjs/common';
import {
  LinkedStoreCreditReader,
  type LinkedStoreCreditBlock,
} from '../../customer-links/shared-money/linked-store-credit.reader';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type {
  DraftSaleResponse,
  ISaleRepository,
  MarkSaleDeliveredOutcome,
  PendingRefundPageInput,
  PendingSaleRefundRecord,
  PersistedChargePayment,
  PersistedSaleRefundRecord,
  PersistedSalePaymentRecord,
  RefundSettlementResult,
  SaleListItemPreview,
  SaleRefundMethod,
  SettleRefundInput,
} from '../domain/sale.repository';
import {
  Sale,
  type SaleStatus,
  type AppliedOrderPromotionSnapshot,
  type PromotionExclusion,
} from '../domain/sale.entity';
import {
  SaleItem,
  type SaleItemPriceFallback,
  type SaleItemZeroPriceApproval,
} from '../domain/sale-item.entity';
import { toSaleLinePetView } from '../../customer-pets/domain/customer-pet-sale-line';
import {
  bulkLineSnapshot,
  bulkLineView,
  lineStockDisplay,
  scaledLineCents,
  stockQuantityOf,
} from '../../products/domain/bulk-line';
import type {
  PetSpecies,
  PetStatus,
} from '../../customer-pets/domain/customer-pet.types';
import type { ShippingAddressSnapshot } from '../domain/shipping-address-snapshot';
import {
  shippingAddressColumns,
  hydrateShippingAddress,
  liveShippingAddressSourceSelect,
  toSaleShippingAddressView,
} from './shipping-address-snapshot.mapper';
import { Prisma, type ShipmentStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import {
  BusinessRuleViolationError,
  EntityNotFoundError,
} from '../../shared/domain/domain-error';
import type {
  SalesListBaseFilter,
  SalesListExtendedFilter,
} from '../dto/sales-list-filter.types';
import { ListSalesShipmentStatus } from '../dto/list-sales-query.dto';
import { toStaffSaleHoldView } from '../domain/sale-hold';
import {
  destinationColumns,
  historyDestination,
} from '../domain/refund-destination';
import { paymentDueAtFor } from '../domain/payment-reminder';
import { readPaymentDeadlineHours } from '../../chatbot-requests/infrastructure/chatbot-sla-policy';
import {
  loadOrderDetailFacts,
  toOrderDetailView,
  toOrderListFacts,
  type OrderDetailView,
} from '../orders/pos-order-read';
import { SHIPMENT_EVENT_SELECT } from '../orders/shipments/shipment-select';
import { SHIPMENT_STATUS_FILTER } from '../orders/shipments/shipment-view';

type SaleDeliveryMethodColumn = 'CARRIER' | 'OWN_ROUTE' | 'STORE_PICKUP';

/**
 * Customer summary joined on every draft response read (single draft and
 * `GET /sales/drafts` list) — one constant so both shapes cannot drift.
 */
const DRAFT_CUSTOMER_SUMMARY_INCLUDE = {
  // bot-sale-cancel / T4 (S11, doc 74 §7) — + the store credit balance.
  select: {
    id: true,
    firstName: true,
    lastName: true,
    storeCreditBalanceCents: true,
  },
} as const;

/**
 * linked-customers / T13b (S6, doc 76 §9.7 «Lectura») — the `customer`
 * block plus `linkedStoreCredit` when the reader answered one for it
 * (sharedStoreCredit on + real group); otherwise the block unchanged (key
 * absent). Spread from a variable so the port types stay as they are.
 */
export function withLinkedStoreCredit<T extends { id: string } | null>(
  customer: T,
  blocks: ReadonlyMap<string, LinkedStoreCreditBlock>,
): T {
  if (!customer) return customer;
  const linkedStoreCredit = blocks.get(customer.id);
  if (!linkedStoreCredit) return customer;
  const extra = { linkedStoreCredit };
  return { ...customer, ...extra };
}

/**
 * `customer` / `shippingAddress` summaries of a draft response, from a sale
 * row loaded with `customer: DRAFT_CUSTOMER_SUMMARY_INCLUDE` and the
 * shipping snapshot columns. `null` when there is no customer / no snapshot.
 */
function toDraftSummaries(row: {
  customer: {
    id: string;
    firstName: string;
    lastName: string | null;
    storeCreditBalanceCents?: number;
  } | null;
  shippingAddressId: string | null;
  shippingStreet: string | null;
  shippingExteriorNumber: string | null;
  shippingInteriorNumber: string | null;
  shippingZipCode: string | null;
  shippingNeighborhood: string | null;
  shippingMunicipality: string | null;
  shippingCity: string | null;
  shippingState: string | null;
}): Pick<DraftSaleResponse, 'customer' | 'shippingAddress'> {
  return {
    customer: row.customer
      ? {
          id: row.customer.id,
          firstName: row.customer.firstName,
          lastName: row.customer.lastName,
          storeCreditBalanceCents: row.customer.storeCreditBalanceCents ?? 0,
        }
      : null,
    shippingAddress:
      row.shippingStreet != null
        ? {
            id: row.shippingAddressId,
            street: row.shippingStreet,
            exteriorNumber: row.shippingExteriorNumber,
            interiorNumber: row.shippingInteriorNumber,
            zipCode: row.shippingZipCode,
            neighborhood: row.shippingNeighborhood,
            municipality: row.shippingMunicipality,
            city: row.shippingCity,
            state: row.shippingState,
          }
        : null,
  };
}

function extractLegacyReference(metadataJson: unknown): string | null {
  if (!metadataJson || typeof metadataJson !== 'object') {
    return null;
  }

  const candidate = (metadataJson as { reference?: unknown }).reference;
  return typeof candidate === 'string' && candidate.length > 0
    ? candidate
    : null;
}

/**
 * Custom Payment Methods (custom-payment-methods / WU2 — D5/D10):
 * sibling to `extractLegacyReference` that reads the dedicated
 * `metadataJson.catalog` snapshot. Returns `null` for legacy rows that
 * lack the `catalog` key (the persistence layer writes the snapshot
 * under a dedicated top-level key precisely so it cannot collide with
 * `.reference` (legacy) or `.origin` (bot reviewer path)). The
 * `subtitle` field is OPTIONAL — omitted when null on the write side
 * (D5) and tolerant of undefined / null on the read side. The
 * `paymentMethodId` is an opaque reference (no live FK, no backfill).
 */
function extractCatalogSnapshot(
  metadataJson: unknown,
): { paymentMethodId: string; name: string; subtitle: string | null } | null {
  if (!metadataJson || typeof metadataJson !== 'object') {
    return null;
  }
  const catalog = (metadataJson as { catalog?: unknown }).catalog;
  if (!catalog || typeof catalog !== 'object') {
    return null;
  }
  const paymentMethodId = (catalog as { paymentMethodId?: unknown })
    .paymentMethodId;
  const name = (catalog as { name?: unknown }).name;
  if (typeof paymentMethodId !== 'string' || typeof name !== 'string') {
    return null;
  }
  const rawSubtitle = (catalog as { subtitle?: unknown }).subtitle;
  const subtitle =
    typeof rawSubtitle === 'string' && rawSubtitle.length > 0
      ? rawSubtitle
      : null;
  return { paymentMethodId, name, subtitle };
}

/**
 * customer-pets / T3 — every aggregate load joins the pet's CURRENT status
 * (contract §4.1: the snapshot status would always read ACTIVE). The join is by
 * the line's own FK, so it cannot cross tenants.
 */
const ITEMS_WITH_PET_STATUS = {
  include: {
    pet: { select: { status: true } },
    // pos-sale-ux-fixes / S4 — the fallback marker's list names, joined by
    // the line's own FKs (global lists carry no tenant).
    priceFallbackRequestedList: { select: { name: true } },
    priceFallbackUsedList: { select: { name: true } },
  },
} as const;

/**
 * pos-manager-approval / T2 (S4) — veto rows of a draft read with who / why /
 * when and the promotion title + type (one relation load per level, no N+1).
 * `where: { tenantId }` because nested includes are not tenant-scoped (see
 * findById). Oldest first so `excludedPromotions` keeps the removal order.
 */
function promotionVetoesWithDetail(tenantId: string) {
  return {
    select: {
      promotionId: true,
      reason: true,
      createdAt: true,
      excludedBy: { select: { id: true, name: true } },
      promotion: { select: { title: true, type: true } },
    },
    where: { tenantId },
    orderBy: { createdAt: 'asc' as const },
  };
}

interface PromotionVetoDetailRow {
  promotionId: string;
  reason?: string | null;
  createdAt?: Date | null;
  excludedBy?: { id: string; name: string } | null;
  promotion?: { title: string; type: string } | null;
}

/** pos-manager-approval / T2 — veto rows → entity exclusion details. */
function promotionExclusionsOf(
  rows: ReadonlyArray<PromotionVetoDetailRow> | null | undefined,
): PromotionExclusion[] {
  return (rows ?? []).map((row) => ({
    promotionId: row.promotionId,
    title: row.promotion?.title ?? null,
    scope: row.promotion
      ? row.promotion.type === 'ORDER_DISCOUNT'
        ? 'ORDER'
        : 'LINE'
      : null,
    excludedBy: row.excludedBy
      ? { id: row.excludedBy.id, name: row.excludedBy.name }
      : null,
    reason: row.reason ?? null,
    excludedAt: row.createdAt ?? null,
  }));
}

/**
 * pos-sale-ux-fixes / S4 — the fallback marker of a loaded line. Null unless
 * both lists still exist (SetNull on delete leaves a partial marker, which
 * reads as "no marker").
 */
function priceFallbackOf(item: {
  priceFallbackRequestedListId?: string | null;
  priceFallbackUsedListId?: string | null;
  priceFallbackRequestedList?: { name: string } | null;
  priceFallbackUsedList?: { name: string } | null;
}): SaleItemPriceFallback | null {
  if (
    !item.priceFallbackRequestedListId ||
    !item.priceFallbackUsedListId ||
    !item.priceFallbackRequestedList ||
    !item.priceFallbackUsedList
  ) {
    return null;
  }
  return {
    requestedPriceListId: item.priceFallbackRequestedListId,
    requestedPriceListName: item.priceFallbackRequestedList.name,
    usedPriceListId: item.priceFallbackUsedListId,
    usedPriceListName: item.priceFallbackUsedList.name,
  };
}

/** pos-sale-ux-fixes / S4 — the marker's write columns. */
function priceFallbackWriteColumns(item: SaleItem) {
  const fallback = item.priceFallback;
  return {
    priceFallbackRequestedListId: fallback?.requestedPriceListId ?? null,
    priceFallbackUsedListId: fallback?.usedPriceListId ?? null,
  };
}

/**
 * zero-price-lines / T2 — the $0.00 approval flag of a loaded line. Null
 * unless kind and approver id are both present (a partial row reads as «no
 * approval»).
 */
export function zeroPriceApprovalOf(item: {
  zeroPriceKind?: 'GIFT' | 'UNPRICED_APPROVED' | null;
  zeroPriceApproverUserId?: string | null;
  zeroPriceApproverName?: string | null;
  zeroPriceReason?: string | null;
}): SaleItemZeroPriceApproval | null {
  if (!item.zeroPriceKind || !item.zeroPriceApproverUserId) return null;
  return {
    kind: item.zeroPriceKind === 'GIFT' ? 'gift' : 'unpriced_approved',
    approverUserId: item.zeroPriceApproverUserId,
    approverName: item.zeroPriceApproverName ?? '',
    reason: item.zeroPriceReason ?? null,
  };
}

/** zero-price-lines / T2 — the flag's write columns. */
function zeroPriceWriteColumns(item: SaleItem) {
  const approval = item.zeroPriceApproval;
  return {
    zeroPriceKind: approval
      ? approval.kind === 'gift'
        ? ('GIFT' as const)
        : ('UNPRICED_APPROVED' as const)
      : null,
    zeroPriceApproverUserId: approval?.approverUserId ?? null,
    zeroPriceApproverName: approval?.approverName ?? null,
    zeroPriceReason: approval?.reason ?? null,
  };
}

/**
 * bulk-selling / T2 — the bulk columns of a loaded line, as
 * `SaleItem.fromPersistence` takes them (missing on legacy selects → an
 * ordinary scale-1 line).
 */
const bulkColumnsOf = bulkLineSnapshot;

/** bulk-selling / T2 — the bulk write columns of a line. */
function bulkWriteColumns(item: SaleItem) {
  // Plain line snapshots (older callers) read as an ordinary scale-1 line.
  const bulk = bulkLineSnapshot(
    (item as Partial<SaleItem>).bulkColumns ?? null,
  );
  return {
    quantityScale: bulk.quantityScale,
    quantityUnit: bulk.quantityUnit,
    presentationId: bulk.presentationId,
    presentationName: bulk.presentationName,
    presentationBaseQuantity: bulk.presentationBaseQuantity,
    requestedAmountCents: bulk.requestedAmountCents,
  };
}

/** The pet columns of a loaded line, as `SaleItem.fromPersistence` takes them. */
function petColumnsOf(item: {
  petId?: string | null;
  petNameSnapshot?: string | null;
  petSpeciesSnapshot?: PetSpecies | null;
  pet?: { status: PetStatus } | null;
}) {
  return {
    petId: item.petId ?? null,
    petNameSnapshot: item.petNameSnapshot ?? null,
    petSpeciesSnapshot: item.petSpeciesSnapshot ?? null,
    petStatus: item.pet?.status ?? null,
  };
}

/** WU6 — raw persisted SaleItem row: exactly the save-projection columns
 * (audit-only `createdAt`/`updatedAt` excluded), from the Prisma payload. */
type PrismaSaleItemRow = Prisma.SaleItemGetPayload<{
  select: {
    id: true;
    saleId: true;
    productId: true;
    variantId: true;
    productName: true;
    variantName: true;
    imageUrl: true;
    quantity: true;
    unitPriceCents: true;
    unitPriceCurrency: true;
    originalPriceCents: true;
    priceSource: true;
    appliedPriceListId: true;
    customPriceCents: true;
    discountType: true;
    discountValue: true;
    discountAmountCents: true;
    rewardDiscountPercent: true;
    rewardKind: true;
    prePriceCentsBeforeDiscount: true;
    discountTitle: true;
    discountedAt: true;
    promotionId: true;
    priceFallbackRequestedListId: true;
    priceFallbackUsedListId: true;
    zeroPriceKind: true;
    zeroPriceApproverUserId: true;
    zeroPriceApproverName: true;
    zeroPriceReason: true;
    quantityScale: true;
    quantityUnit: true;
    presentationId: true;
    presentationName: true;
    presentationBaseQuantity: true;
    requestedAmountCents: true;
    tenantId: true;
  };
}>;

/** WU6 — normalized persisted snapshot: the incoming projection's column
 * schema with dates canonicalized to ISO strings on both sides. */
type PersistedItemSnapshot = Omit<PrismaSaleItemRow, 'discountedAt'> & {
  discountedAt: string | null;
};

/**
 * pending-refund-obligations / prf-2 — Prisma persists the refund tender
 * method as the uppercase `SalePaymentMethod` enum, while the domain port
 * speaks the lowercase `SaleRefundMethod` union (see
 * `PersistedSaleRefundRecord.method`). The switch is exhaustive over the
 * persisted values and fails loudly on an unmapped enum instead of
 * leaking an unchecked string onto the wire.
 */
function toDomainRefundMethod(method: string): SaleRefundMethod {
  switch (method) {
    case 'CASH':
      return 'cash';
    case 'CARD_CREDIT':
      return 'card_credit';
    case 'CARD_DEBIT':
      return 'card_debit';
    case 'TRANSFER':
      return 'transfer';
    case 'VOUCHER':
      return 'voucher';
    case 'OTHER':
      return 'other';
    case 'CREDIT':
      return 'credit';
    case 'STORE_CREDIT':
      return 'store_credit';
    default:
      throw new BusinessRuleViolationError(
        'UNSUPPORTED_SALE_REFUND_METHOD',
        'UNSUPPORTED_SALE_REFUND_METHOD',
      );
  }
}

/** rfs-2 correction — stale-IN_FLIGHT settlement lease: long enough that a
 * live request keeps its slot, short enough that a crashed acquire self-heals. */
const SETTLEMENT_LEASE_TTL_MS = 5 * 60 * 1000;

/** Operation discriminator stored on every `sale_idempotency` slot. */
type IdempotencyOperation =
  | 'sale_charge'
  | 'sale_payment'
  | 'sale_cancel'
  // bot-sale-cancel / T1 (S2) — the bot's optional cancel key (in-tx slot).
  | 'bot_sale_cancel'
  | 'sale_hold_expire'
  | 'bot_sale_register'
  | 'sale_refund_settlement'
  | 'customer_collection'
  | 'sale_handover'
  // pos-orders-shipping / T4 — label purchase; its slots are owned by the
  // shipment store (`PrismaShipmentStore`, same conflict-safe protocol).
  | 'shipment_purchase';

/** Externally consumed acquire outcome shared by every public acquire method. */
type IdempotencyAcquireOutcome =
  | { kind: 'acquired'; token: string }
  | { kind: 'replay'; payload: unknown }
  | { kind: 'conflict' }
  | { kind: 'in_flight' };

/**
 * reserved-stock / T1 (S3) — per-line reader of the units a sale still holds
 * (`SALE_RESERVE` minus `SALE_RELEASE`). An AT_SALE sale never reserves: no
 * query, always 0. Lines of the same product/variant share the hold in line
 * order, each capped at its own quantity.
 */
async function loadSaleLineHolds(
  tenantPrisma: TenantPrismaService,
  tenantId: string,
  saleId: string,
  stockMode: 'AT_SALE' | 'AT_DELIVERY',
): Promise<
  (productId: string, variantId: string | null, quantity: number) => number
> {
  if (stockMode !== 'AT_DELIVERY') return () => 0;
  const rows = await tenantPrisma.getClient().stockMovement.groupBy({
    by: ['productId', 'variantId'],
    where: {
      tenantId,
      groupType: 'SALE',
      groupId: saleId,
      type: { in: ['SALE_RESERVE', 'SALE_RELEASE'] },
    },
    _sum: { delta: true },
  });
  const remaining = new Map<string, number>();
  for (const row of rows) {
    remaining.set(
      `${row.productId}:${row.variantId ?? ''}`,
      Math.max(-(row._sum.delta ?? 0), 0),
    );
  }
  return (productId, variantId, quantity) => {
    const key = `${productId}:${variantId ?? ''}`;
    const held = Math.min(remaining.get(key) ?? 0, quantity);
    if (held > 0) remaining.set(key, (remaining.get(key) ?? 0) - held);
    return held;
  };
}

/**
 * reserved-stock / T2 (S7) — per-line shortage of a deferred sale (units it
 * lost to a manager-approved sale), from `sale_stock_shortages` (one row per
 * product/variant). Lines of one product/variant share it from the LAST line
 * backwards (the hold fills them from the first line forwards, see
 * `loadSaleLineHolds`), each capped at its own quantity. Only AT_DELIVERY
 * sales can have one: AT_SALE answers zeros without a query.
 */
async function loadSaleLineShortages(
  tenantPrisma: TenantPrismaService,
  tenantId: string,
  saleId: string,
  stockMode: 'AT_SALE' | 'AT_DELIVERY',
  lines: ReadonlyArray<{
    productId: string;
    variantId: string | null;
    quantity: number;
  }>,
): Promise<number[]> {
  const result = lines.map(() => 0);
  if (stockMode !== 'AT_DELIVERY') return result;
  const rows = await tenantPrisma.getClient().saleStockShortage.findMany({
    where: { tenantId, saleId },
    select: { productId: true, variantId: true, quantity: true },
  });
  if (rows.length === 0) return result;
  const remaining = new Map<string, number>();
  for (const row of rows) {
    remaining.set(`${row.productId}:${row.variantId ?? ''}`, row.quantity);
  }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    const key = `${line.productId}:${line.variantId ?? ''}`;
    const missing = Math.min(remaining.get(key) ?? 0, line.quantity);
    if (missing <= 0) continue;
    result[index] = missing;
    remaining.set(key, (remaining.get(key) ?? 0) - missing);
  }
  return result;
}

/** reserved-stock / T2 (S7) — list row flag (older row doubles lack the key). */
function rowHasStockShortage(row: { stockShortages?: unknown[] }): boolean {
  return (row.stockShortages ?? []).length > 0;
}

@Injectable()
export class PrismaSaleRepository implements ISaleRepository {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    // linked-customers / T13b (doc 76 §9.7) — `customer.linkedStoreCredit`
    // of the draft reads and the sale detail. Global SharedMoneyModule;
    // absent (direct constructors) = no key.
    @Optional()
    private readonly linkedStoreCredit?: LinkedStoreCreditReader,
  ) {}

  /**
   * linked-customers / T13b — `linkedStoreCredit` of the given customers of
   * the session sucursal, ONE batched read through the session client (a
   * transaction sees its own writes). Empty without customers or reader.
   */
  private async linkedStoreCreditOf(
    customerIds: ReadonlyArray<string | null | undefined>,
  ): Promise<Map<string, LinkedStoreCreditBlock>> {
    const ids = [
      ...new Set(customerIds.filter((id): id is string => Boolean(id))),
    ];
    if (!this.linkedStoreCredit || ids.length === 0) return new Map();
    return this.linkedStoreCredit.readMany(
      this.requireTenantId(),
      ids,
      this.tenantPrisma.getClient(),
    );
  }

  /**
   * linked-customers §9.7 — resolves `{ tenantId, branchName }` for the
   * payments whose store credit came from ANOTHER sucursal (the column is
   * only set on cross-branch parts; a row marked with the sale's own tenant
   * is treated as own-branch). One `tenant.findMany` by explicit ids, none
   * when there is no cross-branch part. Only the branch name is exposed.
   */
  private async storeCreditSourcesOf(
    saleTenantId: string,
    payments: ReadonlyArray<{ storeCreditSourceTenantId: string | null }>,
  ): Promise<
    (
      sourceTenantId: string | null,
    ) => { tenantId: string; branchName: string } | null
  > {
    const isCross = (id: string | null): id is string =>
      Boolean(id) && id !== saleTenantId;
    const ids = [
      ...new Set(
        payments
          .map((payment) => payment.storeCreditSourceTenantId)
          .filter(isCross),
      ),
    ];
    const names = new Map<string, string>();
    if (ids.length > 0) {
      const tenants = await this.tenantPrisma.getClient().tenant.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true },
      });
      for (const tenant of tenants) names.set(tenant.id, tenant.name);
    }
    return (sourceTenantId) =>
      isCross(sourceTenantId)
        ? {
            tenantId: sourceTenantId,
            branchName: names.get(sourceTenantId) ?? '',
          }
        : null;
  }

  private requireTenantId(): string {
    const tenantId = this.tenantPrisma.getTenantId();
    if (!tenantId) {
      throw new BusinessRuleViolationError(
        'TENANT_CONTEXT_REQUIRED',
        'TENANT_CONTEXT_REQUIRED',
      );
    }
    return tenantId;
  }

  private failSettlement(
    code: string,
    details?: Record<string, unknown>,
  ): never {
    throw new BusinessRuleViolationError(code, code, details);
  }

  /**
   * customer-pets / T3 — locks (`FOR SHARE`) the pet rows the lines point to
   * and returns the ids that still exist. Callers run it BEFORE touching the
   * sale's lines, so it never waits on a pet DELETE (which locks the pet
   * `FOR UPDATE` and then scrubs `sale_items`) while holding line locks: a
   * concurrent erase either finished first (the pet is gone and its lines are
   * written without pet) or waits for this transaction. The order for writes
   * of an existing sale is: sales row FOR UPDATE → pets FOR SHARE (id order) →
   * sale_items rows. The charge reaches this point after its stock locks (a
   * pet erase / customer DELETE never takes stock locks, so that cannot
   * cycle); the bot checkout creates the sale after its customer → pets locks.
   */
  private async lockLivePetIds(
    items: readonly SaleItem[],
    tenantId: string,
  ): Promise<ReadonlySet<string>> {
    const petIds = [
      ...new Set(
        items.flatMap((item) => (item.petId !== null ? [item.petId] : [])),
      ),
    ].sort();
    if (petIds.length === 0) return new Set();
    const rows = await this.tenantPrisma
      .getClient()
      .$queryRaw<
        Array<{ id: string }>
      >(Prisma.sql`SELECT id FROM customer_pets WHERE id IN (${Prisma.join(petIds)}) AND "tenantId" = ${tenantId} ORDER BY id FOR SHARE`);
    return new Set(rows.map((row) => row.id));
  }

  /**
   * The three pet columns of a line. A line whose pet row vanished since it
   * was loaded (erased in between) is written without pet AND without snapshot,
   * exactly like the erasure scrub (contract §6).
   */
  private petWriteColumns(item: SaleItem, livePets: ReadonlySet<string>) {
    if (item.petId !== null && !livePets.has(item.petId)) {
      return { petId: null, petNameSnapshot: null, petSpeciesSnapshot: null };
    }
    return {
      petId: item.petId,
      petNameSnapshot: item.petNameSnapshot,
      petSpeciesSnapshot: item.petSpeciesSnapshot,
    };
  }

  private toWriteRow(
    item: SaleItem,
    saleId: string,
    tenantId: string,
    livePets: ReadonlySet<string> = new Set(),
  ): Prisma.SaleItemCreateManyInput {
    return {
      id: item.id,
      saleId,
      productId: item.productId,
      variantId: item.variantId,
      productName: item.productName,
      variantName: item.variantName,
      imageUrl: item.imageUrl,
      quantity: item.quantity,
      unitPriceCents: item.unitPriceCents,
      unitPriceCurrency: item.unitPriceCurrency,
      originalPriceCents: item.originalPriceCents,
      priceSource:
        item.priceSource === 'default'
          ? 'DEFAULT'
          : item.priceSource === 'price_list'
            ? 'PRICE_LIST'
            : 'CUSTOM',
      appliedPriceListId: item.appliedPriceListId,
      customPriceCents: item.customPriceCents,
      discountType: item.discountType,
      discountValue: item.discountValue,
      discountAmountCents: item.discountAmountCents,
      rewardDiscountPercent: item.rewardDiscountPercent,
      rewardKind:
        item.rewardKind === 'buy_x_get_y'
          ? 'BUY_X_GET_Y'
          : item.rewardKind === 'advanced'
            ? 'ADVANCED'
            : null,
      prePriceCentsBeforeDiscount: item.prePriceCentsBeforeDiscount,
      discountTitle: item.discountTitle,
      discountedAt: item.discountedAt,
      promotionId: item.promotionId,
      ...this.petWriteColumns(item, livePets),
      ...priceFallbackWriteColumns(item),
      ...zeroPriceWriteColumns(item),
      ...bulkWriteColumns(item),
      tenantId,
    };
  }

  private toPersistedRow(row: PrismaSaleItemRow): PersistedItemSnapshot {
    return {
      ...row,
      discountedAt:
        row.discountedAt instanceof Date
          ? row.discountedAt.toISOString()
          : row.discountedAt,
    };
  }

  // WU6 — pure normalized comparison; WU7 wires it into writeImpl.
  private snapshotItemsEqual(
    incoming: readonly SaleItem[],
    persisted: readonly PrismaSaleItemRow[],
    saleId: string,
    tenantId: string,
  ): boolean {
    const persistedRows = persisted.map((row) => this.toPersistedRow(row));

    if (incoming.length !== persistedRows.length) {
      return false;
    }

    const incomingIds = new Set(incoming.map((item) => item.id));
    if (incomingIds.size !== incoming.length) {
      return false;
    }

    const persistedById = new Map(
      persistedRows.map((row) => [row.id, row] as const),
    );
    if (persistedById.size !== persistedRows.length) {
      return false;
    }

    // Every mapped column, derived from the normalized row itself (no
    // duplicated projection field list).
    const columns = Object.keys(
      persistedRows[0] ?? {},
    ) as (keyof PersistedItemSnapshot)[];

    const canonicalValue = (
      value: string | number | boolean | Date | null | undefined,
    ): string | number | boolean | null =>
      value instanceof Date ? value.toISOString() : (value ?? null);

    for (const item of incoming) {
      const incomingRow = this.toWriteRow(item, saleId, tenantId);
      const persistedRow = persistedById.get(item.id);
      if (!persistedRow) {
        return false;
      }
      for (const column of columns) {
        if (
          canonicalValue(incomingRow[column]) !==
          canonicalValue(persistedRow[column])
        ) {
          return false;
        }
      }
    }

    return true;
  }

  private async writeImpl(
    sale: Sale,
    intent: 'DRAFT' | 'GENERIC',
  ): Promise<Sale> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    // R3-tenant-scope — name the tenant explicitly (raw tx client).
    const existing = await prisma.sale.findUnique({
      where: { id: sale.id, tenantId },
      select: { id: true, status: true },
    });

    if (intent === 'DRAFT') {
      if (!existing) {
        throw new EntityNotFoundError('Sale', sale.id);
      }
      if (existing.status !== 'DRAFT' || sale.status !== 'DRAFT') {
        throw new BusinessRuleViolationError(
          'SALE_NOT_DRAFT',
          'SALE_NOT_DRAFT',
        );
      }
    } else if (
      existing &&
      existing.status !== 'DRAFT' &&
      sale.status === 'DRAFT'
    ) {
      throw new BusinessRuleViolationError('SALE_NOT_DRAFT', 'SALE_NOT_DRAFT');
    }

    // WU7 — snapshot compare for a GENERIC overwrite of an existing
    // non-DRAFT sale. Separate read from the WU5 status load; skipped
    // for a missing row (creation preserved) and a DRAFT row (the
    // intent gate already accepted). On mismatch, reject before any
    // write or promotion-junction reconciliation. The explicit `select`
    // keeps the projected row to the compared columns only.
    if (intent === 'GENERIC' && existing && existing.status !== 'DRAFT') {
      const persistedItems = await prisma.saleItem.findMany({
        where: { saleId: sale.id, tenantId },
        select: {
          id: true,
          saleId: true,
          productId: true,
          variantId: true,
          productName: true,
          variantName: true,
          imageUrl: true,
          quantity: true,
          unitPriceCents: true,
          unitPriceCurrency: true,
          originalPriceCents: true,
          priceSource: true,
          appliedPriceListId: true,
          customPriceCents: true,
          discountType: true,
          discountValue: true,
          discountAmountCents: true,
          rewardDiscountPercent: true,
          rewardKind: true,
          prePriceCentsBeforeDiscount: true,
          discountTitle: true,
          discountedAt: true,
          promotionId: true,
          priceFallbackRequestedListId: true,
          priceFallbackUsedListId: true,
          zeroPriceKind: true,
          zeroPriceApproverUserId: true,
          zeroPriceApproverName: true,
          zeroPriceReason: true,
          quantityScale: true,
          quantityUnit: true,
          presentationId: true,
          presentationName: true,
          presentationBaseQuantity: true,
          requestedAmountCents: true,
          tenantId: true,
        },
      });
      if (
        Array.isArray(persistedItems) &&
        !this.snapshotItemsEqual(sale.items, persistedItems, sale.id, tenantId)
      ) {
        throw new BusinessRuleViolationError(
          'SALE_NOT_DRAFT',
          'SALE_NOT_DRAFT',
        );
      }
    }

    // customer-pets / T3 — sales row, then pets (FOR SHARE), then lines; see
    // `lockLivePetIds`. `save` and the charge already hold the row; a draft
    // write takes it here when a pet is involved on EITHER side: the new lines
    // carry one, or the persisted lines do (removing or clearing the last pet
    // line deletes a row a customer DELETE / pet erase cascade would update).
    // The persisted side is read from the database, not the aggregate: `Sale`
    // keeps no copy of its loaded lines (they are mutated / dropped in place).
    // Drafts that never had a pet stay lock-free.
    if (
      existing &&
      (sale.items.some((item) => item.petId !== null) ||
        (await this.persistedLinesHavePet(sale.id, tenantId)))
    ) {
      await this.lockSaleRow(sale.id, tenantId);
    }
    const livePets = await this.lockLivePetIds(sale.items, tenantId);

    // Delete existing items only after the snapshot compare (we recreate
    // them from domain state); tenantId keeps this destructive write
    // inside the tenant.
    await prisma.saleItem.deleteMany({
      where: { saleId: sale.id, tenantId },
    });

    // Create or update sale
    const saleData = {
      status: sale.status,
      channel: sale.channel,
      register: sale.register,
      deliveryStatus: sale.deliveryStatus,
      customerId: sale.customerId,
      shippingAddressId: sale.shippingAddressId,
      // Confirmed/canceled snapshots are immutable, including generic metadata saves.
      ...(!existing || existing.status === 'DRAFT'
        ? shippingAddressColumns(sale.shippingAddressSnapshot)
        : {}),
      sellerUserId: sale.sellerUserId,
      dueDate: sale.dueDate,
      confirmedAt: sale.confirmedAt,
      folio: sale.folio,
      // WU1 — sale-level price list binding + explicit-set discriminator.
      globalPriceListId: sale.globalPriceListId,
      priceListExplicitlySet: sale.priceListExplicitlySet,
    };

    if (!existing) {
      // Create new sale
      await prisma.sale.create({
        data: {
          id: sale.id,
          userId: sale.userId,
          tenantId,
          ...saleData,
        } as Prisma.SaleUncheckedCreateInput,
      });
    } else {
      // Update existing sale
      await prisma.sale.update({
        where: { id: sale.id, tenantId },
        data: saleData,
      });
    }

    // Create items
    if (sale.items.length > 0) {
      await prisma.saleItem.createMany({
        data: sale.items.map((i) =>
          this.toWriteRow(i, sale.id, tenantId, livePets),
        ),
      });
    } else {
      // Explicitly handle empty items (for clearItems case)
      await prisma.saleItem.createMany({ data: [] });
    }

    // ---- Unit 3 — promotion persistence (veto + applied-order-promo) ----
    // pos-manager-approval / T2 (S4) — veto rows are reconciled by DIFF, not
    // delete-then-recreate: rows no longer vetoed are deleted, new ones are
    // inserted (skipDuplicates on the (saleId, promotionId) unique), and the
    // existing ones are left untouched so the actor / reason / createdAt of
    // an exclusion survive every later save (recompute, customer change…).
    await prisma.salePromotionVeto.deleteMany({
      where: {
        saleId: sale.id,
        tenantId,
        promotionId: { notIn: [...sale.vetoedPromotionIds] },
      },
    });
    if (sale.vetoedPromotionIds.length > 0) {
      await prisma.salePromotionVeto.createMany({
        data: sale.promotionExclusions.map((exclusion) => ({
          saleId: sale.id,
          promotionId: exclusion.promotionId,
          tenantId,
          excludedByUserId: exclusion.excludedBy?.id ?? null,
          reason: exclusion.reason,
          ...(exclusion.excludedAt ? { createdAt: exclusion.excludedAt } : {}),
        })),
        skipDuplicates: true,
      });
    }

    // ---- Unit 6 close-out — MANUAL opt-in persistence ----
    // Mirrors the veto block EXACTLY (delete-then-createMany) so the
    // `optedInManualPromotionIds` set survives a save→findById reload.
    // Without this, every read mapper returns [] and a subsequent recompute
    // (e.g. from addItem) drops the manual line discount.
    await prisma.salePromotionOptIn.deleteMany({
      where: { saleId: sale.id, tenantId },
    });
    if (sale.optedInManualPromotionIds.length > 0) {
      await prisma.salePromotionOptIn.createMany({
        data: sale.optedInManualPromotionIds.map((promotionId) => ({
          saleId: sale.id,
          promotionId,
          tenantId,
        })),
      });
    }

    // Applied order promotion: upsert on (saleId) when set, delete when cleared.
    // The schema's `@@unique([saleId])` enforces one row per sale.
    if (sale.appliedOrderPromotion) {
      const snap = sale.appliedOrderPromotion;
      await prisma.salePromotionApplied.upsert({
        where: { saleId: sale.id },
        create: {
          saleId: sale.id,
          tenantId,
          promotionId: snap.promotionId,
          discountType: snap.discountType,
          discountValue: snap.discountValue,
          discountAmountCents: snap.discountAmountCents,
          discountTitle: snap.discountTitle,
        },
        update: {
          promotionId: snap.promotionId,
          discountType: snap.discountType,
          discountValue: snap.discountValue,
          discountAmountCents: snap.discountAmountCents,
          discountTitle: snap.discountTitle,
        },
      });
    } else {
      await prisma.salePromotionApplied.deleteMany({
        where: { saleId: sale.id, tenantId },
      });
    }

    // Reload and return inside the same transaction and ambient CLS client.
    return (await this.findById(sale.id))!;
  }

  async save(sale: Sale): Promise<Sale> {
    // R3-TOCTOU correction — the GENERIC write path reads-then-writes
    // (status gate, snapshot compare, delete-then-recreate), so it must
    // run inside the CLS-propagated transaction facility with the parent
    // sale row locked FIRST. Without the tenant-qualified `FOR UPDATE`, a
    // concurrent save could pass the status/snapshot gates and interleave
    // destructive writes (lost update). `saveDraftItems` (DRAFT intent)
    // joins the ambient transaction but stays lock-free by design.
    //
    // R3-tenant-scope — a persisted aggregate (carries createdAt) whose row
    // was not locked for this tenant is foreign/gone: fail as not found
    // BEFORE writeImpl. New Sale.create() aggregates (no createdAt) create.
    return this.tenantPrisma.runInTransaction(async () => {
      const prisma = this.tenantPrisma.getClient();
      const tenantId = this.requireTenantId();
      const lockedRows = await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id
        FROM sales
        WHERE id = ${sale.id} AND "tenantId" = ${tenantId}
        FOR UPDATE
      `;
      if (sale.createdAt !== undefined && lockedRows.length === 0) {
        throw new EntityNotFoundError('Sale', sale.id);
      }
      return this.writeImpl(sale, 'GENERIC');
    });
  }

  async saveDraftItems(sale: Sale): Promise<Sale> {
    return this.tenantPrisma.runInTransaction(() =>
      this.writeImpl(sale, 'DRAFT'),
    );
  }

  async findById(id: string): Promise<Sale | null> {
    const prisma = this.tenantPrisma.getClient();
    // Explicit tenantId on the nested promotion-junction includes.
    // createTenantScopedPrisma only injects tenantId at the TOP-LEVEL
    // `where` / `data` and never recurses into nested `include` clauses
    // (see src/shared/prisma/tenant-prisma.factory.ts), and
    // SalePromotionOptIn / Veto / Applied are intentionally NOT in
    // TENANT_SCOPED_MODELS — so the include must filter EXPLICITLY to
    // match save's tenant-scoped deleteMany (mirrors the project
    // convention used by price-lists.service.ts for non-allowlisted
    // nested relations). Without this, a row from a different tenant
    // leaks into `optedInManualPromotionIds` and the engine auto-applies
    // a MANUAL promo with zero legitimate opt-in.
    const tenantId = this.requireTenantId();
    const saleData = await prisma.sale.findUnique({
      where: { id },
      include: {
        items: ITEMS_WITH_PET_STATUS,
        shippingAddress: { select: { id: true } },
        // Unit 3 — W2: load veto set + applied order-promo so the engine can
        // exclude vetoed promotions and the draft preview can show the order
        // discount. Item-level promotionId flows through `items`.
        promotionVetoes: promotionVetoesWithDetail(tenantId),
        // Unit 6 close-out: load MANUAL opt-in set so a reload preserves the
        // seller's opt-in across draft mutations (addItem, assignCustomer,
        // etc.). Without this, a recompute drops the manual line discount.
        promotionOptIns: {
          select: { promotionId: true },
          where: { tenantId },
        },
        appliedPromotion: { where: { tenantId } },
        // quotation-sale-conversion / T1 — provenance link (S7).
        sourceQuotation: { select: { id: true, folio: true } },
      },
    });

    if (!saleData) return null;

    const persistedSale = saleData as any;

    return Sale.fromPersistence({
      id: persistedSale.id,
      userId: persistedSale.userId,
      status: persistedSale.status as SaleStatus,
      channel: persistedSale.channel as 'POS' | 'ONLINE',
      register: persistedSale.register,
      deliveryStatus: persistedSale.deliveryStatus as
        | 'PENDING'
        | 'DELIVERED'
        | 'NOT_APPLICABLE',
      customerId: persistedSale.customerId,
      shippingAddressId: persistedSale.shippingAddressId,
      sellerUserId: persistedSale.sellerUserId,
      dueDate: persistedSale.dueDate,
      confirmedAt: persistedSale.confirmedAt,
      folio: persistedSale.folio,
      shippingAddressSnapshot: hydrateShippingAddress(saleData),
      // WU1 — round-trip sale-level price-list binding. Legacy rows
      // (pre-migration) read `null` / `undefined` here and the entity
      // defaults to `null` / `false` on `fromPersistence`.
      globalPriceListId: persistedSale.globalPriceListId ?? null,
      priceListExplicitlySet: persistedSale.priceListExplicitlySet ?? false,
      items: persistedSale.items.map((item) => ({
        id: item.id,
        saleId: item.saleId,
        productId: item.productId,
        variantId: item.variantId,
        productName: item.productName,
        variantName: item.variantName,
        imageUrl: item.imageUrl,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        unitPriceCurrency: item.unitPriceCurrency,
        originalPriceCents: item.originalPriceCents,
        priceSource: item.priceSource?.toLowerCase() as
          | 'default'
          | 'price_list'
          | 'custom'
          | undefined,
        appliedPriceListId: item.appliedPriceListId,
        customPriceCents: item.customPriceCents,
        discountType: item.discountType as 'amount' | 'percentage' | null,
        discountValue: item.discountValue,
        discountAmountCents: item.discountAmountCents,
        // WU3 — round-trip the persisted BXGY reward percent on reload so a
        // subsequent re-save does not wipe it.
        rewardDiscountPercent: item.rewardDiscountPercent ?? null,
        // WU7 (re-applied in D4/4R-review) — round-trip the D4 wire
        // discriminator. Coerce the uppercase Prisma enum ('BUY_X_GET_Y'
        // | 'ADVANCED' | null) to the entity's lowercase wire value
        // ('buy_x_get_y' | 'advanced' | null). Without this, a reloaded
        // ADVANCED draft line has _rewardKind=null and toResponse() falls
        // back to the column-derived isBuyXGetYReward() back-compat
        // path → emits 'buy_x_get_y' on the wire (silent mislabel).
        rewardKind:
          item.rewardKind === 'BUY_X_GET_Y'
            ? 'buy_x_get_y'
            : item.rewardKind === 'ADVANCED'
              ? 'advanced'
              : null,
        prePriceCentsBeforeDiscount: item.prePriceCentsBeforeDiscount,
        discountTitle: item.discountTitle,
        discountedAt: item.discountedAt,
        promotionId: item.promotionId ?? null,
        ...petColumnsOf(item),
        priceFallback: priceFallbackOf(item),
        zeroPriceApproval: zeroPriceApprovalOf(item),
        ...bulkColumnsOf(item),
      })),
      createdAt: persistedSale.createdAt,
      updatedAt: persistedSale.updatedAt,
      appliedOrderPromotion: persistedSale.appliedPromotion
        ? {
            promotionId: persistedSale.appliedPromotion.promotionId ?? null,
            discountType:
              (persistedSale.appliedPromotion.discountType as
                | 'amount'
                | 'percentage'
                | null) ?? null,
            discountValue: persistedSale.appliedPromotion.discountValue ?? null,
            discountAmountCents:
              persistedSale.appliedPromotion.discountAmountCents,
            discountTitle: persistedSale.appliedPromotion.discountTitle ?? null,
          }
        : null,
      vetoedPromotionIds: (
        (persistedSale.promotionVetoes as Array<{ promotionId: string }>) ?? []
      ).map((v) => v.promotionId),
      promotionExclusions: promotionExclusionsOf(saleData.promotionVetoes),
      optedInManualPromotionIds: (
        (persistedSale.promotionOptIns as Array<{ promotionId: string }>) ?? []
      ).map((o) => o.promotionId),
      sourceQuotationId: persistedSale.sourceQuotation?.id ?? null,
      sourceQuotationFolio: saleData.sourceQuotation?.folio ?? null,
      deliveryMethod: saleData.deliveryMethod ?? null,
    });
  }

  async findDraftResponseById(id: string): Promise<DraftSaleResponse | null> {
    const prisma = this.tenantPrisma.getClient();
    // See findById above for why we pass `where: { tenantId }` on the
    // promotion-junction includes (createTenantScopedPrisma does NOT
    // recurse into nested includes; the convention is to filter
    // EXPLICITLY — same as price-lists.service.ts).
    const tenantId = this.requireTenantId();
    const saleData = await prisma.sale.findUnique({
      where: { id },
      include: {
        items: ITEMS_WITH_PET_STATUS,
        customer: DRAFT_CUSTOMER_SUMMARY_INCLUDE,
        // Unit 3 — W2: load veto + applied-promo for draft preview.
        promotionVetoes: promotionVetoesWithDetail(tenantId),
        // Unit 6 close-out: load MANUAL opt-in set so draft preview totals
        // and recompute paths see the seller's opt-in.
        promotionOptIns: {
          select: { promotionId: true },
          where: { tenantId },
        },
        appliedPromotion: { where: { tenantId } },
        // quotation-sale-conversion / T1 — provenance link (S7).
        sourceQuotation: { select: { id: true, folio: true } },
      },
    });

    if (!saleData) return null;

    const sale = Sale.fromPersistence({
      id: saleData.id,
      userId: saleData.userId,
      status: saleData.status as SaleStatus,
      channel: saleData.channel as 'POS' | 'ONLINE',
      register: saleData.register,
      deliveryStatus: saleData.deliveryStatus as
        | 'PENDING'
        | 'DELIVERED'
        | 'NOT_APPLICABLE',
      customerId: saleData.customerId,
      shippingAddressId: saleData.shippingAddressId,
      shippingAddressSnapshot: hydrateShippingAddress(saleData),
      sellerUserId: saleData.sellerUserId,
      dueDate: saleData.dueDate,
      confirmedAt: saleData.confirmedAt,
      folio: saleData.folio,
      // WU1 — round-trip sale-level price-list binding (same as findById).
      globalPriceListId: saleData.globalPriceListId ?? null,
      priceListExplicitlySet: saleData.priceListExplicitlySet ?? false,
      items: saleData.items.map((item) => ({
        id: item.id,
        saleId: item.saleId,
        productId: item.productId,
        variantId: item.variantId,
        productName: item.productName,
        variantName: item.variantName,
        imageUrl: item.imageUrl,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        unitPriceCurrency: item.unitPriceCurrency,
        originalPriceCents: item.originalPriceCents,
        priceSource: item.priceSource?.toLowerCase() as
          | 'default'
          | 'price_list'
          | 'custom'
          | undefined,
        appliedPriceListId: item.appliedPriceListId,
        customPriceCents: item.customPriceCents,
        discountType: item.discountType as 'amount' | 'percentage' | null,
        discountValue: item.discountValue,
        discountAmountCents: item.discountAmountCents,
        // WU3 — round-trip the persisted BXGY reward percent on reload so a
        // subsequent re-save does not wipe it.
        rewardDiscountPercent: item.rewardDiscountPercent ?? null,
        // WU7 (re-applied in D4/4R-review) — D4 wire discriminator. Coerce
        // the Prisma enum to the lowercase wire value. Without this,
        // a reloaded ADVANCED draft line is silently relabeled as
        // 'buy_x_get_y' via the column-derived back-compat fallback.
        rewardKind:
          item.rewardKind === 'BUY_X_GET_Y'
            ? 'buy_x_get_y'
            : item.rewardKind === 'ADVANCED'
              ? 'advanced'
              : null,
        prePriceCentsBeforeDiscount: item.prePriceCentsBeforeDiscount,
        discountTitle: item.discountTitle,
        discountedAt: item.discountedAt,
        promotionId: item.promotionId ?? null,
        ...petColumnsOf(item),
        priceFallback: priceFallbackOf(item),
        zeroPriceApproval: zeroPriceApprovalOf(item),
        ...bulkColumnsOf(item),
      })),
      createdAt: saleData.createdAt,
      updatedAt: saleData.updatedAt,
      appliedOrderPromotion: saleData.appliedPromotion
        ? {
            promotionId: saleData.appliedPromotion.promotionId ?? null,
            discountType:
              (saleData.appliedPromotion.discountType as
                | 'amount'
                | 'percentage'
                | null) ?? null,
            discountValue: saleData.appliedPromotion.discountValue ?? null,
            discountAmountCents: saleData.appliedPromotion.discountAmountCents,
            discountTitle: saleData.appliedPromotion.discountTitle ?? null,
          }
        : null,
      vetoedPromotionIds: (
        (saleData.promotionVetoes as Array<{ promotionId: string }>) ?? []
      ).map((v) => v.promotionId),
      promotionExclusions: promotionExclusionsOf(saleData.promotionVetoes),
      optedInManualPromotionIds: (
        (saleData.promotionOptIns as Array<{ promotionId: string }>) ?? []
      ).map((o) => o.promotionId),
      sourceQuotationId: saleData.sourceQuotation?.id ?? null,
      sourceQuotationFolio: saleData.sourceQuotation?.folio ?? null,
      deliveryMethod: saleData.deliveryMethod ?? null,
    });

    return {
      ...sale.toResponse(),
      // Order-discount-aware totals for the draft preview. As of the
      // `fix(sales): surface preview totals for draft toResponse` change,
      // `sale.toResponse()` ALREADY spreads `previewTotals()` when the sale
      // is in DRAFT status, so the explicit `...sale.previewTotals()`
      // spread below is now redundant for DRAFT — it re-applies identical
      // values. We keep it explicitly (rather than removing it) because
      // (a) it is harmless — same numbers, no double-count, and the
      // regression-guard test in prisma-sale.repository.spec.ts ("does NOT
      // double-count when a draft has BOTH a per-line discount AND an
      // order-level promotion") proves this — and (b) it makes the data
      // flow self-documenting at this call site: a future reader sees that
      // the preview totals are the source of truth here without having to
      // chase the DRAFT branch in `Sale.toResponse()`. Same helper the
      // charge path uses (Unit 5) — single source of truth, no math
      // duplication.
      ...sale.previewTotals(),
      ...(await this.withDraftLinkedStoreCredit(toDraftSummaries(saleData))),
      // pos-orders-shipping / T3 — order totals + block (after the preview
      // totals: `totalCents` includes the order's shipping charge).
      ...(await this.draftOrderFields(saleData, sale)),
    };
  }

  /**
   * pos-orders-shipping / T3 — draft reads: `merchandiseTotalCents`
   * (the preview total), the order's `shippingChargeCents` and `totalCents =
   * merchandise + shipping` (what the charge collects; equal to the preview
   * total for a counter draft, whose shipping is 0), plus the `order` block
   * (null without a delivery method) so the POS restores order mode.
   */
  private async draftOrderFields(
    row: {
      id: string;
      customerId: string | null;
      shippingAddressId: string | null;
      deliveryMethod: SaleDeliveryMethodColumn | null;
      pickupBy: Date | null;
      shippingQuoteRecordId: string | null;
      selectedShippingOptionId: string | null;
      shippingChargeCents: number;
      shippingChargeComputedCents: number | null;
      shippingInsuranceChargedToCustomer: boolean | null;
      deliveryStatus: string;
    },
    sale: Sale,
  ): Promise<{
    merchandiseTotalCents: number;
    shippingChargeCents: number;
    totalCents: number;
    order: OrderDetailView | null;
  }> {
    const merchandiseTotalCents = sale.previewTotals().totalCents;
    const shippingChargeCents = row.shippingChargeCents ?? 0;
    return {
      merchandiseTotalCents,
      shippingChargeCents,
      totalCents: merchandiseTotalCents + shippingChargeCents,
      order: row.deliveryMethod
        ? toOrderDetailView(
            await loadOrderDetailFacts(
              this.tenantPrisma,
              this.requireTenantId(),
              {
                ...row,
                deliveryMethod: row.deliveryMethod,
              },
            ),
            {
              status: 'DRAFT',
              deliveryStatus: row.deliveryStatus,
              openDebtCents: 0,
            },
            null,
          )
        : null,
    };
  }

  async findDraftsByUserId(userId: string): Promise<Sale[]> {
    return (await this.loadDraftsByUserId(userId)).map(({ sale }) => sale);
  }

  /**
   * drafts-customer-summary — `GET /sales/drafts` rows: `toResponse()` plus
   * the SAME `customer` / `shippingAddress` summaries as
   * `findDraftResponseById` (shared `toDraftSummaries` mapper). One
   * `findMany` with the customer joined through `include` — no per-row reads.
   */
  async findDraftResponsesByUserId(
    userId: string,
  ): Promise<DraftSaleResponse[]> {
    const drafts = await this.loadDraftsByUserId(userId);
    // T13b — one batched `linkedStoreCredit` read for every draft customer.
    const linked = await this.linkedStoreCreditOf(
      drafts.map(({ summaries }) => summaries.customer?.id),
    );
    return Promise.all(
      drafts.map(async ({ sale, summaries, row }) => ({
        ...sale.toResponse(),
        ...summaries,
        customer: withLinkedStoreCredit(summaries.customer, linked),
        ...(await this.draftOrderFields(row, sale)),
      })),
    );
  }

  /** T13b — the draft `customer` summary plus its `linkedStoreCredit`. */
  private async withDraftLinkedStoreCredit(
    summaries: ReturnType<typeof toDraftSummaries>,
  ): Promise<ReturnType<typeof toDraftSummaries>> {
    if (!summaries.customer) return summaries;
    const linked = await this.linkedStoreCreditOf([summaries.customer.id]);
    return {
      ...summaries,
      customer: withLinkedStoreCredit(summaries.customer, linked),
    };
  }

  private async loadDraftsByUserId(userId: string): Promise<
    Array<{
      sale: Sale;
      summaries: ReturnType<typeof toDraftSummaries>;
      row: Parameters<PrismaSaleRepository['draftOrderFields']>[0];
    }>
  > {
    const prisma = this.tenantPrisma.getClient();
    // See findById above for why we pass `where: { tenantId }` on the
    // promotion-junction includes (createTenantScopedPrisma does NOT
    // recurse into nested includes; the convention is to filter
    // EXPLICITLY — same as price-lists.service.ts).
    const tenantId = this.requireTenantId();
    const sales = await prisma.sale.findMany({
      where: {
        userId,
        status: 'DRAFT',
      },
      include: {
        items: ITEMS_WITH_PET_STATUS,
        shippingAddress: { select: { id: true } },
        // drafts-customer-summary — joined summary for the list rows.
        customer: DRAFT_CUSTOMER_SUMMARY_INCLUDE,
        // Unit 3 — W2: load veto + applied-promo on the draft-list path too
        // (T2: with the exclusion detail for `excludedPromotions`).
        promotionVetoes: promotionVetoesWithDetail(tenantId),
        // Unit 6 close-out: load MANUAL opt-in set on the draft-list path so
        // every draft the user owns surfaces its opt-in state.
        promotionOptIns: { select: { promotionId: true }, where: { tenantId } },
        appliedPromotion: { where: { tenantId } },
        // quotation-sale-conversion / T1 — provenance link (S7).
        sourceQuotation: { select: { id: true, folio: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    return sales.map((saleData) => ({
      summaries: toDraftSummaries(saleData),
      row: saleData,
      sale: Sale.fromPersistence({
        id: (saleData as any).id,
        userId: (saleData as any).userId,
        status: (saleData as any).status as SaleStatus,
        channel: (saleData as any).channel as 'POS' | 'ONLINE',
        register: (saleData as any).register,
        deliveryStatus: (saleData as any).deliveryStatus as
          | 'PENDING'
          | 'DELIVERED'
          | 'NOT_APPLICABLE',
        customerId: (saleData as any).customerId,
        shippingAddressId: (saleData as any).shippingAddressId,
        shippingAddressSnapshot: hydrateShippingAddress(saleData),
        sellerUserId: (saleData as any).sellerUserId,
        dueDate: (saleData as any).dueDate,
        items: (saleData as any).items.map((item) => ({
          id: item.id,
          saleId: item.saleId,
          productId: item.productId,
          variantId: item.variantId,
          productName: item.productName,
          variantName: item.variantName,
          imageUrl: item.imageUrl,
          quantity: item.quantity,
          unitPriceCents: item.unitPriceCents,
          unitPriceCurrency: item.unitPriceCurrency,
          originalPriceCents: item.originalPriceCents,
          priceSource: item.priceSource?.toLowerCase() as
            | 'default'
            | 'price_list'
            | 'custom'
            | undefined,
          appliedPriceListId: item.appliedPriceListId,
          customPriceCents: item.customPriceCents,
          discountType: item.discountType as 'amount' | 'percentage' | null,
          discountValue: item.discountValue,
          discountAmountCents: item.discountAmountCents,
          // WU3 — round-trip the persisted BXGY reward percent on reload.
          rewardDiscountPercent: item.rewardDiscountPercent ?? null,
          // WU7 (re-applied in D4/4R-review) — D4 wire discriminator.
          // See findById for the rationale (silent mislabel bug).
          rewardKind:
            item.rewardKind === 'BUY_X_GET_Y'
              ? 'buy_x_get_y'
              : item.rewardKind === 'ADVANCED'
                ? 'advanced'
                : null,
          prePriceCentsBeforeDiscount: item.prePriceCentsBeforeDiscount,
          discountTitle: item.discountTitle,
          discountedAt: item.discountedAt,
          promotionId: item.promotionId ?? null,
          ...petColumnsOf(item),
          priceFallback: priceFallbackOf(item),
          zeroPriceApproval: zeroPriceApprovalOf(item),
          ...bulkColumnsOf(item),
        })),
        confirmedAt: (saleData as any).confirmedAt,
        folio: (saleData as any).folio,
        globalPriceListId: (saleData as any).globalPriceListId ?? null,
        priceListExplicitlySet:
          (saleData as any).priceListExplicitlySet ?? false,
        createdAt: (saleData as any).createdAt,
        updatedAt: (saleData as any).updatedAt,
        appliedOrderPromotion: (saleData as any).appliedPromotion
          ? {
              promotionId:
                (saleData as any).appliedPromotion.promotionId ?? null,
              discountType:
                ((saleData as any).appliedPromotion.discountType as
                  | 'amount'
                  | 'percentage'
                  | null) ?? null,
              discountValue:
                (saleData as any).appliedPromotion.discountValue ?? null,
              discountAmountCents: (saleData as any).appliedPromotion
                .discountAmountCents,
              discountTitle:
                (saleData as any).appliedPromotion.discountTitle ?? null,
            }
          : null,
        vetoedPromotionIds: (
          ((saleData as any).promotionVetoes as Array<{
            promotionId: string;
          }>) ?? []
        ).map((v) => v.promotionId),
        promotionExclusions: promotionExclusionsOf(saleData.promotionVetoes),
        optedInManualPromotionIds: (
          ((saleData as any).promotionOptIns as Array<{
            promotionId: string;
          }>) ?? []
        ).map((o) => o.promotionId),
        sourceQuotationId:
          ((saleData as any).sourceQuotation as { id: string } | null)?.id ??
          null,
        sourceQuotationFolio: saleData.sourceQuotation?.folio ?? null,
        deliveryMethod: saleData.deliveryMethod ?? null,
      }),
    }));
  }

  async lockSaleForUpdate(id: string): Promise<void> {
    await this.lockSaleRow(id, this.requireTenantId());
  }

  /** See `ISaleRepository.tryLockSaleForUpdate` (SKIP LOCKED + lock_timeout). */
  async tryLockSaleForUpdate(id: string): Promise<boolean> {
    const tenantId = this.requireTenantId();
    const prisma = this.tenantPrisma.getClient();
    // Transaction-scoped: bounds the pets / sale_items locks the save takes.
    await prisma.$executeRaw`SET LOCAL lock_timeout = '2s'`;
    const rows = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM sales
      WHERE id = ${id} AND "tenantId" = ${tenantId}
      FOR UPDATE SKIP LOCKED
    `;
    return rows.length === 1;
  }

  /** Whether a stored line of the sale points to a pet (index on petId). */
  private async persistedLinesHavePet(
    saleId: string,
    tenantId: string,
  ): Promise<boolean> {
    const row = await this.tenantPrisma.getClient().saleItem.findFirst({
      where: { saleId, tenantId, petId: { not: null } },
      select: { id: true },
    });
    return row !== null && row !== undefined;
  }

  private async lockSaleRow(id: string, tenantId: string): Promise<void> {
    await this.tenantPrisma.getClient().$queryRaw`
      SELECT id FROM sales WHERE id = ${id} AND "tenantId" = ${tenantId} FOR UPDATE
    `;
  }

  /** See `ISaleRepository.findStatusForUpdate` (one row, status only). */
  async findStatusForUpdate(id: string): Promise<Sale['status'] | null> {
    const tenantId = this.requireTenantId();
    const rows = await this.tenantPrisma.getClient().$queryRaw<
      Array<{ status: Sale['status'] }>
    >`
      SELECT status::text AS status FROM sales
      WHERE id = ${id} AND "tenantId" = ${tenantId}
      FOR UPDATE
    `;
    return rows[0]?.status ?? null;
  }

  async findByIdForUpdate(id: string): Promise<Sale | null> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();
    await prisma.$queryRaw`
      SELECT id
      FROM sales
      WHERE id = ${id} AND "tenantId" = ${tenantId}
      FOR UPDATE
    `;
    // Same `where: { tenantId }` pattern as the other read paths — see
    // findById for the full rationale (createTenantScopedPrisma does NOT
    // recurse into nested includes; the convention is to filter
    // EXPLICITLY).
    const saleData = await prisma.sale.findFirst({
      where: { id, tenantId },
      include: {
        items: ITEMS_WITH_PET_STATUS,
        shippingAddress: { select: { id: true } },
        // Unit 3 — W2: charge path needs veto + applied-promo so the
        // charge-time recompute excludes vetoed ids and keeps the order
        // discount consistent with the draft preview.
        promotionVetoes: { select: { promotionId: true }, where: { tenantId } },
        // Unit 6 close-out: charge path needs the MANUAL opt-in set so the
        // charge-time recompute respects the seller's manual picks.
        promotionOptIns: { select: { promotionId: true }, where: { tenantId } },
        appliedPromotion: { where: { tenantId } },
      },
    });

    if (!saleData) return null;

    const persistedSale = saleData as any;

    return Sale.fromPersistence({
      id: persistedSale.id,
      userId: persistedSale.userId,
      status: persistedSale.status as SaleStatus,
      channel: persistedSale.channel as 'POS' | 'ONLINE',
      register: persistedSale.register,
      deliveryStatus: persistedSale.deliveryStatus as
        | 'PENDING'
        | 'SHIPPED'
        | 'DELIVERED'
        | 'NOT_APPLICABLE',
      customerId: persistedSale.customerId,
      shippingAddressId: persistedSale.shippingAddressId,
      shippingAddressSnapshot: hydrateShippingAddress(saleData),
      sellerUserId: persistedSale.sellerUserId,
      dueDate: persistedSale.dueDate,
      confirmedAt: persistedSale.confirmedAt,
      folio: persistedSale.folio,
      // WU1 — round-trip sale-level price-list binding (charge path needs
      // the binding in scope so chargeDraft can revalidate prices against
      // the SAME list the recompute just used).
      globalPriceListId: persistedSale.globalPriceListId ?? null,
      priceListExplicitlySet: persistedSale.priceListExplicitlySet ?? false,
      totalCents: persistedSale.totalCents,
      paidCents: persistedSale.paidCents,
      debtCents: persistedSale.debtCents,
      changeDueCents: persistedSale.changeDueCents,
      paymentStatus: persistedSale.paymentStatus,
      canceledAt: persistedSale.canceledAt,
      cancelReason: persistedSale.cancelReason,
      canceledByUserId: persistedSale.canceledByUserId,
      items: persistedSale.items.map((item) => ({
        id: item.id,
        saleId: item.saleId,
        productId: item.productId,
        variantId: item.variantId,
        productName: item.productName,
        variantName: item.variantName,
        imageUrl: item.imageUrl,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        unitPriceCurrency: item.unitPriceCurrency,
        originalPriceCents: item.originalPriceCents,
        priceSource: item.priceSource?.toLowerCase() as
          | 'default'
          | 'price_list'
          | 'custom'
          | undefined,
        appliedPriceListId: item.appliedPriceListId,
        customPriceCents: item.customPriceCents,
        discountType: item.discountType as 'amount' | 'percentage' | null,
        discountValue: item.discountValue,
        discountAmountCents: item.discountAmountCents,
        // WU3 — round-trip the persisted BXGY reward percent on reload so a
        // subsequent re-save does not wipe it.
        rewardDiscountPercent: item.rewardDiscountPercent ?? null,
        // WU7 (re-applied in D4/4R-review) — D4 wire discriminator.
        // See findById for the rationale (silent mislabel bug).
        rewardKind:
          item.rewardKind === 'BUY_X_GET_Y'
            ? 'buy_x_get_y'
            : item.rewardKind === 'ADVANCED'
              ? 'advanced'
              : null,
        prePriceCentsBeforeDiscount: item.prePriceCentsBeforeDiscount,
        discountTitle: item.discountTitle,
        discountedAt: item.discountedAt,
        promotionId: item.promotionId ?? null,
        ...petColumnsOf(item),
        priceFallback: priceFallbackOf(item),
        zeroPriceApproval: zeroPriceApprovalOf(item),
        ...bulkColumnsOf(item),
      })),
      createdAt: persistedSale.createdAt,
      updatedAt: persistedSale.updatedAt,
      appliedOrderPromotion: persistedSale.appliedPromotion
        ? {
            promotionId: persistedSale.appliedPromotion.promotionId ?? null,
            discountType:
              (persistedSale.appliedPromotion.discountType as
                | 'amount'
                | 'percentage'
                | null) ?? null,
            discountValue: persistedSale.appliedPromotion.discountValue ?? null,
            discountAmountCents:
              persistedSale.appliedPromotion.discountAmountCents,
            discountTitle: persistedSale.appliedPromotion.discountTitle ?? null,
          }
        : null,
      vetoedPromotionIds: (
        (persistedSale.promotionVetoes as Array<{ promotionId: string }>) ?? []
      ).map((v) => v.promotionId),
      optedInManualPromotionIds: (
        (persistedSale.promotionOptIns as Array<{ promotionId: string }>) ?? []
      ).map((o) => o.promotionId),
      // pos-orders-shipping / T2 fix D1 — the charge refuses order drafts.
      deliveryMethod: saleData.deliveryMethod ?? null,
    });
  }

  async persistCancellation(
    sale: Sale,
    refunds: PersistedSaleRefundRecord[],
    options: {
      cancelNote?: string | null;
      canceledVia?: 'BOT' | 'POS' | 'SYSTEM';
    } = {},
  ): Promise<void> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();

    await prisma.sale.updateMany({
      where: { id: sale.id, tenantId },
      data: {
        status: 'CANCELED',
        canceledAt: sale.canceledAt,
        cancelReason: sale.cancelReason,
        canceledByUserId: sale.canceledByUserId,
        debtCents: sale.paymentStatus === 'CREDIT' ? 0 : sale.debtCents,
        // audit-fixes D8 — written only when the request carried a note.
        ...(options.cancelNote !== undefined
          ? { cancelNote: options.cancelNote }
          : {}),
        // bot-sale-cancel / T1 (S6).
        ...(options.canceledVia !== undefined
          ? { canceledVia: options.canceledVia }
          : {}),
      },
    });

    // bot-sale-cancel / T2 (S12, doc 74 §5.3) — one row per refund with its
    // gross and applied deductions, and its CREATED history row.
    for (const refund of refunds) {
      const created = await prisma.saleRefund.create({
        data: {
          tenantId,
          saleId: sale.id,
          salePaymentId: refund.salePaymentId,
          method: refund.method.toUpperCase() as
            | 'CASH'
            | 'CARD_CREDIT'
            | 'CARD_DEBIT'
            | 'TRANSFER'
            | 'VOUCHER'
            | 'OTHER'
            | 'CREDIT'
            | 'STORE_CREDIT',
          amountCents: refund.amountCents,
          reason: refund.reason,
          grossCents: refund.grossCents ?? refund.amountCents,
          deductions: (refund.deductions ??
            []) as unknown as Prisma.InputJsonArray,
          // bot-sale-cancel / T3 (S10) — the destination (none = NULLs).
          ...(refund.destination
            ? (() => {
                const columns = destinationColumns(refund.destination);
                return {
                  destinationType: columns.type,
                  destinationClabe: columns.clabe,
                  destinationHolderName: columns.holderName,
                };
              })()
            : {}),
        },
        select: { id: true },
      });
      await prisma.saleRefundEvent.create({
        data: {
          tenantId,
          saleRefundId: created.id,
          action: 'CREATED',
          after: {
            grossCents: refund.grossCents ?? refund.amountCents,
            netCents: refund.amountCents,
            deductions: (refund.deductions ?? []).map((item) => {
              const d = item as {
                kind: string;
                amountCents: number;
                percent: number | null;
              };
              return {
                kind: d.kind,
                amountCents: d.amountCents,
                percent: d.percent ?? null,
              };
            }),
            // T3 — type + last four digits only (never the full CLABE).
            destination: historyDestination(
              destinationColumns(refund.destination ?? null),
            ),
          },
        },
      });
    }
  }

  /** bot-sale-cancel / T1 — see the port doc. Tenant-scoped, any client. */
  async findCancellationFacts(saleId: string) {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();
    const [sale, refunds] = await Promise.all([
      prisma.sale.findFirst({
        where: { id: saleId, tenantId },
        select: { canceledVia: true },
      }),
      prisma.saleRefund.findMany({
        where: { saleId, tenantId },
        select: {
          id: true,
          amountCents: true,
          settledCents: true,
          grossCents: true,
          deductions: true,
          destinationType: true,
          destinationClabe: true,
          destinationHolderName: true,
          // bot-sale-cancel / T4 (S11).
          storeCreditedCents: true,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    ]);
    return { canceledVia: sale?.canceledVia ?? null, refunds };
  }

  async runInTransaction<T>(work: () => Promise<T>): Promise<T> {
    return this.tenantPrisma.runInTransaction(work);
  }

  /**
   * delivery-routes / WU2 + ODD O1 — tenant-qualified CONDITIONAL flip of
   * the route check-in's `DELIVERED` mirror write.
   *
   * The predicate (see the port doc) pins the persisted lifecycle at WRITE
   * time — `{ id, tenantId, status: 'CONFIRMED', deliveryStatus: { in:
   * ['PENDING','SHIPPED','DELIVERED'] } }` — so a cancellation that
   * committed first cannot be overwritten, while a completed-stop replay on
   * an already-`DELIVERED` sale still matches (idempotent). A `count === 0`
   * miss is classified with one explicit `{ id, tenantId }` read on the
   * SAME transaction client: a live row means the sale exists but is not
   * deliverable, `null` means missing/foreign (never disclosed).
   */
  async markSaleDelivered(
    tx: Prisma.TransactionClient,
    input: { tenantId: string; saleId: string },
  ): Promise<MarkSaleDeliveredOutcome> {
    const written = await tx.sale.updateMany({
      where: {
        id: input.saleId,
        tenantId: input.tenantId,
        status: 'CONFIRMED',
        deliveryStatus: { in: ['PENDING', 'SHIPPED', 'DELIVERED'] },
      },
      data: { deliveryStatus: 'DELIVERED' },
    });

    if (written.count > 0) {
      return { kind: 'delivered' };
    }

    const persisted = await tx.sale.findFirst({
      where: { id: input.saleId, tenantId: input.tenantId },
      select: { id: true },
    });

    return persisted ? { kind: 'not_deliverable' } : { kind: 'missing' };
  }

  async allocateNextFolio(now = new Date()): Promise<string> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();
    const year = now.getUTCFullYear();
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    const period = `${year}${month}`;

    const counter = await prisma.saleFolioCounter.upsert({
      where: { tenantId_period: { tenantId, period } },
      create: { tenantId, period, lastNumber: 1 },
      update: { lastNumber: { increment: 1 } },
    });

    return `A-${period}-${String(counter.lastNumber).padStart(6, '0')}`;
  }

  async persistChargeConfirmation(input: {
    saleId: string;
    shippingAddressSnapshot?: ShippingAddressSnapshot | null;
    userId: string;
    payments: PersistedChargePayment[];
    subtotalCents: number;
    discountCents: number;
    totalCents: number;
    paidCents: number;
    debtCents: number;
    changeDueCents: number;
    paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT';
    channel?: 'POS' | 'ONLINE';
    register?: string;
    deliveryStatus?: 'PENDING' | 'DELIVERED' | 'NOT_APPLICABLE' | 'SHIPPED';
    stockMode?: 'AT_SALE' | 'AT_DELIVERY';
    shippingChargeCents?: number;
    shippingApprovalId?: string;
    shippingQuoteId?: string | null;
    shippingQuoteRecordId?: string;
    fulfillmentMode?: 'DELIVERY' | 'PICKUP';
    customerId?: string | null;
    sellerUserId?: string | null;
    dueDate?: Date | null;
    /**
     * payment-reminders / T1 (S1): bot confirmations only. When `true`, the
     * row also gets `paymentDueAt = confirmedAt + paymentDeadlineHours`, the
     * tenant's chatbot attention setting read on the same transaction.
     */
    paymentDueFromSettings?: boolean;
    confirmedAt: Date;
    folio: string;
    /**
     * Work Unit 5 — W1 fix. When provided, the SaleItem rows are
     * deleteMany + createMany-re-written INSIDE the charge tx so the
     * charge-time recomputed per-line promo state (promotionId /
     * discountAmountCents / unitPriceCents) is persisted alongside the
     * charged total. Same pattern as `save` (which already re-writes items
     * outside the charge path). When omitted, no item re-write happens
     * (back-compat for non-promo charges — keep the previous behavior).
     */
    items?: ReadonlyArray<SaleItem>;
    /**
     * Work Unit 5 — C2 audit. When provided (incl. explicit null), the
     * `sale_promotion_applied` row is upserted (non-null) or deleted
     * (null). When omitted entirely, the table is left alone (back-compat).
     */
    appliedOrderPromotion?: AppliedOrderPromotionSnapshot | null;
  }): Promise<PersistedSalePaymentRecord[]> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();

    // Build the update payload from the always-set fields plus any optional
    // fields that the caller EXPLICITLY provided (including explicit null,
    // which means "clear the column"). Fields absent from the input are NOT
    // included in the payload — that way they keep whatever value the row
    // already has (e.g. customerId / sellerUserId inherited from the draft).
    //
    // The previous defensive `?? null` pattern was destructive: when the
    // service forgot to pass customerId, the repo overwrote the draft's
    // customerId with null, which caused confirmed sales to lose their
    // customer in the listing.
    const data: Prisma.SaleUncheckedUpdateManyInput = {
      status: 'CONFIRMED',
      subtotalCents: input.subtotalCents,
      discountCents: input.discountCents,
      totalCents: input.totalCents,
      paidCents: input.paidCents,
      debtCents: input.debtCents,
      changeDueCents: input.changeDueCents,
      paymentStatus: input.paymentStatus,
      confirmedAt: input.confirmedAt,
      folio: input.folio,
    };
    if (input.shippingAddressSnapshot !== undefined) {
      Object.assign(
        data,
        shippingAddressColumns(input.shippingAddressSnapshot),
      );
    }
    if (input.channel !== undefined) data.channel = input.channel;
    if (input.register !== undefined) data.register = input.register;
    if (input.deliveryStatus !== undefined)
      data.deliveryStatus = input.deliveryStatus;
    if (input.stockMode !== undefined) data.stockMode = input.stockMode;
    if (input.shippingChargeCents !== undefined)
      data.shippingChargeCents = input.shippingChargeCents;
    if (input.shippingApprovalId !== undefined)
      data.shippingApprovalId = input.shippingApprovalId;
    if (input.shippingQuoteId !== undefined)
      data.shippingQuoteId = input.shippingQuoteId;
    if (input.shippingQuoteRecordId !== undefined)
      data.shippingQuoteRecordId = input.shippingQuoteRecordId;
    if (input.fulfillmentMode !== undefined)
      data.fulfillmentMode = input.fulfillmentMode;
    if ('customerId' in input) data.customerId = input.customerId ?? null;
    if ('sellerUserId' in input) data.sellerUserId = input.sellerUserId ?? null;
    if ('dueDate' in input) data.dueDate = input.dueDate ?? null;
    if (input.paymentDueFromSettings === true) {
      data.paymentDueAt = paymentDueAtFor(
        input.confirmedAt,
        await readPaymentDeadlineHours(prisma, tenantId),
      );
    }

    // Work Unit 5 — W1 in-tx SaleItem re-write. Must run inside the SAME
    // `runInTransaction` block as the Sale.updateMany + SalePayment.create
    // calls below — so the audit (promotionId / discountAmountCents /
    // unitPriceCents) commits or rolls back atomically with the charged
    // total. `persistChargeConfirmation` already runs inside the charge
    // tx (chargeDraft calls `saleRepo.runInTransaction` then this method),
    // and `tenantPrisma.getClient()` resolves to the tx client via CLS.
    if (input.items !== undefined) {
      // customer-pets / T3 — pets before lines, as in `writeImpl`; the charge
      // already holds the sales row (`findByIdForUpdate`).
      const livePets = await this.lockLivePetIds(input.items, tenantId);
      await prisma.saleItem.deleteMany({
        where: { saleId: input.saleId },
      });
      if (input.items.length > 0) {
        await prisma.saleItem.createMany({
          data: input.items.map((item) => ({
            id: item.id,
            saleId: item.saleId,
            productId: item.productId,
            variantId: item.variantId,
            productName: item.productName,
            variantName: item.variantName,
            imageUrl: item.imageUrl,
            quantity: item.quantity,
            unitPriceCents: item.unitPriceCents,
            unitPriceCurrency: item.unitPriceCurrency,
            originalPriceCents: item.originalPriceCents,
            priceSource:
              item.priceSource === 'default'
                ? 'DEFAULT'
                : item.priceSource === 'price_list'
                  ? 'PRICE_LIST'
                  : 'CUSTOM',
            appliedPriceListId: item.appliedPriceListId,
            customPriceCents: item.customPriceCents,
            discountType: item.discountType,
            discountValue: item.discountValue,
            discountAmountCents: item.discountAmountCents,
            // WU3 — persist the exact BXGY reward percent from the entity.
            rewardDiscountPercent: item.rewardDiscountPercent,
            // WU7 — persist the D4 wire discriminator (same coercion as
            // the `save` path above). The charge-time in-tx re-write
            // MUST carry the discriminator so a confirmed-sale row can
            // be distinguished on the receipt mapper.
            rewardKind:
              item.rewardKind === 'buy_x_get_y'
                ? 'BUY_X_GET_Y'
                : item.rewardKind === 'advanced'
                  ? 'ADVANCED'
                  : null,
            prePriceCentsBeforeDiscount: item.prePriceCentsBeforeDiscount,
            discountTitle: item.discountTitle,
            discountedAt: item.discountedAt,
            promotionId: item.promotionId,
            ...this.petWriteColumns(item, livePets),
            ...priceFallbackWriteColumns(item),
            ...zeroPriceWriteColumns(item),
            ...bulkWriteColumns(item),
            tenantId,
          })) as Prisma.SaleItemCreateManyInput[],
        });
      }
    }

    // Work Unit 5 — C2 audit. The sale-level ORDER_DISCOUNT snapshot may
    // have been set / cleared at charge time by the recompute. Explicit
    // null means "no order promo applies this run" — delete any prior row.
    // Omitted entirely means "back-compat — do not touch the table".
    if (input.appliedOrderPromotion !== undefined) {
      if (input.appliedOrderPromotion === null) {
        await prisma.salePromotionApplied.deleteMany({
          where: { saleId: input.saleId, tenantId },
        });
      } else {
        const snap = input.appliedOrderPromotion;
        await prisma.salePromotionApplied.upsert({
          where: { saleId: input.saleId },
          create: {
            saleId: input.saleId,
            tenantId,
            promotionId: snap.promotionId,
            discountType: snap.discountType,
            discountValue: snap.discountValue,
            discountAmountCents: snap.discountAmountCents,
            discountTitle: snap.discountTitle,
          },
          update: {
            promotionId: snap.promotionId,
            discountType: snap.discountType,
            discountValue: snap.discountValue,
            discountAmountCents: snap.discountAmountCents,
            discountTitle: snap.discountTitle,
          },
        });
      }
    }

    try {
      const updated = await prisma.sale.updateMany({
        where: {
          id: input.saleId,
          tenantId,
          ...(input.shippingAddressSnapshot !== undefined
            ? { status: 'DRAFT' as const }
            : {}),
        },
        data,
      });
      if (input.shippingAddressSnapshot !== undefined && updated.count !== 1) {
        throw new BusinessRuleViolationError(
          'SALE_NOT_DRAFT',
          'SALE_NOT_DRAFT',
        );
      }
    } catch (error) {
      const target =
        error instanceof Prisma.PrismaClientKnownRequestError
          ? error.meta?.target
          : undefined;
      if (
        input.shippingApprovalId &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002' &&
        (Array.isArray(target)
          ? target.includes('shippingApprovalId')
          : target === 'sales_tenant_shipping_approval_unique')
      ) {
        throw new BusinessRuleViolationError(
          'Shipping approval was already used',
          'SHIPPING_APPROVAL_ALREADY_USED',
        );
      }
      // shipping-zones / T7 — backstop of the quote row lock in
      // `confirmBotSale`: a second sale for the same quote.
      if (
        input.shippingQuoteRecordId &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002' &&
        (Array.isArray(target)
          ? target.includes('shippingQuoteRecordId')
          : target === 'sales_shippingQuoteRecordId_key')
      ) {
        throw new BusinessRuleViolationError(
          'Shipping quote already backs a sale',
          'SHIPPING_QUOTE_ALREADY_USED',
        );
      }
      throw error;
    }

    const createdPayments = await Promise.all(
      input.payments.map((payment) =>
        prisma.salePayment.create({
          data: {
            saleId: input.saleId,
            method: payment.method.toUpperCase() as
              | 'CASH'
              | 'CARD_CREDIT'
              | 'CARD_DEBIT'
              | 'TRANSFER'
              | 'VOUCHER'
              | 'OTHER'
              | 'STORE_CREDIT',
            amountCents: payment.amountCents,
            reference: payment.reference ?? null,
            // Custom Payment Methods (custom-payment-methods / WU2 — D7):
            // mirror `persistCollectedPayments` serialization:
            // `undefined → Prisma.JsonNull`. The sales service attaches
            // the catalog snapshot ONLY for entries with `paymentMethodId`,
            // so legacy charge rows continue to store `null`.
            metadataJson:
              payment.metadataJson === undefined
                ? Prisma.JsonNull
                : (payment.metadataJson as Prisma.InputJsonValue),
            userId: input.userId,
            tenantId,
          },
          select: {
            id: true,
            method: true,
            amountCents: true,
            reference: true,
          },
        }),
      ),
    );

    return createdPayments.map((payment) => ({
      paymentId: payment.id,
      method: payment.method.toLowerCase() as
        | 'cash'
        | 'card_credit'
        | 'card_debit'
        | 'transfer'
        | 'voucher'
        | 'other'
        | 'store_credit',
      amountCents: payment.amountCents,
      reference: payment.reference,
    }));
  }

  async persistCollectedPayment(input: {
    saleId: string;
    method:
      | 'cash'
      | 'card_credit'
      | 'card_debit'
      | 'transfer'
      | 'voucher'
      | 'other';
    amountCents: number;
    reference?: string | null;
    userId: string | null;
    metadataJson?: unknown;
  }): Promise<{
    paymentId: string;
    paidCents: number;
    debtCents: number;
    paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT';
    totalCents: number;
  }> {
    const result = await this.persistCollectedPayments({
      saleId: input.saleId,
      userId: input.userId,
      payments: [
        {
          method: input.method,
          amountCents: input.amountCents,
          reference: input.reference,
          metadataJson: input.metadataJson,
        },
      ],
    });

    return {
      paymentId: result.paymentIds[0],
      paidCents: result.paidCents,
      debtCents: result.debtCents,
      paymentStatus: result.paymentStatus,
      totalCents: result.totalCents,
    };
  }

  async persistCollectedPayments(input: {
    saleId: string;
    userId: string | null;
    collectionId?: string;
    payments: Array<{
      method:
        | 'cash'
        | 'card_credit'
        | 'card_debit'
        | 'transfer'
        | 'voucher'
        | 'other'
        | 'store_credit';
      amountCents: number;
      reference?: string | null;
      metadataJson?: unknown;
    }>;
  }): Promise<{
    paymentIds: string[];
    paidCents: number;
    debtCents: number;
    paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT';
    totalCents: number;
  }> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();

    const sale = await prisma.sale.findFirst({
      where: { id: input.saleId, tenantId, status: 'CONFIRMED' },
      select: { totalCents: true },
    });
    if (!sale) {
      throw new BusinessRuleViolationError('SALE_NOT_FOUND', 'SALE_NOT_FOUND');
    }

    const aggregate = await prisma.salePayment.aggregate({
      where: { saleId: input.saleId, tenantId },
      _sum: { amountCents: true },
    });
    const paidFromLedger = aggregate._sum.amountCents ?? 0;
    if (paidFromLedger >= sale.totalCents) {
      throw new BusinessRuleViolationError(
        'NO_OUTSTANDING_DEBT',
        'NO_OUTSTANDING_DEBT',
      );
    }
    const batchTotal = input.payments.reduce(
      (sum, payment) => sum + payment.amountCents,
      0,
    );
    const recomputedPaidCents = paidFromLedger + batchTotal;
    if (recomputedPaidCents > sale.totalCents) {
      throw new BusinessRuleViolationError(
        'PAYMENT_EXCEEDS_DEBT',
        'PAYMENT_EXCEEDS_DEBT',
      );
    }

    const recomputedDebtCents = sale.totalCents - recomputedPaidCents;
    const paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT' =
      recomputedPaidCents === sale.totalCents
        ? 'PAID'
        : recomputedPaidCents === 0
          ? 'CREDIT'
          : 'PARTIAL';

    const paymentIds = input.payments.map(() => randomUUID());

    await prisma.salePayment.createMany({
      data: input.payments.map((payment, index) => ({
        id: paymentIds[index],
        saleId: input.saleId,
        method: payment.method.toUpperCase() as
          | 'CASH'
          | 'CARD_CREDIT'
          | 'CARD_DEBIT'
          | 'TRANSFER'
          | 'VOUCHER'
          | 'OTHER'
          | 'STORE_CREDIT',
        amountCents: payment.amountCents,
        reference: payment.reference ?? null,
        metadataJson:
          payment.metadataJson === undefined
            ? Prisma.JsonNull
            : (payment.metadataJson as Prisma.InputJsonValue),
        userId: input.userId,
        tenantId,
        // customer-collection / T2 — only the rows of a «Cobrar todo».
        ...(input.collectionId !== undefined
          ? { collectionId: input.collectionId }
          : {}),
      })),
    });

    await prisma.sale.updateMany({
      where: { id: input.saleId, tenantId },
      data: {
        paidCents: recomputedPaidCents,
        debtCents: recomputedDebtCents,
        paymentStatus,
      },
    });

    return {
      paymentIds,
      paidCents: recomputedPaidCents,
      debtCents: recomputedDebtCents,
      paymentStatus,
      totalCents: sale.totalCents,
    };
  }

  async updatePaymentReference(input: {
    saleId: string;
    paymentId: string;
    reference: string | null;
  }): Promise<{
    paymentId: string;
    method: string;
    amountCents: number;
    reference: string | null;
    paidAt: Date;
  } | null> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();

    // Scoped by saleId AND an explicit tenantId, so a payment belonging to a
    // different sale or another sucursal — or a missing payment — surfaces
    // as P2025 and maps to null → the service turns that into a 404.
    // move-sale L14 — `SalePayment` is NOT in TENANT_SCOPED_MODELS (the
    // tenant client injects nothing here): without the explicit tenantId a
    // session of one sucursal could edit another sucursal's payment.
    try {
      const updated = await prisma.salePayment.update({
        where: { id: input.paymentId, saleId: input.saleId, tenantId },
        data: { reference: input.reference },
        select: {
          id: true,
          method: true,
          amountCents: true,
          reference: true,
          createdAt: true,
        },
      });

      return {
        paymentId: updated.id,
        method: updated.method,
        amountCents: updated.amountCents,
        reference: updated.reference,
        paidAt: updated.createdAt,
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        return null;
      }
      throw error;
    }
  }

  private buildBaseWhere(input: SalesListBaseFilter): Prisma.SaleWhereInput {
    const where: Prisma.SaleWhereInput = {
      status: 'CONFIRMED',
    };

    if (input.cashierUserId?.length) {
      where.userId = { in: input.cashierUserId };
    }

    if (input.customerId?.length && input.customerIncludeNull) {
      where.OR = [
        { customerId: { in: input.customerId } },
        { customerId: null },
      ];
    } else if (input.customerId?.length) {
      where.customerId = { in: input.customerId };
    } else if (input.customerIncludeNull) {
      where.customerId = null;
    }

    if (input.confirmedFrom || input.confirmedTo) {
      where.confirmedAt = {
        ...(input.confirmedFrom ? { gte: input.confirmedFrom } : {}),
        ...(input.confirmedTo ? { lte: input.confirmedTo } : {}),
      };
    }

    if (input.q?.trim()) {
      const q = input.q.trim();
      const qOrClauses: Prisma.SaleWhereInput[] = [
        { customer: { firstName: { contains: q, mode: 'insensitive' } } },
        { customer: { lastName: { contains: q, mode: 'insensitive' } } },
        { user: { name: { contains: q, mode: 'insensitive' } } },
        { seller: { name: { contains: q, mode: 'insensitive' } } },
      ];

      // Folio search: if q is purely numeric, match against the sequence
      // suffix (endsWith padded) to avoid false positives from year/month.
      // Otherwise, use standard contains.
      if (/^\d+$/.test(q)) {
        const padded = q.padStart(6, '0');
        qOrClauses.push({ folio: { endsWith: padded, mode: 'insensitive' } });
      } else {
        qOrClauses.push({ folio: { contains: q, mode: 'insensitive' } });
      }

      // "Público en General" virtual match: when q matches common tokens,
      // include sales with no customer assigned.
      const normalized = q
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
      const publicTokens = ['publico', 'general', 'publico en general'];
      if (
        publicTokens.some(
          (token) => token.includes(normalized) || normalized.includes(token),
        )
      ) {
        qOrClauses.push({ customerId: null });
      }

      const qClause: Prisma.SaleWhereInput = { OR: qOrClauses };
      const existingCustomerOr = Array.isArray(where.OR)
        ? [...where.OR]
        : undefined;

      if (existingCustomerOr) {
        delete where.OR;
        const existingAnd = where.AND
          ? Array.isArray(where.AND)
            ? where.AND
            : [where.AND]
          : [];
        where.AND = [...existingAnd, { OR: existingCustomerOr }, qClause];
      } else {
        if (
          where.customerId === null &&
          qOrClauses.some((clause) => clause.customerId === null)
        ) {
          delete where.customerId;
        }
        where.OR = qOrClauses;
      }
    }

    return where;
  }

  private buildExtendedWhere(
    input: SalesListExtendedFilter,
  ): Prisma.SaleWhereInput {
    const base = this.buildBaseWhere(input);
    const andClauses: Prisma.SaleWhereInput[] = [base];

    if (input.status?.length) {
      // When an explicit status filter is supplied, remove the default
      // status:'CONFIRMED' that buildBaseWhere adds. Without this, the generated
      // WHERE becomes status='CONFIRMED' AND status IN (...) — a logical
      // contradiction when filtering for e.g. CANCELED (always returns 0 rows).
      // The CONFIRMED default is only meaningful when no explicit status is given;
      // KPI/countConfirmed paths call buildBaseWhere directly and are unaffected.
      delete (base as { status?: unknown }).status;
      andClauses.push({
        status: { in: input.status },
      });
    }

    if (input.paymentStatus?.length) {
      andClauses.push({ paymentStatus: { in: input.paymentStatus } });
    }

    if (input.deliveryStatus?.length) {
      andClauses.push({ deliveryStatus: { in: input.deliveryStatus } });
    }

    if (input.folio?.length) {
      andClauses.push({ folio: { in: input.folio } });
    }

    if (input.totalMin !== undefined || input.totalMax !== undefined) {
      andClauses.push({
        totalCents: {
          ...(input.totalMin !== undefined ? { gte: input.totalMin } : {}),
          ...(input.totalMax !== undefined ? { lte: input.totalMax } : {}),
        },
      });
    }

    if (input.debtMin !== undefined || input.debtMax !== undefined) {
      andClauses.push({
        debtCents: {
          ...(input.debtMin !== undefined ? { gte: input.debtMin } : {}),
          ...(input.debtMax !== undefined ? { lte: input.debtMax } : {}),
        },
      });
    }

    if (input.dueDateFrom || input.dueDateTo) {
      const dueDateRange = {
        ...(input.dueDateFrom ? { gte: input.dueDateFrom } : {}),
        ...(input.dueDateTo ? { lte: input.dueDateTo } : {}),
      };
      andClauses.push(
        input.dueDateIncludeNull
          ? { OR: [{ dueDate: dueDateRange }, { dueDate: null }] }
          : { dueDate: dueDateRange },
      );
    } else if (input.dueDateIncludeNull) {
      andClauses.push({ dueDate: null });
    }

    if (input.overdueBefore) {
      // sales-history-redesign S3 (contract §7) — overdue: CONFIRMED (also
      // when an explicit status filter dropped the base default), open debt
      // > 0, due day (UTC date of `dueDate`) before the local today, i.e.
      // `dueDate` before 00:00Z of the local today (service cut-off).
      andClauses.push({
        status: 'CONFIRMED',
        openDebtCents: { gt: 0 },
        dueDate: { lt: input.overdueBefore },
      });
    }

    // pos-orders-shipping / T3 (§10.3) — order filters.
    if (input.deliveryMethod?.length) {
      const requested: string[] = input.deliveryMethod;
      const methods = (
        ['CARRIER', 'OWN_ROUTE', 'STORE_PICKUP'] as const
      ).filter((method) => requested.includes(method));
      andClauses.push(
        requested.includes('ANY')
          ? { deliveryMethod: { not: null } }
          : { deliveryMethod: { in: [...methods] } },
      );
    }

    if (input.pickupOverdueBefore) {
      // STORE_PICKUP still PENDING whose `pickupBy` day is before the local
      // today (service cut-off: 00:00Z of today's date in the business
      // timezone; `pickupBy` is a DATE column).
      andClauses.push({
        status: 'CONFIRMED',
        deliveryMethod: 'STORE_PICKUP',
        deliveryStatus: 'PENDING',
        pickupBy: { lt: input.pickupOverdueBefore },
      });
    }

    if (input.shipmentStatus?.length) {
      // pos-orders-shipping / T4 (§10.3) — CARRIER orders by shipment state;
      // several values are OR-ed. «Active» = not CANCELLED / FAILED (one
      // per sale, partial unique index).
      const inactive: ShipmentStatus[] = ['CANCELLED', 'FAILED'];
      const byStatus = input.shipmentStatus.map(
        (value): Prisma.SaleWhereInput => {
          if (value === ListSalesShipmentStatus.NONE) {
            return { shipments: { none: { status: { notIn: inactive } } } };
          }
          if (value === ListSalesShipmentStatus.CANCELLED) {
            return {
              AND: [
                { shipments: { some: { status: 'CANCELLED' } } },
                { shipments: { none: { status: { notIn: inactive } } } },
              ],
            };
          }
          return {
            shipments: {
              some: { status: { in: SHIPMENT_STATUS_FILTER[value] } },
            },
          };
        },
      );
      andClauses.push({
        deliveryMethod: 'CARRIER',
        ...(byStatus.length === 1 ? byStatus[0] : { OR: byStatus }),
      });
    }

    if (input.petId) {
      // customer-pets / T3 — at least one line for the pet (EXISTS, so a sale
      // with two lines for it is one row and the count/aggregate stay exact).
      andClauses.push({ items: { some: { petId: input.petId } } });
    }

    // reserved-stock / T2 (S7) — deferred sales missing stock («falta stock»).
    if (input.hasStockShortage) {
      andClauses.push({ stockShortages: { some: {} } });
    }

    if (input.paymentMethod?.length) {
      const somePaymentMethod = {
        payments: { some: { method: { in: input.paymentMethod } } },
      };
      andClauses.push(
        input.paymentMethodIncludeNull
          ? { OR: [somePaymentMethod, { payments: { none: {} } }] }
          : somePaymentMethod,
      );
    } else if (input.paymentMethodIncludeNull) {
      andClauses.push({ payments: { none: {} } });
    }

    return andClauses.length === 1 ? andClauses[0] : { AND: andClauses };
  }

  async findManyConfirmed(
    input: SalesListExtendedFilter & {
      page: number;
      limit: number;
      sortBy: 'confirmedAt' | 'totalCents' | 'createdAt' | 'debtCents';
      sortOrder: 'asc' | 'desc';
    },
  ) {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();
    const where = this.buildExtendedWhere(input);
    // Stable order: the sort column, then confirmedAt, then id, all in the
    // requested direction. `debtCents` sorts by the generated open debt so
    // canceled sales with a kept stored debt sort as 0.
    const order = input.sortOrder;
    const orderBy: Prisma.SaleOrderByWithRelationInput[] = [
      { confirmedAt: order },
      { id: order },
    ];
    if (input.sortBy === 'debtCents') {
      orderBy.unshift({ openDebtCents: order });
    } else if (input.sortBy !== 'confirmedAt') {
      orderBy.unshift({ [input.sortBy]: order });
    }

    const rows = await prisma.sale.findMany({
      where,
      include: {
        // bot-sale-cancel / T4.1 — + the store credit balance (doc 74).
        customer: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            storeCreditBalanceCents: true,
          },
        },
        user: { select: { id: true, name: true } },
        seller: { select: { id: true, name: true } },
        payments: { select: { method: true }, orderBy: { createdAt: 'asc' } },
        // reserved-stock / T2 (S7) — row flag `hasStockShortage`.
        stockShortages: { select: { id: true }, take: 1 },
        // Live source address, same query, only for `sourceStatus`.
        ...liveShippingAddressSourceSelect,
        // pos-orders-shipping / T4 (§10.3) — the current (newest) shipment
        // and its newest event for the row `order.shipment`.
        shipments: {
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 1,
          select: {
            id: true,
            status: true,
            provider: true,
            carrier: true,
            trackingNumber: true,
            createdAt: true,
            // T6 — `request_pickup` row action; `lastTrackedAt` (FE).
            pickupStatus: true,
            lastTrackedAt: true,
            events: {
              orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
              take: 1,
              select: SHIPMENT_EVENT_SELECT,
            },
          },
        },
      },
      orderBy,
      skip: (input.page - 1) * input.limit,
      take: input.limit,
    });
    const previews = await this.findItemsPreview(
      tenantId,
      rows.map((row) => row.id),
    );

    return rows.map((row) => ({
      id: row.id,
      folio: row.folio,
      status: row.status,
      // pay-in-store-pickup / T5 (S7) — real channel + cancel reason per row.
      channel: row.channel,
      cancelReason: row.cancelReason ?? null,
      // bot-sale-cancel / T1 (S6) — BOT | POS | SYSTEM; null otherwise.
      canceledVia: row.canceledVia ?? null,
      // reserved-stock / T2 (S7) — some line misses stock.
      hasStockShortage: rowHasStockShortage(row),
      paymentStatus: row.paymentStatus,
      deliveryStatus: row.deliveryStatus,
      totalCents: row.totalCents,
      debtCents: row.debtCents ?? 0,
      confirmedAt: row.confirmedAt,
      dueDate: row.dueDate ? row.dueDate.toISOString() : null,
      customer: row.customer
        ? {
            id: row.customer.id,
            name: row.customer.lastName
              ? `${row.customer.firstName} ${row.customer.lastName}`
              : row.customer.firstName,
            storeCreditBalanceCents: row.customer.storeCreditBalanceCents,
          }
        : null,
      cashier: row.user,
      seller: row.seller,
      paymentMethods: [...new Set(row.payments.map((p) => p.method))],
      shippingAddress: toSaleShippingAddressView(row, tenantId),
      // pay-in-store-pickup / T1 — null unless the bot declared IN_STORE.
      // T6 (S10) — kept on a CANCELED sale, plus `expiredAt`.
      hold: toStaffSaleHoldView(row),
      itemsPreview: previews.get(row.id)?.items ?? [],
      itemsCount: previews.get(row.id)?.count ?? 0,
      // pos-orders-shipping / T3 (§10.3) — null for a counter/bot sale.
      order: toOrderListFacts(row),
    }));
  }

  /**
   * sales-history-redesign S1 (contract §1) — ONE query for the whole page:
   * the first 3 lines of each sale (`createdAt`, then `id`) plus its line
   * count, via window functions over the page's sale ids (≤ 100). Raw SQL
   * bypasses the CLS tenant extension, so `"tenantId"` scopes explicitly.
   * An empty page runs no query.
   */
  private async findItemsPreview(
    tenantId: string,
    saleIds: string[],
  ): Promise<Map<string, { items: SaleListItemPreview[]; count: number }>> {
    const bySale = new Map<
      string,
      { items: SaleListItemPreview[]; count: number }
    >();
    if (saleIds.length === 0) return bySale;
    const rows = await this.tenantPrisma.getClient().$queryRaw<
      Array<{
        saleId: string;
        productName: string;
        variantName: string | null;
        quantity: number;
        itemsCount: number;
      }>
    >(Prisma.sql`
      SELECT "saleId", "productName", "variantName", "quantity", "itemsCount"
      FROM (
        SELECT
          "saleId", "productName", "variantName", "quantity",
          ROW_NUMBER() OVER (PARTITION BY "saleId" ORDER BY "createdAt", "id") AS "rn",
          COUNT(*) OVER (PARTITION BY "saleId")::int AS "itemsCount"
        FROM "sale_items"
        WHERE "tenantId" = ${tenantId}
          AND "saleId" IN (${Prisma.join(saleIds)})
      ) AS "ranked"
      WHERE "rn" <= 3
      ORDER BY "saleId", "rn"
    `);
    for (const row of rows) {
      const entry = bySale.get(row.saleId) ?? {
        items: [],
        count: Number(row.itemsCount),
      };
      entry.items.push({
        productName: row.productName,
        variantName: row.variantName,
        quantity: row.quantity,
      });
      bySale.set(row.saleId, entry);
    }
    return bySale;
  }

  /**
   * GET /sales `pagination.total` + `filterSummary` — one aggregate with the
   * exact WHERE that `findManyConfirmed` pages over (`buildExtendedWhere`:
   * base filters, explicit status override, folio, ranges, payment method),
   * through the same tenant-scoped client, so the totals cannot drift from
   * the rows. Debt sums `openDebtCents` (canceled sales count as 0).
   */
  async aggregateManyConfirmed(input: SalesListExtendedFilter): Promise<{
    count: number;
    totalCents: number;
    debtCents: number;
  }> {
    const prisma = this.tenantPrisma.getClient();
    const result = await prisma.sale.aggregate({
      where: this.buildExtendedWhere(input),
      _count: { _all: true },
      _sum: { totalCents: true, openDebtCents: true },
    });

    return {
      count: result._count._all,
      // Prisma sends `null`, not `0`, when zero rows match.
      totalCents: result._sum.totalCents ?? 0,
      debtCents: result._sum.openDebtCents ?? 0,
    };
  }

  async countConfirmed(input: SalesListBaseFilter): Promise<number> {
    const prisma = this.tenantPrisma.getClient();
    return prisma.sale.count({ where: this.buildBaseWhere(input) });
  }

  /**
   * Customer sales history — WU backend summary block. Single Prisma
   * `aggregate` call replaces the dedicated `countConfirmed` query in
   * the `listSales` parallel block: returns the sales count PLUS the
   * `totalCents` and `debtCents` sums so the GET /sales `summary`
   * block can ship with no extra DB roundtrip.
   *
   * Same base filters as `countConfirmed` (`buildBaseWhere` — confirmed
   * only, customerId + cashier + date range honored). Extended filters
   * are intentionally NOT included so `summary.salesCount === counts.all`
   * keeps the KPI-count semantics (see the "ignores extended filters for
   * KPI count methods" regression guard). `pagination.total` is NOT this
   * value: it comes from `aggregateManyConfirmed` over the page filters.
   *
   * Null normalization: Prisma returns `_sum: { totalCents: null,
   * debtCents: null }` (NOT zero) when zero rows match the WHERE.
   * The wire contract is `number` (never null), so the adapter maps
   * both to 0 before returning.
   */
  async aggregateSummaryConfirmed(input: SalesListBaseFilter): Promise<{
    salesCount: number;
    totalSoldCents: number;
    outstandingDebtCents: number;
  }> {
    const prisma = this.tenantPrisma.getClient();
    const result = await prisma.sale.aggregate({
      where: this.buildBaseWhere(input),
      _count: { _all: true },
      _sum: { totalCents: true, debtCents: true },
    });

    return {
      salesCount: result._count._all,
      // Prisma sends `null`, not `0`, when zero rows match. Normalize
      // both sums so the wire contract is `number` (never null).
      totalSoldCents: result._sum.totalCents ?? 0,
      outstandingDebtCents: result._sum.debtCents ?? 0,
    };
  }

  async groupByPaymentStatusConfirmed(input: SalesListBaseFilter): Promise<
    Array<{
      paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT' | null;
      _count: { _all: number };
    }>
  > {
    const prisma = this.tenantPrisma.getClient();
    const grouped = await prisma.sale.groupBy({
      by: ['paymentStatus'],
      where: this.buildBaseWhere(input),
      _count: { _all: true },
    });

    return grouped as Array<{
      paymentStatus: 'PAID' | 'PARTIAL' | 'CREDIT' | null;
      _count: { _all: number };
    }>;
  }

  async countNotDeliveredConfirmed(
    input: SalesListBaseFilter,
  ): Promise<number> {
    const prisma = this.tenantPrisma.getClient();
    return prisma.sale.count({
      where: {
        ...this.buildBaseWhere(input),
        NOT: { deliveryStatus: 'DELIVERED' },
      },
    });
  }

  /**
   * sales-history-redesign S3 (contract §7) — one aggregate over the base
   * filters (CONFIRMED by default) narrowed to the overdue predicate; see the
   * port doc. `openDebtCents` is the generated open-debt column (read only).
   */
  async aggregateOverdueConfirmed(
    input: SalesListBaseFilter,
    overdueBefore: Date,
  ): Promise<{ count: number; debtCents: number; oldestDueDate: Date | null }> {
    const prisma = this.tenantPrisma.getClient();
    const result = await prisma.sale.aggregate({
      where: {
        AND: [
          this.buildBaseWhere(input),
          { openDebtCents: { gt: 0 }, dueDate: { lt: overdueBefore } },
        ],
      },
      _count: { _all: true },
      _sum: { openDebtCents: true },
      _min: { dueDate: true },
    });
    return {
      count: result._count._all,
      debtCents: result._sum.openDebtCents ?? 0,
      oldestDueDate: result._min.dueDate ?? null,
    };
  }

  /**
   * sales-history-redesign S4 (contract §5.2) — see the port doc. Same
   * clock normalization as the analytics daily series: the stored
   * `timestamp(3)` is the UTC wall clock, so buckets use `"confirmedAt" AT
   * TIME ZONE 'UTC' AT TIME ZONE <zone>` and bounds `(<day>::timestamp AT
   * TIME ZONE <zone>) AT TIME ZONE 'UTC'`. Raw SQL: explicit tenant predicate.
   */
  async findMonthlyConfirmedByCustomer(input: {
    customerId: string;
    from: string;
    to: string;
    timeZone: string;
  }): Promise<Array<{ month: string; saleCount: number; totalCents: number }>> {
    const tenantId = this.requireTenantId();
    const rows = await this.tenantPrisma.getClient().$queryRaw<
      Array<{ month: string; saleCount: number; totalCents: bigint }>
    >(Prisma.sql`
      SELECT
        to_char(("confirmedAt" AT TIME ZONE 'UTC' AT TIME ZONE ${input.timeZone}), 'YYYY-MM') AS "month",
        COUNT(*)::int AS "saleCount",
        COALESCE(SUM("totalCents"), 0)::bigint AS "totalCents"
      FROM "sales"
      WHERE "tenantId" = ${tenantId}
        AND "customerId" = ${input.customerId}
        AND "status" = 'CONFIRMED'
        AND "confirmedAt" IS NOT NULL
        AND "confirmedAt" >= ((${input.from}::date::timestamp AT TIME ZONE ${input.timeZone}) AT TIME ZONE 'UTC')
        AND "confirmedAt" < ((${input.to}::date::timestamp AT TIME ZONE ${input.timeZone}) AT TIME ZONE 'UTC')
      GROUP BY 1
      ORDER BY 1
    `);
    return rows.map((row) => ({
      month: row.month,
      saleCount: Number(row.saleCount),
      totalCents: Number(row.totalCents),
    }));
  }

  /**
   * pending-refund-obligations / prf-2 — tenant-scoped page of PENDING
   * refund obligations (see the port method doc).
   *
   * Tenant isolation is enforced in two layers: `SaleRefund` is in
   * `TENANT_SCOPED_MODELS`, so the tenant-scoped client injects `tenantId`
   * into the read, AND the explicit `tenantId` in the top-level `where`
   * pins the predicate even if the allowlist entry were ever removed.
   * `status: 'PENDING'` and the cross-column `amountCents > settledCents`
   * predicate are top-level, so fully settled obligations leave the
   * queue; no nested relation is included (it would need its own filter).
   */
  async findManyPendingRefunds(
    input: PendingRefundPageInput,
  ): Promise<PendingSaleRefundRecord[]> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();

    const rows = await prisma.saleRefund.findMany({
      where: {
        tenantId,
        status: 'PENDING',
        amountCents: { gt: prisma.saleRefund.fields.settledCents },
      },
      select: {
        id: true,
        saleId: true,
        method: true,
        amountCents: true,
        settledCents: true,
        reason: true,
        status: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      skip: (input.page - 1) * input.limit,
      take: input.limit,
    });

    return rows.map((row) => ({
      id: row.id,
      saleId: row.saleId,
      method: toDomainRefundMethod(row.method),
      amountCents: row.amountCents,
      settledCents: row.settledCents,
      outstandingCents: row.amountCents - row.settledCents,
      reason: row.reason,
      status: 'PENDING',
      createdAt: row.createdAt,
    }));
  }

  /**
   * pending-refund-obligations / prf-2 — total PENDING obligations with a
   * positive outstanding balance for the current tenant. Shares the exact
   * `{ tenantId, status: 'PENDING', amountCents > settledCents }`
   * predicate of `findManyPendingRefunds` so pagination totals cannot
   * drift from the listed rows.
   */
  async countPendingRefunds(): Promise<number> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();

    return prisma.saleRefund.count({
      where: {
        tenantId,
        status: 'PENDING',
        amountCents: { gt: prisma.saleRefund.fields.settledCents },
      },
    });
  }

  /** rfs-2 — atomic append. Ordering: ambient-tx guard → tenant + amount
   * guards → tenant-qualified `FOR UPDATE` lock → ledger re-sum under that
   * lock (authoritative over the cached counter) → append → counter rewrite.*/
  async settleRefund(
    input: SettleRefundInput,
  ): Promise<RefundSettlementResult> {
    if (!this.tenantPrisma.isInTransaction()) {
      throw new Error('settleRefund requires runInTransaction()');
    }

    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();

    if (input.amountCents <= 0)
      this.failSettlement('INVALID_SETTLEMENT_AMOUNT');

    const lockedRows = await prisma.$queryRaw<
      {
        id: string;
        saleId: string;
        amountCents: number;
        settledCents: number;
      }[]
    >`
      SELECT "id", "saleId", "amountCents", "settledCents"
      FROM "sale_refunds"
      WHERE "id" = ${input.refundId} AND "tenantId" = ${tenantId}
      FOR UPDATE
    `;
    const obligation = lockedRows[0];

    if (!obligation) this.failSettlement('REFUND_NOT_FOUND');

    const ledger = await prisma.saleRefundSettlement.aggregate({
      where: { saleRefundId: input.refundId, tenantId },
      _sum: { amountCents: true },
    });
    const settledCents = ledger._sum.amountCents ?? 0;
    const outstandingCents = obligation.amountCents - settledCents;

    if (outstandingCents <= 0) this.failSettlement('REFUND_ALREADY_SETTLED');
    // bot-sale-cancel / T3 (doc 74 §5.6) — the remaining amount travels with
    // the error, under `details` (mirrored at the root, like every detail of
    // the filter's flat envelope).
    if (input.amountCents > outstandingCents)
      this.failSettlement('SETTLEMENT_EXCEEDS_REFUND', {
        remainingCents: outstandingCents,
        details: { remainingCents: outstandingCents },
      });

    const settlementId = randomUUID();
    await prisma.saleRefundSettlement.create({
      data: {
        id: settlementId,
        tenantId,
        saleRefundId: input.refundId,
        settledByUserId: input.settledByUserId,
        amountCents: input.amountCents,
        method: input.method.toUpperCase() as
          | 'CASH'
          | 'CARD_CREDIT'
          | 'CARD_DEBIT'
          | 'TRANSFER'
          | 'VOUCHER'
          | 'OTHER'
          | 'CREDIT'
          | 'BANK_TRANSFER',
        reference: input.reference,
        settledAt: input.settledAt,
      },
    });

    // bot-sale-cancel / T3 (doc 74 §5.3) — the SETTLEMENT history row.
    const actor = input.settledByUserId
      ? await prisma.user.findUnique({
          where: { id: input.settledByUserId },
          select: { name: true },
        })
      : null;
    await prisma.saleRefundEvent.create({
      data: {
        tenantId,
        saleRefundId: input.refundId,
        action: 'SETTLEMENT',
        actorUserId: input.settledByUserId,
        actorName: actor?.name ?? null,
        after: {
          amountCents: input.amountCents,
          method: input.method,
          reference: input.reference,
        },
      },
    });

    const cumulativeSettledCents = settledCents + input.amountCents;
    // bot-sale-cancel / T2 — every change moves the refund's version.
    const updated = await prisma.saleRefund.update({
      where: { id: input.refundId, tenantId },
      data: { settledCents: cumulativeSettledCents, version: { increment: 1 } },
      select: { version: true },
    });

    return {
      settlementId,
      saleId: obligation.saleId,
      settledCents: cumulativeSettledCents,
      outstandingCents: obligation.amountCents - cumulativeSettledCents,
      version: updated.version,
    };
  }

  async findOneWithRelations(id: string) {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();
    // The detail is readable for confirmed and canceled sales; drafts stay
    // private to the POS draft endpoints. move-sale / T2 (doc 79 §7) — a
    // MOVED sale (origin of a move) keeps its lines and payments readable.
    const sale = await prisma.sale.findFirst({
      where: {
        id,
        tenantId,
        status: { in: ['CONFIRMED', 'CANCELED', 'MOVED'] },
      },
      include: {
        // quotation-sale-conversion / T1 — provenance link (S7).
        sourceQuotation: { select: { id: true, folio: true } },
        // audit-fixes CLIENTES-07 — the sale's own price list.
        globalPriceList: { select: { id: true, name: true } },
        // bot-sale-cancel / T4 — + the store credit balance (doc 74 §7).
        customer: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            storeCreditBalanceCents: true,
          },
        },
        user: { select: { id: true, name: true } },
        seller: { select: { id: true, name: true } },
        // Live source address, same query, only for `sourceStatus`.
        ...liveShippingAddressSourceSelect,
        items: {
          select: {
            // reserved-stock / T1 — keys of the per-line hold.
            productId: true,
            variantId: true,
            productName: true,
            variantName: true,
            imageUrl: true,
            unitPriceCents: true,
            quantity: true,
            originalPriceCents: true,
            priceSource: true,
            appliedPriceListId: true,
            discountType: true,
            discountValue: true,
            discountAmountCents: true,
            discountTitle: true,
            prePriceCentsBeforeDiscount: true,
            // WU3 — the persisted exact BXGY promo percent surfaced on the
            // confirmed detail wire, next to rewardKind.
            rewardDiscountPercent: true,
            // WU2 — needed by the column-derived `isBuyXGetYReward()`
            // discriminator the receipt mapper re-derives on the wire
            // path (design.md Decision 6). The mapper previously omitted
            // this select; BXGY rows would have rendered as GROSS because
            // `promotionId` came back undefined and the predicate failed.
            promotionId: true,
            // WU7 — D4 wire discriminator. The persisted `SaleItemRewardKind`
            // enum column. The mapper is the AUTHORITATIVE source for the
            // wire value on confirmed-sale rows: the column shape is
            // byte-identical for BUY_X_GET_Y and ADVANCED (both reuse the
            // applyBuyXGetYReward rail with `prePriceCentsBeforeDiscount
            // === unitPriceCents + promotionId set + discountAmountCents
            // > 0`), so the column-derived `isBxgy` predicate cannot
            // distinguish the two — without this column, the wire would
            // silently relabel ADVANCED as BXGY (the Slice 1 stub bug,
            // closed by WU6 on the apply path). The mapper reads the
            // column first; the column-derived predicate is the
            // back-compat fallback for pre-migration rows whose column
            // is null but whose shape still matches BXGY.
            rewardKind: true,
            // customer-pets / T3 (contract §4.1) — the line's pet snapshot
            // plus the pet's CURRENT status through the FK join.
            petId: true,
            petNameSnapshot: true,
            petSpeciesSnapshot: true,
            pet: { select: { status: true } },
            // zero-price-lines / T2 — the $0.00 approval flag (gift / unpriced).
            zeroPriceKind: true,
            zeroPriceApproverUserId: true,
            zeroPriceApproverName: true,
            zeroPriceReason: true,
            // bulk-selling / T2 — scale / presentation snapshot of the line.
            quantityScale: true,
            quantityUnit: true,
            presentationId: true,
            presentationName: true,
            presentationBaseQuantity: true,
            requestedAmountCents: true,
          },
        },
        payments: {
          select: {
            id: true,
            method: true,
            amountCents: true,
            reference: true,
            metadataJson: true,
            createdAt: true,
            userId: true,
            user: { select: { id: true, name: true } },
            // linked-customers §9.7 — set only on cross-branch store credit.
            storeCreditSourceTenantId: true,
          },
          orderBy: { createdAt: 'asc' },
        },
        refunds: {
          select: {
            id: true,
            method: true,
            amountCents: true,
            settledCents: true,
            reason: true,
            status: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!sale) return null;

    // `canceledByUserId` has no Prisma relation, so the actor is resolved
    // with its own tenant-client lookup.
    const canceledBy = sale.canceledByUserId
      ? await prisma.user.findUnique({
          where: { id: sale.canceledByUserId },
          select: { id: true, name: true },
        })
      : null;

    // reserved-stock / T1 (S3) — what an AT_DELIVERY sale still holds, per
    // line (lines of one product/variant share it in line order).
    const reservedOf = await loadSaleLineHolds(
      this.tenantPrisma,
      tenantId,
      sale.id,
      sale.stockMode,
    );
    // reserved-stock / T2 (S7) — what a deferred sale is missing, per line.
    const shortageByLine = await loadSaleLineShortages(
      this.tenantPrisma,
      tenantId,
      sale.id,
      sale.stockMode,
      sale.items.map((item) => ({
        productId: item.productId,
        variantId: item.variantId,
        quantity: stockQuantityOf(item.quantity, item),
      })),
    );

    // linked-customers / T13b (§9.7) — `customer.linkedStoreCredit`.
    const linkedStoreCredit = await this.linkedStoreCreditOf([
      sale.customer?.id,
    ]);
    // linked-customers §9.7 — source sucursal of each cross-branch store
    // credit part: one batched name lookup by explicit tenant id.
    const storeCreditSourceOf = await this.storeCreditSourcesOf(
      tenantId,
      sale.payments,
    );

    return {
      id: sale.id,
      folio: sale.folio,
      status: sale.status,
      channel: sale.channel,
      register: sale.register,
      confirmedAt: sale.confirmedAt,
      dueDate: sale.dueDate,
      createdAt: sale.createdAt,
      subtotalCents: sale.subtotalCents,
      discountCents: sale.discountCents,
      shippingChargeCents: sale.shippingChargeCents ?? 0,
      fulfillmentMode: sale.fulfillmentMode ?? null,
      totalCents: sale.totalCents,
      paidCents: sale.paidCents,
      debtCents: sale.debtCents,
      changeDueCents: sale.changeDueCents,
      paymentStatus: sale.paymentStatus,
      deliveryStatus: sale.deliveryStatus,
      stockMode: sale.stockMode,
      hasStockShortage: shortageByLine.some((missing) => missing > 0),
      customer: sale.customer
        ? {
            id: sale.customer.id,
            name: sale.customer.lastName
              ? `${sale.customer.firstName} ${sale.customer.lastName}`
              : sale.customer.firstName,
            storeCreditBalanceCents: sale.customer.storeCreditBalanceCents,
            ...(linkedStoreCredit.has(sale.customer.id)
              ? { linkedStoreCredit: linkedStoreCredit.get(sale.customer.id) }
              : {}),
          }
        : null,
      cashier: sale.user,
      seller: sale.seller,
      // audit-fixes CLIENTES-07 — null = no list of its own (the service
      // resolves the default list the sale was priced with).
      priceList: sale.globalPriceList ?? null,
      // quotation-sale-conversion / T1 — present only for sales created
      // from a quotation (keeps every other detail byte-identical).
      // global-search / T5 (S10) — folio from the same nested select.
      ...(sale.sourceQuotation
        ? {
            quotationId: sale.sourceQuotation.id,
            quotationFolio: sale.sourceQuotation.folio ?? null,
          }
        : {}),
      shippingAddress: toSaleShippingAddressView(sale, tenantId),
      // pay-in-store-pickup / T1 — null unless the bot declared IN_STORE.
      // T6 (S10) — kept on a CANCELED sale, plus `expiredAt`.
      hold: toStaffSaleHoldView(sale),
      // pos-orders-shipping / T3 (§10.4) — null for a counter/bot sale.
      order: sale.deliveryMethod
        ? await loadOrderDetailFacts(this.tenantPrisma, tenantId, {
            ...sale,
            deliveryMethod: sale.deliveryMethod,
          })
        : null,
      items: sale.items.map((item, lineIndex) => {
        // Column-derived BXGY discriminator (design.md Decision 6). Same
        // predicate the domain SaleItem.isBuyXGetYReward() reads — we
        // re-derive it here from the persisted Prisma row so the wire
        // path and the domain path agree without sharing state.
        //
        // Unreachable by the per-unit PRODUCT_DISCOUNT path by invariant
        // (that path forces `unitPrice < prePrice` by ≥1 via
        // sale-item.entity.ts:267). Manual free-form discounts leave
        // `promotionId = null` and fail the first clause.
        const isBxgy =
          item.promotionId != null &&
          item.prePriceCentsBeforeDiscount != null &&
          item.unitPriceCents === item.prePriceCentsBeforeDiscount &&
          (item.discountAmountCents ?? 0) > 0;
        const bxgyRewardCents = isBxgy ? (item.discountAmountCents ?? 0) : 0;
        // WU7 — D4 wire discriminator. The persisted `rewardKind` column
        // is the AUTHORITATIVE source on confirmed-sale rows (the
        // column-derived `isBxgy` predicate is byte-identical for both
        // BXGY and ADVANCED — without the column, the wire would
        // silently mislabel ADVANCED as BXGY). The column is the
        // Prisma enum (`'BUY_X_GET_Y' | 'ADVANCED'`); we coerce it to
        // the lowercase wire shape. For pre-migration rows (column
        // null), fall back to the legacy `isBxgy ? 'buy_x_get_y' : null`
        // behavior so the contract is preserved end-to-end.
        const persistedRewardKind: 'buy_x_get_y' | 'advanced' | null =
          item.rewardKind === 'BUY_X_GET_Y'
            ? 'buy_x_get_y'
            : item.rewardKind === 'ADVANCED'
              ? 'advanced'
              : null;
        const wireRewardKind =
          persistedRewardKind ?? (isBxgy ? 'buy_x_get_y' : null);
        const reservedQuantity = reservedOf(
          item.productId,
          item.variantId,
          stockQuantityOf(item.quantity, item),
        );
        const stockShortageQuantity = shortageByLine[lineIndex] ?? 0;
        const lineColumns = bulkColumnsOf(item);
        return {
          // bulk-selling / T2 — holds are in base units (packs × base on a
          // presentation line). bulk-read-gaps — plus their display texts.
          reservedQuantity,
          reservedQuantityDisplay: lineStockDisplay(
            reservedQuantity,
            lineColumns,
          ),
          stockShortageQuantity,
          stockShortageQuantityDisplay: lineStockDisplay(
            stockShortageQuantity,
            lineColumns,
          ),
          productName: item.productName,
          variantName: item.variantName,
          imageUrl: item.imageUrl,
          unitPriceCents: item.unitPriceCents,
          quantity: item.quantity,
          discountCents: item.discountAmountCents ?? 0,
          // NET subtotal: for BXGY lines `unitPrice × qty` is GROSS (the
          // reward `R` is stored in `discountAmountCents` instead of being
          // amortized into `unitPriceCents`), so we subtract `R` to render
          // NET. For every other line the per-unit path is already NET
          // (unitPrice was reduced by the discount), so `bxgyRewardCents`
          // is zero and the subtraction is a no-op.
          subtotalCents:
            scaledLineCents(
              item.unitPriceCents,
              item.quantity,
              item.quantityScale,
            ) - bxgyRewardCents,
          originalPriceCents: item.originalPriceCents,
          priceSource: item.priceSource?.toLowerCase() as
            | 'default'
            | 'price_list'
            | 'custom'
            | null,
          appliedPriceListId: item.appliedPriceListId,
          discountType: item.discountType as 'amount' | 'percentage' | null,
          discountValue: item.discountValue,
          discountAmountCents: item.discountAmountCents,
          discountTitle: item.discountTitle,
          prePriceCentsBeforeDiscount: item.prePriceCentsBeforeDiscount,
          // WU7 — D4 wire discriminator. The persisted `SaleItemRewardKind`
          // column is the truth source on confirmed-sale rows; the
          // column-derived `isBxgy` predicate is the back-compat fallback
          // for pre-migration rows (column null). For ADVANCED rows this
          // surfaces 'advanced' — the Slice 1 stub bug, closed by WU6 on
          // the apply path and WU7 on the read path.
          rewardKind: wireRewardKind,
          // WU3 — exact BXGY reward percent (0..100). Null on non-reward
          // lines using the SAME `isBxgy` guard as `rewardKind`, so the
          // frontend shows "GRATIS" only at 100%, else the real percent.
          rewardDiscountPercent: isBxgy
            ? (item.rewardDiscountPercent ?? null)
            : null,
          // WUA — surface the line's source promotion id on the wire so
          // the frontend can link a confirmed-sale line back to its
          // catalog promo card without inferring it from `discountTitle`.
          // Null on plain lines (no promotion applied) and on lines with
          // a free-form seller discount. Coerce undefined → null so the
          // wire contract is `string | null` (never undefined).
          promotionId: item.promotionId ?? null,
          // customer-pets / T3 — `{id,name,species,status}` or null.
          pet: toSaleLinePetView({
            petId: item.petId,
            petNameSnapshot: item.petNameSnapshot,
            petSpeciesSnapshot: item.petSpeciesSnapshot,
            petStatus: item.pet?.status ?? null,
          }),
          // zero-price-lines / T2 — «Regalo» / «Sin precio» with who approved.
          zeroPriceApproval: zeroPriceApprovalOf(item),
          // bulk-selling / T2 (S6) — quantityScale / displayUnit /
          // quantityDisplay / presentation / stockQuantity of the line.
          ...bulkLineView(item.quantity, lineColumns),
        };
      }),
      payments: sale.payments.map((payment) => {
        // Custom Payment Methods (custom-payment-methods / WU2 — D10):
        // surface the catalog snapshot under the dedicated
        // `metadataJson.catalog` key. Legacy rows have NO `catalog`
        // key — `extractCatalogSnapshot` returns null and all three
        // wire fields stay null so `getSaleDetail` can omit them on
        // the wire (matches the spec scenario "Legacy rows fall back
        // to base-category label"). The bot reviewer path's `origin`
        // key is untouched.
        const catalogSnapshot = extractCatalogSnapshot(payment.metadataJson);
        return {
          paymentId: payment.id,
          method: payment.method,
          amountCents: payment.amountCents,
          tenderedCents: payment.amountCents,
          changeCents: 0,
          reference:
            payment.reference ?? extractLegacyReference(payment.metadataJson),
          paidAt: payment.createdAt,
          createdAt: payment.createdAt,
          userId: payment.userId,
          user: payment.user,
          paymentMethodId: catalogSnapshot?.paymentMethodId ?? null,
          paymentMethodName: catalogSnapshot?.name ?? null,
          paymentMethodSubtitle: catalogSnapshot?.subtitle ?? null,
          storeCreditSource: storeCreditSourceOf(
            payment.storeCreditSourceTenantId,
          ),
        };
      }),
      canceledAt: sale.canceledAt,
      cancelReason: sale.cancelReason,
      // audit-fixes D8.
      cancelNote: sale.cancelNote ?? null,
      // bot-sale-cancel / T1 (S6).
      canceledVia: sale.canceledVia ?? null,
      canceledBy,
      refunds: (sale.refunds ?? []).map((refund) => ({
        id: refund.id,
        method: toDomainRefundMethod(refund.method),
        amountCents: refund.amountCents,
        settledCents: refund.settledCents,
        outstandingCents: refund.amountCents - refund.settledCents,
        reason: refund.reason,
        status: refund.status,
        createdAt: refund.createdAt,
      })),
    };
  }

  /**
   * Charge-slot acquire. Thin delegate to the shared `acquireIdempotency`
   * core with `operation='sale_charge'`, so the POS charge path inherits the
   * conflict-safe ambient-transaction branch below and keeps the exact same
   * discriminated-union contract as payment / cancel / bot / settlement.
   */
  async acquireChargeIdempotency(
    saleId: string,
    key: string,
    requestHash: string,
  ): Promise<
    | { kind: 'acquired'; token: string }
    | { kind: 'replay'; payload: unknown }
    | { kind: 'conflict' }
    | { kind: 'in_flight' }
  > {
    return this.acquireIdempotency('sale_charge', saleId, key, requestHash);
  }

  async markChargeIdempotencySucceeded(
    token: string,
    saleId: string,
    payload: unknown,
  ): Promise<void> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();

    await prisma.saleIdempotency.updateMany({
      where: {
        id: token,
        tenantId,
      },
      data: {
        status: 'SUCCEEDED',
        responseJson: payload as Prisma.InputJsonValue,
        saleId,
      },
    });
  }

  async acquirePaymentIdempotency(
    saleId: string,
    key: string,
    requestHash: string,
  ) {
    return this.acquireIdempotency('sale_payment', saleId, key, requestHash);
  }

  async markPaymentIdempotencySucceeded(
    token: string,
    saleId: string,
    payload: unknown,
  ): Promise<void> {
    return this.markIdempotencySucceeded(token, saleId, payload);
  }

  /** pos-orders-shipping / T3 — `sale_handover` slot (in the handover tx). */
  async acquireHandoverIdempotency(
    saleId: string,
    key: string,
    requestHash: string,
  ) {
    return this.acquireIdempotency('sale_handover', saleId, key, requestHash);
  }

  async markHandoverIdempotencySucceeded(
    token: string,
    saleId: string,
    payload: unknown,
  ): Promise<void> {
    return this.markIdempotencySucceeded(token, saleId, payload);
  }

  async markPickupHandedOver(saleId: string): Promise<boolean> {
    const written = await this.tenantPrisma.getClient().sale.updateMany({
      where: {
        id: saleId,
        tenantId: this.requireTenantId(),
        status: 'CONFIRMED',
        deliveryStatus: 'PENDING',
        // reserved-stock / T2 — a bot PICKUP sale is handed over too.
        OR: [
          { deliveryMethod: 'STORE_PICKUP' },
          { channel: 'ONLINE', fulfillmentMode: 'PICKUP' },
        ],
      },
      data: { deliveryStatus: 'DELIVERED' },
    });
    return written.count === 1;
  }

  /**
   * customer-collection / T2 — `customer_collection` slot. Called INSIDE the
   * collection transaction, so the conflict-safe branch applies and a
   * rejected collection rolls the slot back. `saleId` stays null on success
   * too: one collection spans several sales.
   */
  async acquireCollectionIdempotency(key: string, requestHash: string) {
    return this.acquireIdempotency(
      'customer_collection',
      null,
      key,
      requestHash,
    );
  }

  /**
   * Exactly one slot row must turn SUCCEEDED; anything else throws so the
   * collection transaction rolls the money back instead of leaving a
   * collection whose key would stay IN_FLIGHT (or mark someone else's row).
   */
  async markCollectionIdempotencySucceeded(
    token: string,
    payload: unknown,
  ): Promise<void> {
    const { count } = await this.tenantPrisma
      .getClient()
      .saleIdempotency.updateMany({
        where: {
          id: token,
          tenantId: this.requireTenantId(),
          operation: 'customer_collection',
        },
        data: {
          status: 'SUCCEEDED',
          responseJson: payload as Prisma.InputJsonValue,
        },
      });
    if (count !== 1) {
      throw new Error(
        `COLLECTION_IDEMPOTENCY_NOT_MARKED: ${count} slot rows updated for ${token}`,
      );
    }
  }

  async acquireCancellationIdempotency(
    saleId: string,
    key: string,
    requestHash: string,
  ) {
    return this.acquireIdempotency('sale_cancel', saleId, key, requestHash);
  }

  /**
   * bot-sale-cancel / T1 (S2) — see the port doc. Only valid inside the
   * cancel transaction: the conflict-safe insert is what makes a refusal
   * release the key (it rolls back with everything else).
   */
  async acquireBotCancellationIdempotency(key: string, requestHash: string) {
    if (!this.tenantPrisma.isInTransaction()) {
      throw new Error(
        'acquireBotCancellationIdempotency requires runInTransaction()',
      );
    }
    return this.acquireIdempotency('bot_sale_cancel', null, key, requestHash);
  }

  async markCancellationIdempotencySucceeded(
    token: string,
    saleId: string,
    payload: unknown,
  ): Promise<void> {
    return this.markIdempotencySucceeded(token, saleId, payload);
  }

  /**
   * pay-in-store-pickup / T6 (S11) — POST /sales/:id/hold/expire slot. The
   * caller acquires it INSIDE its transaction (conflict-safe branch), so a
   * rejected expiry rolls the slot back with everything else. The slot is
   * written WITHOUT its `saleId` (an unknown or foreign id must answer 404
   * SALE_NOT_FOUND, not trip the FK); the request hash binds the sale and
   * the success stamp sets `saleId`.
   */
  async acquireHoldExpireIdempotency(key: string, requestHash: string) {
    return this.acquireIdempotency('sale_hold_expire', null, key, requestHash);
  }

  async markHoldExpireIdempotencySucceeded(
    token: string,
    saleId: string,
    payload: unknown,
  ): Promise<void> {
    return this.markIdempotencySucceeded(token, saleId, payload);
  }

  /**
   * Q3 / WU2 — Bot sale registration idempotency acquire. Delegates to
   * the widened private `acquireIdempotency` helper with
   * `operation='bot_sale_register'` and `saleId=null` (D8 — the saleId
   * is only known after `confirmBotSale` runs). The bot path uses the
   * SAME atomic `create → P2002 → re-read` flow as the POS charge path,
   * so all four outcome semantics are inherited verbatim — see
   * `acquireIdempotency` for the discriminated-union contract.
   */
  async acquireSaleRegistrationIdempotency(
    key: string,
    requestHash: string,
  ): Promise<
    | { kind: 'acquired'; token: string }
    | { kind: 'replay'; payload: unknown }
    | { kind: 'conflict' }
    | { kind: 'in_flight' }
  > {
    return this.acquireIdempotency('bot_sale_register', null, key, requestHash);
  }

  /**
   * Q3 / WU2 — Stamp the `bot_sale_register` slot SUCCEEDED after
   * `confirmBotSale` returns. Thin delegate to `markIdempotencySucceeded`
   * so the success marker stays byte-identical to the POS charge /
   * payment / cancel paths.
   */
  async markSaleRegistrationIdempotencySucceeded(
    token: string,
    saleId: string,
    payload: unknown,
  ): Promise<void> {
    return this.markIdempotencySucceeded(token, saleId, payload);
  }

  async releaseSaleRegistrationIdempotency(token: string): Promise<void> {
    await this.tenantPrisma.getClient().saleIdempotency.deleteMany({
      where: {
        id: token,
        tenantId: this.requireTenantId(),
        operation: 'bot_sale_register',
        status: 'IN_FLIGHT',
      },
    });
  }

  /**
   * rfs-2 — idempotency acquire; `saleId` stays null until success. A
   * colliding IN_FLIGHT slot is reclaimed ONLY when the full slot identity
   * (tenant + operation + key + requestHash) matches AND `updatedAt` predates
   * the lease, then acquisition retries exactly once.
   */
  async acquireSettlementIdempotency(
    refundId: string,
    key: string,
    requestHash: string,
  ): Promise<
    | { kind: 'acquired'; token: string }
    | { kind: 'replay'; payload: unknown }
    | { kind: 'conflict' }
    | { kind: 'in_flight' }
  > {
    const operation = 'sale_refund_settlement';
    const compositeKey = `refund:settle:${refundId}:${key}`;
    const outcome = await this.acquireIdempotency(
      operation,
      null,
      compositeKey,
      requestHash,
    );
    if (outcome.kind !== 'in_flight') return outcome;

    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();
    const reclaimable = await prisma.saleIdempotency.deleteMany({
      where: {
        tenantId,
        operation,
        key: compositeKey,
        requestHash,
        status: 'IN_FLIGHT',
        updatedAt: { lt: new Date(Date.now() - SETTLEMENT_LEASE_TTL_MS) },
      },
    });
    if (reclaimable.count === 0) return outcome;

    return this.acquireIdempotency(operation, null, compositeKey, requestHash);
  }

  /**
   * rfs-2 — release an acquired settlement token after the guarded transaction
   * rolled back. Quadruple-qualified (tenant + operation + token + IN_FLIGHT)
   * so a committed SUCCEEDED stamp is never deleted.
   */
  async releaseSettlementIdempotency(token: string): Promise<void> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();
    await prisma.saleIdempotency.deleteMany({
      where: {
        id: token,
        tenantId,
        operation: 'sale_refund_settlement',
        status: 'IN_FLIGHT',
      },
    });
  }

  /**
   * rfs-2 (R3/R4) — fencing CAS: token + tenant + operation + IN_FLIGHT MUST
   * match exactly one row. A reclaimed former owner matches zero and throws,
   * rolling back its settlement from inside its own transaction.
   */
  async markSettlementIdempotencySucceeded(
    token: string,
    saleId: string,
    payload: unknown,
  ): Promise<void> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();
    const fenced = await prisma.saleIdempotency.updateMany({
      where: {
        id: token,
        tenantId,
        operation: 'sale_refund_settlement',
        status: 'IN_FLIGHT',
      },
      data: {
        status: 'SUCCEEDED',
        responseJson: payload as Prisma.InputJsonValue,
        saleId,
      },
    });
    if (fenced.count !== 1) {
      throw new BusinessRuleViolationError(
        'IDEMPOTENCY_KEY_IN_FLIGHT',
        'IDEMPOTENCY_KEY_IN_FLIGHT',
      );
    }
  }

  /**
   * Shared idempotency acquire. Two branches with one externally consumed
   * outcome:
   *
   * - AMBIENT TRANSACTION (`isInTransaction()`): insert with
   *   `createMany({ skipDuplicates: true })` (INSERT ... ON CONFLICT DO
   *   NOTHING) plus an explicitly generated UUID. A plain
   *   `create → catch P2002` CANNOT be used here: PostgreSQL aborts the
   *   WHOLE transaction on the unique violation (25P02), so even a NORMAL
   *   retry against a completed slot poisons the transaction and the
   *   follow-up replay read fails. The conflict-safe insert never raises,
   *   so the row stays inside the caller's transaction and rolls back
   *   together with a rejected session fence or tender. See
   *   `acquireIdempotencyInAmbientTransaction`.
   *
   * - LEGACY / UNBOUND: the untouched autocommit
   *   `create → catch P2002 → re-read` flow. A client that does not expose
   *   the conflict-safe insert also falls back to it.
   */
  private async acquireIdempotency(
    operation: IdempotencyOperation,
    saleId: string | null,
    key: string,
    requestHash: string,
  ): Promise<IdempotencyAcquireOutcome> {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();

    if (this.canInsertIdempotencyConflictSafe(prisma)) {
      return this.acquireIdempotencyInAmbientTransaction(
        prisma,
        tenantId,
        operation,
        saleId,
        key,
        requestHash,
      );
    }

    try {
      const created = await prisma.saleIdempotency.create({
        data: {
          tenantId,
          operation,
          key,
          requestHash,
          status: 'IN_FLIGHT',
          saleId,
        },
      });

      return { kind: 'acquired', token: created.id };
    } catch (error) {
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError) &&
        !(typeof error === 'object' && error !== null && 'code' in error)
      ) {
        throw error;
      }

      const prismaCode =
        error instanceof Prisma.PrismaClientKnownRequestError
          ? error.code
          : String((error as { code?: string }).code ?? '');
      if (prismaCode !== 'P2002') {
        throw error;
      }

      return this.resolveIdempotencyOutcome(
        prisma,
        tenantId,
        operation,
        key,
        requestHash,
      );
    }
  }

  /**
   * T4/T6 (S5,S8) — the conflict-safe branch is reachable only INSIDE an
   * ambient transaction AND when the client exposes `createMany`. Every
   * real Prisma client does (the tenant-scoping extension forwards it
   * unchanged); a narrow fake without the delegate keeps the legacy branch
   * instead of failing the acquire. `isInTransaction()` is the same guard
   * `settleRefund` uses, so the whole bound money path shares it.
   */
  private canInsertIdempotencyConflictSafe(
    prisma: ReturnType<TenantPrismaService['getClient']>,
  ): boolean {
    // SAFETY: the generated Prisma delegate always declares `createMany`,
    // but a narrow runtime double may omit it. Widening to an optional
    // shape is the only way to PROBE availability instead of assuming it.
    const createMany = (
      prisma.saleIdempotency as unknown as { createMany?: unknown }
    ).createMany;
    return (
      this.tenantPrisma.isInTransaction() && typeof createMany === 'function'
    );
  }

  /**
   * T4/T6 (S5,S8) — conflict-safe acquire for an ambient transaction.
   * `count === 1` means this caller owns the fresh slot and gets the token
   * it generated; `count === 0` means the business key is already owned and
   * the SAME discriminated outcome is resolved by a follow-up read. The
   * settlement lease reclaim path re-enters `acquireIdempotency` unchanged,
   * so an expired slot is re-acquired through this same branch.
   */
  private async acquireIdempotencyInAmbientTransaction(
    prisma: ReturnType<TenantPrismaService['getClient']>,
    tenantId: string,
    operation: IdempotencyOperation,
    saleId: string | null,
    key: string,
    requestHash: string,
  ): Promise<IdempotencyAcquireOutcome> {
    const token = randomUUID();
    const inserted = await prisma.saleIdempotency.createMany({
      data: [
        {
          id: token,
          tenantId,
          operation,
          key,
          requestHash,
          status: 'IN_FLIGHT',
          saleId,
        },
      ],
      skipDuplicates: true,
    });

    if (inserted.count === 1) {
      return { kind: 'acquired', token };
    }

    return this.resolveIdempotencyOutcome(
      prisma,
      tenantId,
      operation,
      key,
      requestHash,
    );
  }

  /**
   * Shared post-collision read: the four outcome semantics are resolved in
   * exactly one place so the conflict-safe and legacy branches cannot drift.
   */
  private async resolveIdempotencyOutcome(
    prisma: ReturnType<TenantPrismaService['getClient']>,
    tenantId: string,
    operation: IdempotencyOperation,
    key: string,
    requestHash: string,
  ): Promise<IdempotencyAcquireOutcome> {
    const existing = await prisma.saleIdempotency.findUnique({
      where: {
        tenantId_operation_key: {
          tenantId,
          operation,
          key,
        },
      },
    });

    if (!existing) {
      throw new BusinessRuleViolationError(
        'IDEMPOTENCY_STATE_NOT_FOUND',
        'IDEMPOTENCY_STATE_NOT_FOUND',
      );
    }

    if (existing.requestHash !== requestHash) return { kind: 'conflict' };
    if (existing.status === 'SUCCEEDED' && existing.responseJson)
      return { kind: 'replay', payload: existing.responseJson };
    return { kind: 'in_flight' };
  }

  private async markIdempotencySucceeded(
    token: string,
    saleId: string,
    payload: unknown,
  ) {
    const prisma = this.tenantPrisma.getClient();
    const tenantId = this.requireTenantId();

    await prisma.saleIdempotency.updateMany({
      where: {
        id: token,
        tenantId,
      },
      data: {
        status: 'SUCCEEDED',
        responseJson: payload as Prisma.InputJsonValue,
        saleId,
      },
    });
  }

  async delete(id: string): Promise<void> {
    return this.tenantPrisma.runInTransaction(async () => {
      const prisma = this.tenantPrisma.getClient();
      const tenantId = this.requireTenantId();
      await prisma.$queryRaw`
        SELECT id
        FROM sales
        WHERE id = ${id} AND "tenantId" = ${tenantId}
        FOR UPDATE
      `;
      const row = await prisma.sale.findFirst({
        where: { id, tenantId },
        select: { id: true, status: true },
      });
      if (row && row.status !== 'DRAFT') {
        throw new BusinessRuleViolationError(
          'SALE_NOT_DRAFT',
          'SALE_NOT_DRAFT',
        );
      }
      // owner decision 2026-12-09 (#3) — «Borrar un borrador que vino de
      // una cotización: la cotización vuelve a SENT». Every discard of a
      // DRAFT goes through here (DELETE /sales/drafts/:id — the POS «Cerrar
      // y descartar» — and the from-sale quotation discard), so the source
      // quotation is reverted in THIS transaction: locked after the sale
      // row (sale → quotation; a conversion only locks the quotation and
      // inserts a new sale, so the order cannot invert), flipped back to
      // SENT with no link and no conversion stamp, then the sale goes. A
      // quotation that expired meanwhile still goes back to SENT: its own
      // lazy expiry refuses the next conversion (QUOTATION_EXPIRED). The
      // quotation module has no status audit / event nor a version column;
      // `updatedAt` is bumped. `sentAt` is kept (it was sent, or stamped at
      // conversion — audit COT-16).
      if (row) {
        const sources = await prisma.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM quotations
          WHERE "convertedSaleId" = ${id} AND "tenantId" = ${tenantId}
          FOR UPDATE
        `;
        if (sources.length > 0) {
          await prisma.quotation.updateMany({
            where: {
              id: { in: sources.map((source) => source.id) },
              tenantId,
              convertedSaleId: id,
            },
            data: {
              status: 'SENT',
              convertedSaleId: null,
              convertedAt: null,
              updatedAt: new Date(),
            },
          });
        }
      }
      await prisma.sale.delete({
        where: { id, tenantId },
      });
    });
  }
}
