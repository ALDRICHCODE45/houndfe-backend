/**
 * pos-orders-shipping / T6 (S7; contract §4.6, §10.6) — the carrier pickup
 * rules of a bought label. Single source of truth: `POST /shipments/:id/
 * pickup` validates against `shipmentPickupRules` and the shipment view's
 * `pickup.rules` is `pickupRulesView` (the same object without the carrier
 * labels). Pure: the caller passes the clock.
 *
 * - Envíos Perros: `enviosPerrosPickupRules` recomputed from the real label
 *   date (from the day after it, and never before today, up to 4 days after
 *   it and at most 3 days ahead of today, Mon–Fri, in one of the documented
 *   windows 11–16 / 12–17 / 13–18 / 14–19). Estafeta and J&T: none.
 * - Skydropx: only the past is refused locally (`earliestDate` = today); the
 *   rest stays `null` (the adapter reads the provider coverage).
 * - «Económica con Recolección» (`requiredAtPurchase`) cannot get a pickup
 *   after the label: not available.
 */
import type { ShippingProviderCode } from '@prisma/client';
import {
  enviosPerrosCarrierHasPickup,
  enviosPerrosPickupRules,
  type PickupInfo,
} from '../../../shipping/pos-quotes/domain/pos-quote';

const PICKUP_TIME_ZONE = 'America/Mexico_City';

/** The order's selected POS option when it is the shipment's service. */
export interface PickupOption {
  carrier: string;
  service: string;
  pickup: PickupInfo | null;
}

/** §10.6 object + the labels the 422 details need. */
export interface ShipmentPickupRules extends PickupInfo {
  carrier: string;
  service: string;
}

export interface PickupShipmentFacts {
  provider: ShippingProviderCode;
  carrier: string;
  service: string;
  purchasedAt: Date | null;
  createdAt: Date;
}

export interface PickupRequestFacts {
  date: string;
  windowFrom: string | null;
  windowTo: string | null;
}

export type PickupRequestViolation =
  | 'PICKUP_NOT_AVAILABLE'
  | 'PICKUP_DATE_OUT_OF_RANGE';

/** Calendar day in Mexico City, shifted by `plusDays`. */
function localDate(at: Date, plusDays = 0): string {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: PICKUP_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + plusDays)).toISOString().slice(0, 10);
}

const isWeekday = (date: string): boolean => {
  const day = new Date(`${date}T12:00:00.000Z`).getUTCDay();
  return day >= 1 && day <= 5;
};

/**
 * §10.6 — the option's rules recomputed from the real label date. Without
 * the stored option (should not happen): Envíos Perros keeps its documented
 * rules (Estafeta none), Skydropx assumes available.
 */
export function shipmentPickupRules(
  shipment: PickupShipmentFacts,
  option: PickupOption | null,
  now: Date,
): ShipmentPickupRules {
  const labels = { carrier: shipment.carrier, service: shipment.service };
  const requiredAtPurchase = option?.pickup?.requiredAtPurchase ?? false;
  const available = option?.pickup
    ? option.pickup.available && !option.pickup.requiredAtPurchase
    : shipment.provider === 'SKYDROPX' ||
      enviosPerrosCarrierHasPickup(shipment.carrier);
  if (!available) {
    return {
      ...labels,
      available: false,
      requiredAtPurchase,
      earliestDate: null,
      latestDate: null,
      weekdaysOnly: null,
      windows: null,
    };
  }
  const today = localDate(now);
  if (shipment.provider === 'ENVIOS_PERROS') {
    const ep = enviosPerrosPickupRules(
      {
        carrier: shipment.carrier,
        pickupAvailable: true,
        pickupRequiredAtPurchase: false,
      },
      shipment.purchasedAt ?? shipment.createdAt,
      now,
    );
    if (ep.available) {
      const earliestDate =
        ep.earliestDate && ep.earliestDate > today ? ep.earliestDate : today;
      // Verify D4 — the label window is already behind today: never show an
      // impossible range (the validator refuses every date either way).
      if (ep.latestDate !== null && ep.latestDate < earliestDate) {
        return {
          ...labels,
          available: false,
          requiredAtPurchase,
          earliestDate: null,
          latestDate: null,
          weekdaysOnly: null,
          windows: null,
        };
      }
      return { ...labels, ...ep, requiredAtPurchase, earliestDate };
    }
    return { ...labels, ...ep, requiredAtPurchase };
  }
  return {
    ...labels,
    available: true,
    requiredAtPurchase,
    earliestDate: today,
    latestDate: null,
    weekdaysOnly: null,
    windows: null,
  };
}

/** What `POST /shipments/:id/pickup` refuses locally, or null. */
export function pickupRequestViolation(
  rules: PickupInfo,
  request: PickupRequestFacts,
): PickupRequestViolation | null {
  if (!rules.available) return 'PICKUP_NOT_AVAILABLE';
  const { date, windowFrom, windowTo } = request;
  const outOfWindow =
    (windowFrom !== null && windowTo !== null && windowFrom >= windowTo) ||
    (rules.windows !== null &&
      !rules.windows.some(
        (w) =>
          (windowFrom === null ||
            (windowFrom >= w.from && windowFrom < w.to)) &&
          (windowTo === null || (windowTo > w.from && windowTo <= w.to)),
      ));
  const outOfRange =
    date < (rules.earliestDate ?? date) ||
    (rules.latestDate !== null && date > rules.latestDate) ||
    (rules.weekdaysOnly === true && !isWeekday(date));
  return outOfWindow || outOfRange ? 'PICKUP_DATE_OUT_OF_RANGE' : null;
}

/**
 * The shipment view's `pickup.rules`: the validator's rules as the §10.6
 * object; null when the option (or its pickup info) is unknown.
 */
export function pickupRulesView(
  shipment: PickupShipmentFacts,
  option: PickupOption | null,
  now: Date,
): PickupInfo | null {
  if (!option?.pickup) return null;
  const rules = shipmentPickupRules(shipment, option, now);
  return {
    available: rules.available,
    requiredAtPurchase: rules.requiredAtPurchase,
    earliestDate: rules.earliestDate,
    latestDate: rules.latestDate,
    weekdaysOnly: rules.weekdaysOnly,
    windows: rules.windows,
  };
}

const isDateOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

/** A stored option's `pickup` JSON as the §10.6 object; null otherwise. */
export function storedPickupInfo(value: unknown): PickupInfo | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (
    typeof v.available !== 'boolean' ||
    typeof v.requiredAtPurchase !== 'boolean'
  ) {
    return null;
  }
  const windows = Array.isArray(v.windows)
    ? (v.windows as unknown[]).flatMap((w) => {
        const window = w as { from?: unknown; to?: unknown } | null;
        return window &&
          typeof window.from === 'string' &&
          typeof window.to === 'string'
          ? [{ from: window.from, to: window.to }]
          : [];
      })
    : null;
  return {
    available: v.available,
    requiredAtPurchase: v.requiredAtPurchase,
    earliestDate: isDateOrNull(v.earliestDate) ? v.earliestDate : null,
    latestDate: isDateOrNull(v.latestDate) ? v.latestDate : null,
    weekdaysOnly: typeof v.weekdaysOnly === 'boolean' ? v.weekdaysOnly : null,
    windows,
  };
}

const normalize = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/**
 * The selected option of the stored POS quote options, only when it is the
 * bought service (a re-selection is blocked while a shipment is active, so
 * this is the normal case; an older cancelled label may not match).
 */
export function selectPickupOption(
  options: unknown,
  selectedOptionId: string | null,
  shipment: { carrier: string; service: string },
): PickupOption | null {
  if (!selectedOptionId || !Array.isArray(options)) return null;
  const selected = (options as unknown[]).find(
    (o) =>
      typeof o === 'object' &&
      o !== null &&
      (o as { optionId?: unknown }).optionId === selectedOptionId,
  ) as { carrier?: unknown; service?: unknown; pickup?: unknown } | undefined;
  if (
    !selected ||
    typeof selected.carrier !== 'string' ||
    typeof selected.service !== 'string' ||
    normalize(selected.carrier) !== normalize(shipment.carrier) ||
    normalize(selected.service) !== normalize(shipment.service)
  ) {
    return null;
  }
  return {
    carrier: selected.carrier,
    service: selected.service,
    pickup: storedPickupInfo(selected.pickup),
  };
}
