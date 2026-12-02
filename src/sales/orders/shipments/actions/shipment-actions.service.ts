/**
 * pos-orders-shipping / T6 (S7, S10; contract §4.5, §4.6, §10.5, §10.6,
 * §11.6) — cancel a bought label (refund to our provider balance) and
 * request the carrier pickup.
 *
 * Cancel (`POST /shipments/:id/cancel {reason}`, delete:Shipment):
 *   1. `reason` 3–200 (422 CANCEL_REASON_REQUIRED), idempotency
 *      (`shipment_cancel`: replay / conflict / in flight, no provider call).
 *   2. Only PURCHASED, PICKUP_REQUESTED, EXCEPTION (the provider decides) and
 *      CANCEL_REQUESTED (a later call reconciles an unconfirmed cancel);
 *      else 409 SHIPMENT_NOT_CANCELLABLE {status, reason}. A new key while
 *      another key's cancel is still in flight → 409
 *      SHIPMENT_CANCEL_IN_PROGRESS {shipmentId} (checked under the row
 *      locks: two concurrent cancels never reach the provider twice).
 *   3. Purchase guard (money moves): 403 PRODUCTION_PURCHASE_BLOCKED before
 *      any write or call (the adapter re-checks).
 *   4. CANCEL_REQUESTED committed BEFORE the provider call; the call runs
 *      outside any transaction. Confirmed → CANCELLED (+ refund PENDING /
 *      REFUNDED), 200; pending / uncertain → stays CANCEL_REQUESTED, 202,
 *      never retried automatically (tracking or a later cancel reconciles);
 *      definite refusal → the previous status comes back (PICKUP_REQUESTED
 *      when a pickup is on record), 409 / 502 / 503 — unless the shipment
 *      already left CANCEL_REQUESTED (tracking): then its current state.
 *   The order stays CONFIRMED + PENDING: the cashier may buy again.
 *
 * Pickup (`POST /shipments/:id/pickup {date, windowFrom?, windowTo?}`,
 * create:Shipment):
 *   1. Idempotency (`shipment_pickup`).
 *   2. A PURCHASED label without a pickup (409 PICKUP_ALREADY_REQUESTED /
 *      SHIPMENT_NOT_ACTIVE; CANCEL_REQUESTED is always SHIPMENT_NOT_ACTIVE).
 *   3. The option's pickup rules (§10.6): unavailable → 422
 *      PICKUP_NOT_AVAILABLE; Envíos Perros from the day after the label up
 *      to 4 days after it, Mon–Fri, 11:00–19:00 → 422
 *      PICKUP_DATE_OUT_OF_RANGE; Skydropx: the past locally, its coverage in
 *      the adapter.
 *   4. Purchase guard (a pickup may be charged), pickup REQUESTING committed
 *      before the call; confirmed → REQUESTED + shipment PICKUP_REQUESTED
 *      (200); uncertain → UNKNOWN (202, a new request answers 409); refused
 *      → cleared (the same key may retry).
 */
import { createHash } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import type { ShippingProviderCode } from '@prisma/client';
import {
  PRODUCTION_PURCHASE_BLOCKED,
  ProductionPurchaseBlockedError,
} from '../../../../shipping/pos-quotes/domain/purchase-guard';
import { enviosPerrosPickupRules } from '../../../../shipping/pos-quotes/domain/pos-quote';
import {
  ProviderActionRejectedError,
  ProviderCancelRefusedError,
  ProviderPickupRefusedError,
  SHIPPING_LABEL_MANAGERS,
  type CancelLabelResult,
  type RequestedPickup,
  type ShippingLabelManager,
} from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import { shippingHttpError } from '../../../../shipping/shipping-http-error';
import { CANCELLABLE_SHIPMENT_STATUSES } from '../../pos-order-read';
import {
  toShipmentView,
  type ShipmentRecord,
  type ShipmentStatus,
  type ShipmentView,
} from '../shipment-view';
import type { IdempotencyLookup, NewShipmentEvent } from '../shipment.store';
import {
  SHIPMENT_ACTION_STORE,
  SHIPMENT_CANCEL_OPERATION,
  SHIPMENT_PICKUP_OPERATION,
  type ShipmentActionStore,
} from './shipment-actions.store';

export const SHIPMENT_ACTIONS_CLOCK = Symbol('SHIPMENT_ACTIONS_CLOCK');

const err = shippingHttpError;
const REASON_MIN = 3;
const REASON_MAX = 200;
const EP_WINDOWS = [{ from: '11:00', to: '19:00' }];
const PICKUP_TIME_ZONE = 'America/Mexico_City';

export interface CancelInput {
  reason?: string | null;
}

export interface PickupInput {
  date: string;
  windowFrom?: string | null;
  windowTo?: string | null;
}

export interface ActionResult {
  status: HttpStatus.OK | HttpStatus.ACCEPTED;
  body: ShipmentView;
}

/** Why a label cannot be cancelled before asking the provider. */
export type NotCancellableReason =
  | 'IN_TRANSIT'
  | 'PROVIDER_REFUSED'
  | 'CANCELLATIONS_DISABLED'
  | 'NOT_PURCHASED'
  | 'ALREADY_CANCELLED';

function notCancellableReason(status: ShipmentStatus): NotCancellableReason {
  if (status === 'CANCELLED') return 'ALREADY_CANCELLED';
  if (
    status === 'PURCHASING' ||
    status === 'PURCHASE_UNKNOWN' ||
    status === 'FAILED'
  ) {
    return 'NOT_PURCHASED';
  }
  return 'IN_TRANSIT';
}

function assertCancellable(shipment: ShipmentRecord): void {
  if (CANCELLABLE_SHIPMENT_STATUSES.includes(shipment.status)) return;
  throw err(
    HttpStatus.CONFLICT,
    'SHIPMENT_NOT_CANCELLABLE',
    'This label can no longer be cancelled',
    { status: shipment.status, reason: notCancellableReason(shipment.status) },
  );
}

const pickupDateOf = (shipment: ShipmentRecord): string | null =>
  shipment.pickupDate ? shipment.pickupDate.toISOString().slice(0, 10) : null;

function assertPickupable(shipment: ShipmentRecord): void {
  // T6 verify D4 — never schedule a pickup for a label being cancelled.
  if (shipment.status === 'CANCEL_REQUESTED') {
    throw err(
      HttpStatus.CONFLICT,
      'SHIPMENT_NOT_ACTIVE',
      'A pickup can only be requested for a bought label not yet moving',
      { status: shipment.status },
    );
  }
  if (shipment.pickupStatus || shipment.status === 'PICKUP_REQUESTED') {
    throw err(
      HttpStatus.CONFLICT,
      'PICKUP_ALREADY_REQUESTED',
      'A pickup was already requested for this label',
      {
        pickupDate: pickupDateOf(shipment),
        pickupStatus: shipment.pickupStatus ?? 'REQUESTED',
      },
    );
  }
  if (shipment.status !== 'PURCHASED') {
    throw err(
      HttpStatus.CONFLICT,
      'SHIPMENT_NOT_ACTIVE',
      'A pickup can only be requested for a bought label not yet moving',
      { status: shipment.status },
    );
  }
}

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

function hash(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function blockedHttp(error: ProductionPurchaseBlockedError) {
  return err(
    HttpStatus.FORBIDDEN,
    PRODUCTION_PURCHASE_BLOCKED,
    'Cancelling or scheduling with a production provider account is blocked outside production',
    { provider: error.provider, environment: error.environment },
  );
}

function rejectedHttp(
  provider: ShippingProviderCode,
  error: ProviderActionRejectedError,
) {
  switch (error.code) {
    case 'PROVIDER_AUTH_FAILED':
      return err(
        HttpStatus.SERVICE_UNAVAILABLE,
        'PROVIDER_AUTH_FAILED',
        'The provider refused the credentials',
        { provider },
      );
    case 'PROVIDER_VALIDATION':
      return err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'PROVIDER_VALIDATION',
        'The provider refused the request data',
        { provider, message: error.providerMessage },
      );
    default:
      return err(
        HttpStatus.BAD_GATEWAY,
        'PROVIDER_ERROR',
        'The provider refused the request; nothing changed',
        { provider },
      );
  }
}

@Injectable()
export class ShipmentActionsService {
  private readonly logger = new Logger(ShipmentActionsService.name);

  constructor(
    @Inject(SHIPMENT_ACTION_STORE)
    private readonly store: ShipmentActionStore,
    @Inject(SHIPPING_LABEL_MANAGERS)
    private readonly managers: ShippingLabelManager[],
    @Inject(SHIPMENT_ACTIONS_CLOCK) private readonly clock: () => Date,
  ) {}

  // ── POST /shipments/:id/cancel ────────────────────────────────────────

  async cancel(
    shipmentId: string,
    userId: string,
    input: CancelInput,
    idempotencyKey: string,
  ): Promise<ActionResult> {
    const reason = this.requireReason(input.reason);
    const requestHash = hash([SHIPMENT_CANCEL_OPERATION, shipmentId, reason]);
    const prior = await this.store.lookupIdempotency(
      SHIPMENT_CANCEL_OPERATION,
      idempotencyKey,
      requestHash,
    );
    if (prior.kind !== 'none') return this.priorOutcome(prior, 'cancel');

    const shipment = await this.requireShipment(shipmentId);
    assertCancellable(shipment);
    const manager = this.managerFor(shipment.provider);
    this.assertGuard(manager, 'cancel');

    const begun = await this.store.beginCancel(
      shipmentId,
      idempotencyKey,
      requestHash,
      assertCancellable,
      { reason, userId, at: this.clock() },
    );
    if (begun.kind === 'cancel_in_progress') {
      throw err(
        HttpStatus.CONFLICT,
        'SHIPMENT_CANCEL_IN_PROGRESS',
        'Another cancel of this label is still in progress',
        { shipmentId: begun.shipmentId },
      );
    }
    if (begun.kind !== 'started') return this.priorOutcome(begun, 'cancel');
    const { shipment: requested, token } = begun;
    const restoreStatus: ShipmentStatus =
      requested.cancelFromStatus ?? 'PURCHASED';

    // OUTSIDE any transaction: CANCEL_REQUESTED is already committed.
    let result: CancelLabelResult;
    try {
      result = await manager.cancel({
        providerShipmentId: requested.providerShipmentId,
        trackingNumber: requested.trackingNumber,
        reason,
      });
    } catch (error) {
      return this.cancelFailure(requested, token, restoreStatus, error);
    }
    const now = this.clock();
    if (result.kind === 'cancelled') {
      const refundedCents =
        result.refund.refundedCents ??
        (result.refund.status === 'REFUNDED'
          ? (requested.costCents ?? 0) + (requested.insuranceCostCents ?? 0)
          : null);
      this.logger.log(
        `Shipment ${shipmentId} cancelled at ${shipment.provider} by ${userId}; refund ${result.refund.status}`,
      );
      await this.store.finishCancel(shipmentId, token, {
        kind: 'cancelled',
        refundStatus: result.refund.status,
        refundedCents,
        at: now,
        event: this.event(
          'CANCELLED',
          result.refund.status === 'REFUNDED'
            ? 'Guía cancelada; reembolso acreditado al saldo del proveedor'
            : 'Guía cancelada; reembolso pendiente en el saldo del proveedor',
        ),
      });
    } else {
      await this.store.finishCancel(shipmentId, token, {
        kind: 'pending',
        event: this.event(
          'CANCEL_REQUESTED',
          'Cancelación en revisión del proveedor',
        ),
      });
    }
    return this.respond(shipmentId, 'cancel');
  }

  // ── POST /shipments/:id/pickup ────────────────────────────────────────

  async pickup(
    shipmentId: string,
    userId: string,
    input: PickupInput,
    idempotencyKey: string,
  ): Promise<ActionResult> {
    const date = input.date;
    const windowFrom = input.windowFrom ?? null;
    const windowTo = input.windowTo ?? null;
    const requestHash = hash([
      SHIPMENT_PICKUP_OPERATION,
      shipmentId,
      date,
      windowFrom,
      windowTo,
    ]);
    const prior = await this.store.lookupIdempotency(
      SHIPMENT_PICKUP_OPERATION,
      idempotencyKey,
      requestHash,
    );
    if (prior.kind !== 'none') return this.priorOutcome(prior, 'pickup');

    const shipment = await this.requireShipment(shipmentId);
    assertPickupable(shipment);
    const context = await this.store.findPickupContext(shipment);
    const rules = this.pickupRules(shipment, context.option);
    this.assertPickupRequest(rules, date, windowFrom, windowTo);
    const manager = this.managerFor(shipment.provider);
    this.assertGuard(manager, 'pickup');

    const begun = await this.store.beginPickup(
      shipmentId,
      idempotencyKey,
      requestHash,
      assertPickupable,
      { date, windowFrom, windowTo },
    );
    if (begun.kind === 'cancel_in_progress') {
      // Only a cancel reports it; kept total for the type.
      throw new Error('Unexpected cancel_in_progress from beginPickup');
    }
    if (begun.kind !== 'started') return this.priorOutcome(begun, 'pickup');
    const { shipment: locked, token } = begun;

    let pickup: RequestedPickup;
    try {
      pickup = await manager.requestPickup({
        providerShipmentId: locked.providerShipmentId,
        trackingNumber: locked.trackingNumber,
        date,
        windowFrom,
        windowTo,
        packages: 1,
        totalWeightGrams: context.weightGrams ?? 1000,
      });
    } catch (error) {
      return this.pickupFailure(locked, token, rules, error);
    }
    this.logger.log(
      `Shipment ${shipmentId}: pickup requested at ${shipment.provider} for ${pickup.date} by ${userId} (${pickup.ref ?? '-'})`,
    );
    await this.store.finishPickup(shipmentId, token, {
      kind: 'requested',
      pickup,
      event: this.event(
        'PICKUP_REQUESTED',
        `Recolección solicitada para el ${pickup.date}${
          pickup.windowFrom && pickup.windowTo
            ? ` (${pickup.windowFrom}–${pickup.windowTo})`
            : ''
        }${pickup.ref ? `, folio ${pickup.ref}` : ''}`,
      ),
    });
    return this.respond(shipmentId, 'pickup');
  }

  // ── helpers ───────────────────────────────────────────────────────────

  private async cancelFailure(
    shipment: ShipmentRecord,
    token: string,
    restoreStatus: ShipmentStatus,
    error: unknown,
  ): Promise<ActionResult> {
    const provider = shipment.provider;
    if (
      error instanceof ProviderCancelRefusedError ||
      error instanceof ProviderActionRejectedError ||
      error instanceof ProductionPurchaseBlockedError
    ) {
      const description =
        error instanceof ProviderCancelRefusedError
          ? `Cancelación rechazada por el proveedor${error.providerMessage ? `: ${error.providerMessage}` : ''}`
          : 'Cancelación rechazada: el proveedor no la procesó';
      const restored = await this.store.finishCancel(shipment.id, token, {
        kind: 'reverted',
        restoreStatus,
        event: this.event(restoreStatus, description),
      });
      this.logger.warn(
        `Cancel of shipment ${shipment.id} refused by ${provider}: ${error.name}`,
      );
      // T6 verify D1 — the shipment left CANCEL_REQUESTED meanwhile
      // (tracking confirmed it / another request settled it): nothing was
      // restored, so answer what it is now.
      if (!restored) return this.respond(shipment.id, 'cancel');
      if (error instanceof ProviderCancelRefusedError) {
        throw err(
          HttpStatus.CONFLICT,
          'SHIPMENT_NOT_CANCELLABLE',
          'The provider refused to cancel this label',
          {
            status: restored.status,
            reason: error.reason,
            message: error.providerMessage,
          },
        );
      }
      throw error instanceof ProductionPurchaseBlockedError
        ? blockedHttp(error)
        : rejectedHttp(provider, error);
    }
    // Uncertain: it MAY have been cancelled. Never retried automatically.
    this.logger.error(
      `Cancel of shipment ${shipment.id} outcome UNKNOWN (${(error as Error)?.name ?? 'error'}); stays CANCEL_REQUESTED`,
    );
    await this.store.finishCancel(shipment.id, token, {
      kind: 'unknown',
      event: this.event(
        'CANCEL_REQUESTED',
        'No se pudo confirmar la cancelación con el proveedor',
      ),
    });
    return this.respond(shipment.id, 'cancel');
  }

  private async pickupFailure(
    shipment: ShipmentRecord,
    token: string,
    rules: PickupRules,
    error: unknown,
  ): Promise<ActionResult> {
    const provider = shipment.provider;
    if (
      error instanceof ProviderPickupRefusedError ||
      error instanceof ProviderActionRejectedError ||
      error instanceof ProductionPurchaseBlockedError
    ) {
      await this.store.finishPickup(shipment.id, token, {
        kind: 'refused',
        event: null,
      });
      this.logger.warn(
        `Pickup of shipment ${shipment.id} refused by ${provider}: ${error instanceof ProviderPickupRefusedError ? error.code : error.name}`,
      );
      if (error instanceof ProductionPurchaseBlockedError) {
        throw blockedHttp(error);
      }
      if (error instanceof ProviderActionRejectedError) {
        throw rejectedHttp(provider, error);
      }
      throw this.pickupRefusedHttp(shipment, rules, error);
    }
    this.logger.error(
      `Pickup of shipment ${shipment.id} outcome UNKNOWN (${(error as Error)?.name ?? 'error'})`,
    );
    await this.store.finishPickup(shipment.id, token, {
      kind: 'unknown',
      event: this.event(
        shipment.status,
        'No se pudo confirmar la recolección con el proveedor',
      ),
    });
    return this.respond(shipment.id, 'pickup');
  }

  private pickupRefusedHttp(
    shipment: ShipmentRecord,
    rules: PickupRules,
    error: ProviderPickupRefusedError,
  ) {
    if (error.code === 'PICKUP_ALREADY_REQUESTED') {
      return err(
        HttpStatus.CONFLICT,
        'PICKUP_ALREADY_REQUESTED',
        'The provider already has the maximum pickups for this label',
        {
          pickupDate: pickupDateOf(shipment),
          pickupStatus: null,
          message: error.providerMessage,
        },
      );
    }
    if (error.code === 'PICKUP_DATE_OUT_OF_RANGE') {
      const given = error.rules;
      return err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'PICKUP_DATE_OUT_OF_RANGE',
        'The provider does not pick up on that date / window',
        {
          earliestDate: given?.earliestDate ?? rules.earliestDate,
          latestDate: given?.latestDate ?? rules.latestDate,
          windows: given?.windows ?? rules.windows,
          message: error.providerMessage,
        },
      );
    }
    return err(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'PICKUP_NOT_AVAILABLE',
      'This service has no carrier pickup',
      {
        carrier: shipment.carrier,
        service: shipment.service,
        message: error.providerMessage,
      },
    );
  }

  /**
   * §10.6 — the option's rules recomputed from the real label date. Without
   * the stored option (should not happen): Envíos Perros keeps its
   * documented rules (Estafeta none), Skydropx assumes available.
   */
  private pickupRules(
    shipment: ShipmentRecord,
    option: {
      carrier: string;
      service: string;
      pickup: {
        available: boolean;
        requiredAtPurchase: boolean;
      } | null;
    } | null,
  ): PickupRules {
    const now = this.clock();
    const labelAt = shipment.purchasedAt ?? shipment.createdAt;
    const available = option?.pickup
      ? option.pickup.available && !option.pickup.requiredAtPurchase
      : shipment.provider === 'SKYDROPX' ||
        shipment.carrier.trim().toLowerCase() !== 'estafeta';
    if (shipment.provider === 'ENVIOS_PERROS') {
      const ep = enviosPerrosPickupRules(
        {
          carrier: shipment.carrier,
          pickupAvailable: available,
          pickupRequiredAtPurchase: false,
        },
        labelAt,
      );
      const today = localDate(now);
      return {
        carrier: shipment.carrier,
        service: shipment.service,
        available: ep.available,
        earliestDate:
          ep.earliestDate && ep.earliestDate > today ? ep.earliestDate : today,
        latestDate: ep.latestDate,
        weekdaysOnly: true,
        windows: EP_WINDOWS,
      };
    }
    return {
      carrier: shipment.carrier,
      service: shipment.service,
      available,
      earliestDate: localDate(now),
      latestDate: null,
      weekdaysOnly: false,
      windows: null,
    };
  }

  private assertPickupRequest(
    rules: PickupRules,
    date: string,
    windowFrom: string | null,
    windowTo: string | null,
  ): void {
    if (!rules.available) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'PICKUP_NOT_AVAILABLE',
        'This service has no carrier pickup',
        { carrier: rules.carrier, service: rules.service },
      );
    }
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
      (rules.weekdaysOnly && !isWeekday(date));
    if (outOfWindow || outOfRange) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'PICKUP_DATE_OUT_OF_RANGE',
        'The pickup date / window is outside the carrier rules',
        {
          earliestDate: rules.earliestDate,
          latestDate: rules.latestDate,
          windows: rules.windows,
        },
      );
    }
  }

  private async priorOutcome(
    prior: Exclude<IdempotencyLookup, { kind: 'none' }>,
    kind: 'cancel' | 'pickup',
  ): Promise<ActionResult> {
    if (prior.kind === 'conflict') {
      throw err(
        HttpStatus.CONFLICT,
        'IDEMPOTENCY_KEY_CONFLICT',
        'This Idempotency-Key was used with a different request',
      );
    }
    if (prior.kind === 'in_flight') {
      throw err(
        HttpStatus.CONFLICT,
        'IDEMPOTENCY_KEY_IN_FLIGHT',
        'A request with this Idempotency-Key is still in progress',
      );
    }
    // Replay: the shipment as it is NOW (tracking may have moved it).
    return this.respond(prior.shipmentId, kind);
  }

  /** 202 while the provider outcome is still open, else 200. */
  private async respond(
    shipmentId: string,
    kind: 'cancel' | 'pickup',
  ): Promise<ActionResult> {
    const row = await this.store.getShipment(shipmentId, null);
    if (!row) throw this.notFound();
    const body = toShipmentView(row.record, row.events);
    const open =
      kind === 'cancel'
        ? row.record.status === 'CANCEL_REQUESTED'
        : row.record.pickupStatus === 'UNKNOWN' ||
          row.record.pickupStatus === 'REQUESTING';
    return { status: open ? HttpStatus.ACCEPTED : HttpStatus.OK, body };
  }

  private async requireShipment(shipmentId: string): Promise<ShipmentRecord> {
    const shipment = await this.store.findShipment(shipmentId);
    if (!shipment) throw this.notFound();
    return shipment;
  }

  private managerFor(code: ShippingProviderCode): ShippingLabelManager {
    const manager = this.managers.find((m) => m.provider === code);
    if (!manager) {
      throw err(
        HttpStatus.SERVICE_UNAVAILABLE,
        'PROVIDER_NOT_CONNECTED',
        'The shipping provider is not connected',
        { provider: code },
      );
    }
    return manager;
  }

  private assertGuard(
    manager: ShippingLabelManager,
    action: 'cancel' | 'pickup',
  ): void {
    try {
      manager.assertPurchaseAllowed();
    } catch (error) {
      if (error instanceof ProductionPurchaseBlockedError) {
        this.logger.warn(
          `Shipment ${action} blocked: ${error.provider} ${error.environment ?? 'unknown'} from a non-production process`,
        );
        throw blockedHttp(error);
      }
      throw error;
    }
  }

  private requireReason(value: unknown): string {
    const reason = typeof value === 'string' ? value.trim() : '';
    if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'CANCEL_REASON_REQUIRED',
        `A reason of ${REASON_MIN}–${REASON_MAX} characters is required`,
        { minLength: REASON_MIN, maxLength: REASON_MAX },
      );
    }
    return reason;
  }

  private event(status: string, description: string): NewShipmentEvent {
    return {
      status,
      description,
      occurredAt: this.clock(),
      source: 'SYSTEM',
    };
  }

  private notFound() {
    return err(
      HttpStatus.NOT_FOUND,
      'SHIPMENT_NOT_FOUND',
      'Shipment not found',
    );
  }
}

interface PickupRules {
  available: boolean;
  earliestDate: string | null;
  latestDate: string | null;
  weekdaysOnly: boolean;
  windows: Array<{ from: string; to: string }> | null;
  carrier: string;
  service: string;
}
