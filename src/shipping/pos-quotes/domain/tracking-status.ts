/**
 * pos-orders-shipping / T5 (S6; contract §4.4, §5) — provider tracking
 * statuses → the normalized shipment statuses, one EXPLICIT table per
 * provider. Pure.
 *
 * A raw status that is not in its table (or maps to `null`) is UNKNOWN: the
 * event is still stored with its `rawStatus`, but the shipment keeps its
 * previous status (never a crash, never a guess).
 *
 * Sources (read 2026-12-02; never called live):
 *   - Envíos Perros `GET /v3/labels/{tn}/tracking` → `status.code`, enum
 *     `TrackingStatusCode` of `trackLabelV3` (enviosperros.readme.io).
 *   - Skydropx PRO OpenAPI (`sb-pro.skydropx.com/es-MX/api-docs.json`):
 *     webhook «Envíos» events (`data.attributes.status` of a `packages`
 *     payload) and the `status` enum of `POST /api/v1/shipments/tracking`;
 *     ASSUMPTION: `GET /api/v1/shipments/tracking` events use the same codes
 *     (its example is `last_mile`).
 *
 * Mapping choices that are judgement calls (to confirm with real traffic):
 *   - EP `documented` («La paquetería ha recibido el envío») and Skydropx
 *     `picked_up` → IN_TRANSIT: the carrier has the package, so the sale is
 *     SHIPPED (§5.1).
 *   - EP `drop_off` (undocumented meaning) → IN_TRANSIT.
 *   - Skydropx `delivered_to_branch` («disponible para recoger en sucursal»)
 *     → OUT_FOR_DELIVERY: not delivered to the customer yet.
 *   - EP `delayed` / `interrupted` / `attempted` / `inaccessible` /
 *     `confiscated` and Skydropx `delivery_attempt` / `retained` /
 *     `destroyed` → EXCEPTION (a person should look; EXCEPTION may recover).
 *   - EP `return`, Skydropx `in_return` → RETURNED (terminal).
 *   - EP `unknown`, Skydropx `error` (label creation failed — never for a
 *     bought label) → unknown.
 */
import type { ShippingProviderCode } from '../../providers/domain/shipping-provider';

/** Normalized statuses a provider event can carry (§4.4). */
export type TrackingStatus =
  | 'PURCHASED'
  | 'PICKUP_REQUESTED'
  | 'IN_TRANSIT'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'EXCEPTION'
  | 'RETURNED'
  | 'CANCELLED';

export const TRACKING_STATUSES: readonly TrackingStatus[] = [
  'PURCHASED',
  'PICKUP_REQUESTED',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'EXCEPTION',
  'RETURNED',
  'CANCELLED',
];

export const ENVIOS_PERROS_TRACKING_STATUS: Readonly<
  Record<string, TrackingStatus | null>
> = Object.freeze({
  created: 'PURCHASED',
  documented: 'IN_TRANSIT',
  traveling: 'IN_TRANSIT',
  drop_off: 'IN_TRANSIT',
  delivering: 'OUT_FOR_DELIVERY',
  delivered: 'DELIVERED',
  return: 'RETURNED',
  canceled: 'CANCELLED',
  interrupted: 'EXCEPTION',
  attempted: 'EXCEPTION',
  inaccessible: 'EXCEPTION',
  delayed: 'EXCEPTION',
  confiscated: 'EXCEPTION',
  unknown: null,
});

export const SKYDROPX_TRACKING_STATUS: Readonly<
  Record<string, TrackingStatus | null>
> = Object.freeze({
  created: 'PURCHASED',
  picked_up: 'IN_TRANSIT',
  in_transit: 'IN_TRANSIT',
  last_mile: 'OUT_FOR_DELIVERY',
  delivered_to_branch: 'OUT_FOR_DELIVERY',
  delivery_attempt: 'EXCEPTION',
  exception: 'EXCEPTION',
  retained: 'EXCEPTION',
  destroyed: 'EXCEPTION',
  delivered: 'DELIVERED',
  in_return: 'RETURNED',
  canceled: 'CANCELLED',
  cancelled: 'CANCELLED',
  error: null,
});

const TABLES: Record<
  ShippingProviderCode,
  Readonly<Record<string, TrackingStatus | null>>
> = {
  ENVIOS_PERROS: ENVIOS_PERROS_TRACKING_STATUS,
  SKYDROPX: SKYDROPX_TRACKING_STATUS,
};

/** The normalized status of a raw provider code; null = unknown. */
export function mapProviderTrackingStatus(
  provider: ShippingProviderCode,
  raw: string | null | undefined,
): TrackingStatus | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (key === '') return null;
  const table = TABLES[provider];
  return Object.prototype.hasOwnProperty.call(table, key)
    ? (table[key] ?? null)
    : null;
}

/** `YYYY-MM-DD`, optional `T`/space + time, optional (spaced) offset. */
const PROVIDER_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?\s*(Z|[+-]\d{2}:?\d{2})?$/i;
/** ASSUMPTION: offset-less provider timestamps are Mexico City (UTC−6, no DST since 2022). */
const MEXICO_CITY_OFFSET = '-06:00';

/**
 * ISO-ish provider timestamp → Date; null when absent or unreadable.
 * `T` or a space separates the time; without an offset (date-only included)
 * the time is Mexico City's, never the host's or UTC.
 */
export function parseProviderTimestamp(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const match = PROVIDER_TIMESTAMP.exec(value.trim());
  if (!match) return null;
  const [, day, time, offset] = match;
  // Microseconds («.000000Z») are cut to milliseconds for Date.
  const clock = (time ?? '00:00:00').replace(/(\.\d{3})\d+/, '$1');
  const date = new Date(`${day}T${clock}${offset ?? MEXICO_CITY_OFFSET}`);
  return Number.isNaN(date.getTime()) ? null : date;
}
