/**
 * DTO: DeliveryRouteResponseDto — delivery-routes / WU2.
 *
 * Wire projection for the read-model endpoints (list + get-by-id).
 * Mirrors `SaleDetailResponseDto`'s assembly style (design §7.1):
 * route fields + driver projection + stops[] with embedded saleFolio /
 * customer / shippingAddress.
 *
 * The `activeRouteId` marker column is intentionally absent — it is
 * authorization / invariant machinery and never appears on the wire
 * (design §4.2 last paragraph).
 *
 * The timeline is wired in WU3 (`buildDeliveryRouteTimeline`); the WU2
 * DTO carries the `timeline` field with an empty array placeholder so
 * the FE contract is stable across the WU2 → WU3 transition.
 */
import type { SaleShippingAddressDto } from '../../sales/dto/sale-shipping-address.dto';

export type DeliveryRouteStatusDto =
  | 'DRAFT'
  | 'ACTIVE'
  | 'COMPLETED'
  | 'CANCELLED';

export type DeliveryRouteStopStatusDto =
  | 'PENDING'
  | 'IN_PROGRESS'
  | 'COMPLETED'
  | 'SKIPPED';

/**
 * WU3 — `buildDeliveryRouteTimeline` fills this with the discriminated
 * union from design §7.1. WU2 returned an empty array; WU3 narrows the
 * shape so the FE has a stable contract.
 */
export type DeliveryRouteTimelineActorDto = {
  id: string;
  name: string;
};

export type DeliveryRouteTimelineEventDto =
  | {
      type: 'ROUTE_CREATED';
      at: string;
      actor: DeliveryRouteTimelineActorDto | null;
    }
  | {
      type: 'ROUTE_STARTED';
      at: string;
      actor: DeliveryRouteTimelineActorDto | null;
    }
  | {
      type: 'STOP_CHECKED_IN';
      at: string;
      stopId: string;
      sortOrder: number;
      actor: DeliveryRouteTimelineActorDto | null;
    }
  | {
      /** D25 — stop marked «no entregada / omitida» with its reason. */
      type: 'STOP_SKIPPED';
      at: string;
      stopId: string;
      sortOrder: number;
      reason: string | null;
      actor: DeliveryRouteTimelineActorDto | null;
    }
  | {
      type: 'ROUTE_COMPLETED';
      at: string;
      actor: DeliveryRouteTimelineActorDto | null;
    }
  | {
      type: 'ROUTE_CANCELLED';
      at: string;
      actor: DeliveryRouteTimelineActorDto | null;
    };

export interface DeliveryRouteDriverDto {
  id: string;
  name: string;
  email: string;
}

export interface DeliveryRouteCustomerDto {
  id: string;
  name: string;
  email: string | null;
  /**
   * D24 — `toStaffPhone`: full E.164 (`+525512345678`) with
   * `read:CustomerPhone`, masked (`55 **** 5678`) without it; null when the
   * customer has no phone.
   */
  phone: string | null;
}

/** D24 — the sale's money state at read time (cents). */
export interface DeliveryRouteStopBalanceDto {
  totalCents: number;
  paidCents: number;
  /** Open balance to collect at the door (0 when fully paid). */
  debtCents: number;
}

/** Same shape as `/sales` and eligible sales (one FE schema). */
export type DeliveryRouteShippingAddressDto = SaleShippingAddressDto;

export interface DeliveryRouteStopDto {
  id: string;
  saleId: string;
  saleFolio: string | null;
  sortOrder: number;
  status: DeliveryRouteStopStatusDto;
  checkedInAt: string | null;
  /** When the stop was resolved: delivered (COMPLETED) or skipped (SKIPPED). */
  completedAt: string | null;
  /** D25 — reason given when the stop was skipped; null otherwise. */
  skippedReason: string | null;
  /** ENVIOS-06 — when the stop was skipped; null otherwise and on stops
   *  skipped before this field existed (use `completedAt`). */
  skippedAt: string | null;
  customer: DeliveryRouteCustomerDto | null;
  shippingAddress: DeliveryRouteShippingAddressDto | null;
  /** D24 — null when the sale is not readable. */
  balance: DeliveryRouteStopBalanceDto | null;
}

export interface DeliveryRouteResponseDto {
  id: string;
  status: DeliveryRouteStatusDto;
  driver: DeliveryRouteDriverDto | null;
  startedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  notes: string | null;
  /**
   * audit-decisions-r2 / T7 (S9, owner L4) — driver cash collected on this
   * route that a cashier has not received yet (cents; 0 when none). Never
   * blocks closing the route: the FE warns «queda por entregar» with it.
   */
  pendingCashCents: number;
  stops: DeliveryRouteStopDto[];
  /** WU3 — empty array in WU2. Field is reserved so the FE contract
   *  is stable across the chained-PR boundary. */
  timeline: DeliveryRouteTimelineEventDto[];
}

/**
 * S3 — wire response of the explicit DRAFT→DRAFT stop transfer. Both
 * routes are returned with their committed state so the caller can
 * replace its cached copies without a follow-up read.
 */
export interface TransferStopResponseDto {
  originRoute: DeliveryRouteResponseDto;
  destinationRoute: DeliveryRouteResponseDto;
}
