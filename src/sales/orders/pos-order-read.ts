/**
 * pos-orders-shipping / T3 (S4) — the `order` block of `GET /sales/:id`
 * (contract §10.4) and of each `GET /sales` row (§10.3), plus the `actions`
 * the caller may take, computed from the order state AND the caller's
 * permissions so the POS does not re-implement the rules.
 *
 * Shipments arrive with slice 4 (T4): `shipments` is always `[]` and the list
 * row `shipment` always null for now; `buy_label`, `reprint_label`, … join
 * `actions` then.
 *
 * The same detail block rides on the draft reads (`GET /sales/drafts[/:id]`)
 * so the POS restores order mode after a reload; drafts have no actions.
 * `contact` tells whether the label will carry the customer's email or the
 * store's (`ShippingOrigin.contactEmail`, owner Q3); `pickupLocation` (store
 * pickup only) is the bot's `PickupLocation`, built by the same service.
 */
import { OpeningHoursService } from '../../shipping/pickup/application/opening-hours.service';
import {
  PickupLocationService,
  type PickupLocation,
} from '../../shipping/pickup/application/pickup-location.service';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { SaleDeliveryMethod } from '../domain/sale.entity';

export type OrderAction = 'handover' | 'collect_balance';

/** The CASL ability the permissions guard attaches to the request. */
export interface OrderCaller {
  can(action: string, subject: string): boolean;
}

export interface OrderActionState {
  status: string;
  deliveryMethod: SaleDeliveryMethod | null;
  deliveryStatus: string;
  openDebtCents: number;
}

export function orderActions(
  state: OrderActionState,
  caller: OrderCaller | null | undefined,
): OrderAction[] {
  if (!caller || state.deliveryMethod === null) return [];
  if (state.status !== 'CONFIRMED') return [];
  if (!caller.can('update', 'Sale')) return [];
  const actions: OrderAction[] = [];
  if (
    state.deliveryMethod === 'STORE_PICKUP' &&
    state.deliveryStatus === 'PENDING'
  ) {
    actions.push('handover');
  }
  if (state.openDebtCents > 0) actions.push('collect_balance');
  return actions;
}

const isoDate = (date: Date | null): string | null =>
  date ? date.toISOString().slice(0, 10) : null;

// ── list row ─────────────────────────────────────────────────────────────

export interface OrderListFacts {
  deliveryMethod: SaleDeliveryMethod;
  pickupBy: string | null;
  openDebtCents: number;
}

export interface OrderListView extends OrderListFacts {
  shipment: null;
  actions: OrderAction[];
}

export function toOrderListFacts(row: {
  deliveryMethod: SaleDeliveryMethod | null;
  pickupBy: Date | null;
  openDebtCents: number;
}): OrderListFacts | null {
  if (row.deliveryMethod === null) return null;
  return {
    deliveryMethod: row.deliveryMethod,
    pickupBy: isoDate(row.pickupBy),
    openDebtCents: row.openDebtCents,
  };
}

// ── detail ───────────────────────────────────────────────────────────────

export interface OrderDetailFacts {
  deliveryMethod: SaleDeliveryMethod;
  pickupBy: Date | null;
  shippingAddressId: string | null;
  customerEmail: string | null;
  storeEmailConfigured: boolean;
  /** STORE_PICKUP only; null otherwise. */
  pickupLocation: PickupLocation | null;
  selectedShippingOptionId: string | null;
  shippingChargeCents: number;
  shippingChargeComputedCents: number | null;
  shippingInsuranceChargedToCustomer: boolean | null;
  quote: {
    id: string;
    expiresAt: Date;
    options: unknown;
    ownRoute: unknown;
  } | null;
  adjustments: Array<{
    kind: 'CHARGE' | 'PACKAGE_OVERRIDE';
    previousCents: number | null;
    newCents: number | null;
    reason: string;
    userId: string;
    userName: string | null;
    createdAt: Date;
  }>;
}

export interface OrderShippingView {
  quoteId: string;
  quoteExpiresAt: string;
  selectedOptionId: string | null;
  provider: string | null;
  carrier: string | null;
  service: string | null;
  etaDays: number | null;
  costCents: number | null;
  creditCents: number | null;
  insuranceCostCents: number | null;
  insuranceChargedToCustomer: boolean | null;
  computedChargeCents: number | null;
  chargeCents: number;
  adjustments: Array<{
    kind: 'CHARGE' | 'PACKAGE_OVERRIDE';
    previousCents: number | null;
    newCents: number | null;
    reason: string;
    userId: string;
    userName: string | null;
    createdAt: string;
  }>;
}

export interface OrderContactView {
  customerEmail: string | null;
  /** The customer has no email: the label carries the store email (Q3). */
  usesStoreEmail: boolean;
  /** `ShippingOrigin.contactEmail` is set. */
  storeEmailConfigured: boolean;
}

export interface OrderDetailView {
  deliveryMethod: SaleDeliveryMethod;
  pickupBy: string | null;
  /** The draft/sale address the order ships to; null for STORE_PICKUP. */
  shippingAddressId: string | null;
  contact: OrderContactView;
  pickupLocation: PickupLocation | null;
  shipping: OrderShippingView | null;
  shipments: [];
  actions: OrderAction[];
}

interface StoredOptionView {
  optionId: string;
  provider: string;
  carrier: string;
  service: string;
  etaDays: number | null;
  costCents: number;
  creditCents: number;
  insuranceCostCents: number | null;
}

interface StoredOwnRouteView {
  costCents: number;
  creditCents: number;
}

/**
 * Selection, adjustments, contact and pickup location of an order sale or
 * draft (a few small reads, only for orders).
 */
export async function loadOrderDetailFacts(
  tenantPrisma: TenantPrismaService,
  tenantId: string,
  sale: {
    id: string;
    customerId: string | null;
    shippingAddressId: string | null;
    deliveryMethod: SaleDeliveryMethod;
    pickupBy: Date | null;
    shippingQuoteRecordId: string | null;
    selectedShippingOptionId: string | null;
    shippingChargeCents: number;
    shippingChargeComputedCents: number | null;
    shippingInsuranceChargedToCustomer: boolean | null;
  },
): Promise<OrderDetailFacts> {
  const prisma = tenantPrisma.getClient();
  const isPickup = sale.deliveryMethod === 'STORE_PICKUP';
  const [quote, adjustments, customer, origin, pickupLocation] =
    await Promise.all([
      sale.shippingQuoteRecordId
        ? prisma.shippingQuote.findFirst({
            where: {
              id: sale.shippingQuoteRecordId,
              tenantId,
              source: 'POS',
              saleId: sale.id,
            },
            select: {
              id: true,
              expiresAt: true,
              options: true,
              ownRoute: true,
            },
          })
        : Promise.resolve(null),
      prisma.saleShippingChargeAdjustment.findMany({
        where: { tenantId, saleId: sale.id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          kind: true,
          previousCents: true,
          newCents: true,
          reason: true,
          userId: true,
          createdAt: true,
        },
      }),
      sale.customerId
        ? prisma.customer.findFirst({
            where: { id: sale.customerId, tenantId },
            select: { email: true },
          })
        : Promise.resolve(null),
      prisma.shippingOrigin.findFirst({
        where: { tenantId },
        select: { contactEmail: true },
      }),
      isPickup
        ? new PickupLocationService(
            tenantPrisma,
            new OpeningHoursService(tenantPrisma),
          ).resolve(tenantId)
        : Promise.resolve(null),
    ]);
  const userIds = [...new Set(adjustments.map((a) => a.userId))];
  const users =
    userIds.length > 0
      ? await prisma.user.findMany({
          // T3 verify D3 — `User` is global: only members of this tenant
          // resolve a name (the users-service pattern).
          where: {
            id: { in: userIds },
            tenantMemberships: { some: { tenantId } },
          },
          select: { id: true, name: true },
        })
      : [];
  const names = new Map(users.map((u) => [u.id, u.name]));
  return {
    deliveryMethod: sale.deliveryMethod,
    pickupBy: sale.pickupBy,
    shippingAddressId: isPickup ? null : sale.shippingAddressId,
    customerEmail: customer?.email?.trim() || null,
    storeEmailConfigured: Boolean(origin?.contactEmail?.trim()),
    pickupLocation,
    selectedShippingOptionId: sale.selectedShippingOptionId,
    shippingChargeCents: sale.shippingChargeCents,
    shippingChargeComputedCents: sale.shippingChargeComputedCents,
    shippingInsuranceChargedToCustomer: sale.shippingInsuranceChargedToCustomer,
    quote,
    adjustments: adjustments.map((a) => ({
      ...a,
      userName: names.get(a.userId) ?? null,
    })),
  };
}

export function toOrderDetailView(
  facts: OrderDetailFacts,
  state: Omit<OrderActionState, 'deliveryMethod'>,
  caller: OrderCaller | null | undefined,
): OrderDetailView {
  return {
    deliveryMethod: facts.deliveryMethod,
    pickupBy: isoDate(facts.pickupBy),
    shippingAddressId: facts.shippingAddressId,
    contact: {
      customerEmail: facts.customerEmail,
      usesStoreEmail: facts.customerEmail === null,
      storeEmailConfigured: facts.storeEmailConfigured,
    },
    pickupLocation: facts.pickupLocation,
    shipping: orderShippingView(facts),
    shipments: [],
    actions: orderActions(
      { ...state, deliveryMethod: facts.deliveryMethod },
      caller,
    ),
  };
}

export function orderShippingView(
  facts: Pick<
    OrderDetailFacts,
    | 'deliveryMethod'
    | 'quote'
    | 'selectedShippingOptionId'
    | 'shippingChargeCents'
    | 'shippingChargeComputedCents'
    | 'shippingInsuranceChargedToCustomer'
    | 'adjustments'
  >,
): OrderShippingView | null {
  if (!facts.quote) return null;
  // SAFETY: POS quote JSON columns are written only by the POS order store
  // (`PosOrderWriter.insertQuote`) from these shapes.
  const options = (facts.quote.options ?? []) as StoredOptionView[];
  const ownRoute = facts.quote.ownRoute as StoredOwnRouteView | null;
  const option = options.find(
    (o) => o.optionId === facts.selectedShippingOptionId,
  );
  const isOwnRoute =
    !option && facts.deliveryMethod === 'OWN_ROUTE' && ownRoute !== null;
  return {
    quoteId: facts.quote.id,
    quoteExpiresAt: facts.quote.expiresAt.toISOString(),
    selectedOptionId: facts.selectedShippingOptionId,
    provider: option?.provider ?? null,
    carrier: option?.carrier ?? null,
    service: option?.service ?? null,
    etaDays: option?.etaDays ?? null,
    costCents: option?.costCents ?? (isOwnRoute ? ownRoute.costCents : null),
    creditCents:
      option?.creditCents ?? (isOwnRoute ? ownRoute.creditCents : null),
    insuranceCostCents: option?.insuranceCostCents ?? null,
    insuranceChargedToCustomer: facts.shippingInsuranceChargedToCustomer,
    computedChargeCents: facts.shippingChargeComputedCents,
    chargeCents: facts.shippingChargeCents,
    adjustments: facts.adjustments.map((a) => ({
      kind: a.kind,
      previousCents: a.previousCents,
      newCents: a.newCents,
      reason: a.reason,
      userId: a.userId,
      userName: a.userName,
      createdAt: a.createdAt.toISOString(),
    })),
  };
}
