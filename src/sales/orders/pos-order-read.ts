/**
 * pos-orders-shipping / T3 (S4) — the `order` block of `GET /sales/:id`
 * (contract §10.4) and of each `GET /sales` row (§10.3), plus the `actions`
 * the caller may take, computed from the order state AND the caller's
 * permissions so the POS does not re-implement the rules.
 *
 * T4 (S5): `shipments` lists the order's carrier labels (newest first,
 * events capped at 50), the list row carries the current `shipment` summary,
 * and `buy_label` / `reprint_label` / `reconcile` join `actions`, each gated
 * by its own permission (`create` / `read` / `manage:Shipment`). T5 adds
 * `refresh_tracking` (read:Shipment) while the shipment is bought and not
 * terminal; `lastEvent` reflects the ingested tracking events.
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
import {
  SHIPMENT_EVENT_SELECT,
  SHIPMENT_RECORD_SELECT,
} from './shipments/shipment-select';
import type { SaleDeliveryMethod } from '../domain/sale.entity';
import {
  EMBEDDED_EVENTS_CAP,
  isActiveShipmentStatus,
  isReconcilable,
  LABEL_STATUSES,
  toShipmentSummary,
  toShipmentView,
  type ShipmentEventRecord,
  type ShipmentRecord,
  type ShipmentStatus,
  type ShipmentSummaryView,
  type ShipmentView,
} from './shipments/shipment-view';
import { TRACKABLE_SHIPMENT_STATUSES } from './shipments/tracking/shipment-tracking';
import type { PickupInfo } from '../../shipping/pos-quotes/domain/pos-quote';
import {
  selectPickupOption,
  storedPickupInfo,
} from './shipments/shipment-pickup-rules';
import { posSupportView, type PosSupportView } from './pos-support-view';

/** T6 (§4.5) — statuses a label cancel may be asked in. */
export const CANCELLABLE_SHIPMENT_STATUSES: readonly ShipmentStatus[] = [
  'PURCHASED',
  'PICKUP_REQUESTED',
  'EXCEPTION',
  'CANCEL_REQUESTED',
];

export type OrderAction =
  | 'buy_label'
  | 'reprint_label'
  | 'refresh_tracking'
  | 'request_pickup'
  | 'cancel_label'
  | 'reconcile'
  | 'handover'
  | 'collect_balance';

/** The CASL ability the permissions guard attaches to the request. */
export interface OrderCaller {
  can(action: string, subject: string): boolean;
}

export interface OrderActionState {
  status: string;
  deliveryMethod: SaleDeliveryMethod | null;
  deliveryStatus: string;
  openDebtCents: number;
  /** T4 — the order's current (newest) shipment, null when none. */
  shipment?: {
    status: ShipmentStatus;
    createdAt: Date;
    /** T6 — absent in list rows that do not select it (= none). */
    pickupStatus?: string | null;
  } | null;
  /** T4 — reference time for the PURCHASING lease (defaults to now). */
  now?: Date;
}

export function orderActions(
  state: OrderActionState,
  caller: OrderCaller | null | undefined,
): OrderAction[] {
  if (!caller || state.deliveryMethod === null) return [];
  if (state.status !== 'CONFIRMED') return [];
  const actions: OrderAction[] = [];
  if (state.deliveryMethod === 'CARRIER') {
    // The newest shipment is the active one when any is active (one active
    // per sale; a new one is only created when none is).
    const shipment = state.shipment ?? null;
    const active =
      shipment !== null && isActiveShipmentStatus(shipment.status)
        ? shipment
        : null;
    if (
      active === null &&
      state.openDebtCents === 0 &&
      caller.can('create', 'Shipment')
    ) {
      actions.push('buy_label');
    }
    if (
      active !== null &&
      LABEL_STATUSES.has(active.status) &&
      caller.can('read', 'Shipment')
    ) {
      actions.push('reprint_label');
    }
    // T5 — pull tracking now: bought and not terminal (the CHECK of T4
    // guarantees a tracking number in these statuses).
    if (
      active !== null &&
      TRACKABLE_SHIPMENT_STATUSES.includes(active.status) &&
      caller.can('read', 'Shipment')
    ) {
      actions.push('refresh_tracking');
    }
    // T6 (§4.6) — carrier pickup: a purchased label without a pickup.
    if (
      active !== null &&
      active.status === 'PURCHASED' &&
      !active.pickupStatus &&
      caller.can('create', 'Shipment')
    ) {
      actions.push('request_pickup');
    }
    // T6 (§4.5) — cancel with refund while the provider may accept it. Not
    // offered while CANCEL_REQUESTED (T6 verify D1): a cancel is already out
    // and tracking / `refresh_tracking` reconciles it (the route still
    // accepts a new key once no other cancel is in flight).
    if (
      active !== null &&
      active.status !== 'CANCEL_REQUESTED' &&
      CANCELLABLE_SHIPMENT_STATUSES.includes(active.status) &&
      caller.can('delete', 'Shipment')
    ) {
      actions.push('cancel_label');
    }
    if (
      active !== null &&
      isReconcilable(active, state.now ?? new Date()) &&
      caller.can('manage', 'Shipment')
    ) {
      actions.push('reconcile');
    }
  }
  if (!caller.can('update', 'Sale')) return actions;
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
  /** T4 — absent when the order has no shipment. */
  shipment?: ShipmentSummaryView;
  /** T4 — for `actions` only; stripped from the wire by the service. */
  shipmentState?: {
    status: ShipmentStatus;
    createdAt: Date;
    pickupStatus?: string | null;
  };
}

export interface OrderListView extends Omit<
  OrderListFacts,
  'shipment' | 'shipmentState'
> {
  shipment: ShipmentSummaryView | null;
  actions: OrderAction[];
}

/** T4 — the newest shipment of a list row, with its newest event. */
export interface ListShipmentRow extends Pick<
  ShipmentRecord,
  'id' | 'status' | 'provider' | 'carrier' | 'trackingNumber' | 'createdAt'
> {
  /** T6 — for `request_pickup`. */
  pickupStatus?: string | null;
  /** T6 (FE) — last provider pull, shown in the row summary. */
  lastTrackedAt?: Date | null;
  events?: ShipmentEventRecord[];
}

export function toOrderListFacts(row: {
  deliveryMethod: SaleDeliveryMethod | null;
  pickupBy: Date | null;
  openDebtCents: number;
  shipments?: ListShipmentRow[];
}): OrderListFacts | null {
  if (row.deliveryMethod === null) return null;
  const current = row.shipments?.[0];
  return {
    deliveryMethod: row.deliveryMethod,
    pickupBy: isoDate(row.pickupBy),
    openDebtCents: row.openDebtCents,
    ...(current
      ? {
          shipment: toShipmentSummary(current, current.events?.[0]),
          shipmentState: {
            status: current.status,
            createdAt: current.createdAt,
            pickupStatus: current.pickupStatus ?? null,
          },
        }
      : {}),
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
    /** T6 (L21) — declared value the quote priced insurance for. */
    declaredValueCents?: number | null;
  } | null;
  adjustments: Array<{
    kind: 'CHARGE' | 'PACKAGE_OVERRIDE' | 'OPTION_CHANGE';
    previousCents: number | null;
    newCents: number | null;
    reason: string;
    userId: string;
    userName: string | null;
    createdAt: Date;
  }>;
  /** T4 — newest first, each with its newest events (capped at 50). */
  shipments?: Array<{
    record: ShipmentRecord;
    events: ShipmentEventRecord[];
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
  /** T6 (L21) — declared value of the selected quote (null when none). */
  declaredValueCents: number | null;
  computedChargeCents: number | null;
  chargeCents: number;
  /**
   * T6 (§10.6) — the selected carrier option's pickup rules as quoted
   * (dates assume a label bought at quote time; the shipment's
   * `pickup.rules` recomputes them from the label date). Null without a
   * carrier selection (none / own route / store pickup).
   */
  pickup: PickupInfo | null;
  adjustments: Array<{
    kind: 'CHARGE' | 'PACKAGE_OVERRIDE' | 'OPTION_CHANGE';
    previousCents: number | null;
    newCents: number | null;
    reason: string;
    userId: string;
    userName: string | null;
    createdAt: string;
  }>;
  /**
   * shipping-support-policy / T2 (§5.1) — the selected option's (or own
   * route's) support snapshot as quoted; null without a selection or for a
   * quote stored before the support policy.
   */
  support: PosSupportView | null;
  /** T2 (Q8) — `support.freeShippingRemainingCents`; null when not applicable. */
  freeShippingRemainingCents: number | null;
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
  shipments: ShipmentView[];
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
  pickup?: unknown;
}

interface StoredOwnRouteView {
  costCents: number;
  creditCents: number;
}

type ShipmentWithEvents = ShipmentRecord & { events: ShipmentEventRecord[] };

/**
 * Display names of the adjustment actors by user id. T3 verify D3 — `User`
 * is global: only members of this tenant resolve a name (the users-service
 * pattern); any other id is absent from the map (→ `userName: null`).
 */
export async function tenantUserNames(
  prisma: ReturnType<TenantPrismaService['getClient']>,
  tenantId: string,
  userIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Map();
  const users = await prisma.user.findMany({
    where: {
      id: { in: ids },
      tenantMemberships: { some: { tenantId } },
    },
    select: { id: true, name: true },
  });
  return new Map(users.map((u) => [u.id, u.name]));
}

/**
 * Selection, adjustments, contact and pickup location of an order sale or
 * draft (a few small reads, only for orders); T4 adds its shipments.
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
  const [quote, adjustments, customer, origin, pickupLocation, shipments] =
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
              declaredValueCents: true,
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
      // T4 — every label of the order (cancelled / failed included).
      sale.deliveryMethod === 'CARRIER'
        ? (prisma.shipment.findMany({
            where: { tenantId, saleId: sale.id },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: {
              ...SHIPMENT_RECORD_SELECT,
              events: {
                orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
                take: EMBEDDED_EVENTS_CAP,
                select: SHIPMENT_EVENT_SELECT,
              },
            },
          }) as Promise<ShipmentWithEvents[]>)
        : Promise.resolve<ShipmentWithEvents[]>([]),
    ]);
  const names = await tenantUserNames(
    prisma,
    tenantId,
    adjustments.map((a) => a.userId),
  );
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
    shipments: shipments.map(({ events, ...record }) => ({ record, events })),
  };
}

export function toOrderDetailView(
  facts: OrderDetailFacts,
  state: Omit<OrderActionState, 'deliveryMethod'>,
  caller: OrderCaller | null | undefined,
): OrderDetailView {
  const now = state.now ?? new Date();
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
    shipments: (facts.shipments ?? []).map(({ record, events }) =>
      toShipmentView(record, events, {
        option: selectPickupOption(
          facts.quote?.options ?? null,
          facts.selectedShippingOptionId,
          record,
        ),
        now,
      }),
    ),
    actions: orderActions(
      {
        ...state,
        deliveryMethod: facts.deliveryMethod,
        shipment: facts.shipments?.[0]?.record ?? null,
      },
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
  const support = option
    ? posSupportView(option)
    : isOwnRoute && facts.selectedShippingOptionId !== null
      ? posSupportView(ownRoute)
      : null;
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
    declaredValueCents: facts.quote.declaredValueCents ?? null,
    computedChargeCents: facts.shippingChargeComputedCents,
    chargeCents: facts.shippingChargeCents,
    pickup:
      option && facts.deliveryMethod === 'CARRIER'
        ? storedPickupInfo(option.pickup)
        : null,
    adjustments: facts.adjustments.map((a) => ({
      kind: a.kind,
      previousCents: a.previousCents,
      newCents: a.newCents,
      reason: a.reason,
      userId: a.userId,
      userName: a.userName,
      createdAt: a.createdAt.toISOString(),
    })),
    support,
    freeShippingRemainingCents: support?.freeShippingRemainingCents ?? null,
  };
}
