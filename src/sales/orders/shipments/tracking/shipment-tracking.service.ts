/**
 * pos-orders-shipping / T5 (S6; contract §4.1, §5, §10.5, §11.6) — carrier
 * tracking: ONE ingestion entry (`ingest`) used by the poller, the manual
 * refresh and the Skydropx webhook.
 *
 *   refresh        — `POST /shipments/:id/tracking/refresh` (read:Shipment):
 *                    404 / 409 SHIPMENT_NOT_TRACKABLE / 503 provider or read
 *                    guard, then the 1-per-minute claim (429
 *                    TRACKING_REFRESH_TOO_SOON + Retry-After), the pull and
 *                    the shipment view (every event).
 *   pollShipment   — one already-claimed shipment of the poller (tenant set
 *                    by the scheduler from the row itself).
 *   handleSkydropxWebhook — a verified webhook body: the shipment is resolved
 *                    by the provider shipment id / tracking number (never a
 *                    tenant from the payload) and ingested in ITS tenant.
 *
 * Reads go through the adapters' production READ guard (§11.6); a blocked
 * provider is never called.
 */
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { TenantRunnerService } from '../../../../shared/tenant/tenant-runner.service';
import { PRODUCTION_BLOCKED_IN_NON_PRODUCTION } from '../../../../shipping/providers/domain/production-guard';
import { ProductionReadBlockedError } from '../../../../shipping/pos-quotes/domain/read-guard';
import {
  SHIPPING_TRACKERS,
  type ShippingTrackingProvider,
  type TrackingResult,
} from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import { shippingHttpError } from '../../../../shipping/shipping-http-error';
import { SHIPMENT_CLOCK } from '../pos-shipment.service';
import { toShipmentView, type ShipmentView } from '../shipment-view';
import { SHIPMENT_STORE, type ShipmentStore } from '../shipment.store';
import { isTrackableShipment } from './shipment-tracking';
import {
  SHIPMENT_TRACKING_STORE,
  type ShipmentTrackingStore,
  type TrackingIngestOutcome,
  type TrackingShipment,
} from './shipment-tracking.store';
import { parseSkydropxWebhook } from './skydropx-webhook';

/** Manual refresh: at most one provider pull per shipment per minute. */
export const TRACKING_REFRESH_INTERVAL_MS = 60_000;
/** Bound of one provider tracking pull (all its HTTP calls). */
export const TRACKING_CALL_TIMEOUT_MS = 20_000;

const err = shippingHttpError;

/** 429 with the seconds the controller copies to `Retry-After`. */
export class TrackingRefreshTooSoonError extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        error: 'TRACKING_REFRESH_TOO_SOON',
        code: 'TRACKING_REFRESH_TOO_SOON',
        message: 'Tracking was refreshed less than a minute ago',
        details: { retryAfterSeconds },
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

const failureName = (error: unknown): string =>
  (error as Error | null)?.name ?? 'error';

@Injectable()
export class ShipmentTrackingService {
  private readonly logger = new Logger(ShipmentTrackingService.name);

  constructor(
    @Inject(SHIPMENT_TRACKING_STORE)
    private readonly store: ShipmentTrackingStore,
    @Inject(SHIPPING_TRACKERS)
    private readonly trackers: ShippingTrackingProvider[],
    @Inject(SHIPMENT_STORE) private readonly shipments: ShipmentStore,
    @Inject(SHIPMENT_CLOCK) private readonly clock: () => Date,
    private readonly runner: TenantRunnerService,
  ) {}

  // ── POST /shipments/:id/tracking/refresh ──────────────────────────────

  async refresh(shipmentId: string): Promise<ShipmentView> {
    const shipment = await this.store.findForTracking(shipmentId);
    if (!shipment) throw this.notFound();
    if (!isTrackableShipment(shipment)) {
      throw err(
        HttpStatus.CONFLICT,
        'SHIPMENT_NOT_TRACKABLE',
        'This shipment has no tracking to refresh',
        { status: shipment.status },
      );
    }
    const tracker = this.trackers.find((t) => t.provider === shipment.provider);
    if (!tracker) {
      throw err(
        HttpStatus.SERVICE_UNAVAILABLE,
        'PROVIDER_NOT_CONNECTED',
        'The shipping provider is not connected',
        { provider: shipment.provider },
      );
    }
    try {
      tracker.assertReadAllowed();
    } catch (error) {
      if (error instanceof ProductionReadBlockedError) {
        this.logger.warn(
          `Tracking refresh skipped: ${error.provider} ${PRODUCTION_BLOCKED_IN_NON_PRODUCTION}`,
        );
        throw this.readBlocked(shipment.provider);
      }
      throw error;
    }
    const now = this.clock();
    const claim = await this.store.claimRefresh(
      shipmentId,
      now,
      TRACKING_REFRESH_INTERVAL_MS,
    );
    if (!claim) throw this.notFound();
    if (!claim.claimed) {
      throw new TrackingRefreshTooSoonError(
        Math.max(
          1,
          Math.ceil((claim.retryAt.getTime() - now.getTime()) / 1000),
        ),
      );
    }
    let result: TrackingResult;
    try {
      result = await this.pull(tracker, shipment);
    } catch (error) {
      if (error instanceof ProductionReadBlockedError) {
        throw this.readBlocked(shipment.provider);
      }
      this.logger.warn(
        `Tracking refresh of shipment ${shipmentId} failed: ${failureName(error)}`,
      );
      throw err(
        HttpStatus.BAD_GATEWAY,
        'PROVIDER_ERROR',
        'The provider did not return the tracking; try again later',
        { provider: shipment.provider },
      );
    }
    await this.ingest(shipmentId, result, 'POLL');
    const row = await this.shipments.getShipment(shipmentId, null);
    if (!row) throw this.notFound();
    return toShipmentView(row.record, row.events, {
      option: row.pickupOption ?? null,
      now: this.clock(),
    });
  }

  // ── poller ────────────────────────────────────────────────────────────

  /** One shipment the scheduler already claimed (tenant set by the caller). */
  async pollShipment(shipmentId: string): Promise<'tracked' | 'skipped'> {
    const shipment = await this.store.findForTracking(shipmentId);
    if (!shipment || !isTrackableShipment(shipment)) return 'skipped';
    const tracker = this.trackers.find((t) => t.provider === shipment.provider);
    if (!tracker) return 'skipped';
    const result = await this.pull(tracker, shipment);
    await this.ingest(shipmentId, result, 'POLL');
    return 'tracked';
  }

  // ── POST /webhooks/skydropx (signature already verified) ──────────────

  async handleSkydropxWebhook(body: unknown): Promise<'ingested' | 'ignored'> {
    const parsed = parseSkydropxWebhook(body);
    if (!parsed) return 'ignored';
    const matches = await this.store.findWebhookShipments(
      'SKYDROPX',
      parsed.providerShipmentId,
      parsed.trackingNumber,
    );
    if (matches.length !== 1) {
      if (matches.length > 1) {
        this.logger.warn(
          'Skydropx webhook matched more than one shipment; ignored',
        );
      }
      return 'ignored';
    }
    const [match] = matches;
    await this.runner.runWithTenant(match.tenantId, () =>
      this.ingest(
        match.id,
        { events: [parsed.event], estimatedDeliveryAt: null },
        'WEBHOOK',
      ),
    );
    return 'ingested';
  }

  // ── the single ingestion entry ────────────────────────────────────────

  async ingest(
    shipmentId: string,
    result: TrackingResult,
    source: 'POLL' | 'WEBHOOK',
  ): Promise<TrackingIngestOutcome | null> {
    const outcome = await this.store.ingest(shipmentId, {
      events: result.events,
      estimatedDeliveryAt: result.estimatedDeliveryAt,
      source,
      receivedAt: this.clock(),
    });
    if (outcome && outcome.status !== outcome.previousStatus) {
      // Ids and statuses only (no addresses, no provider texts).
      this.logger.log(
        `Shipment ${shipmentId} ${outcome.previousStatus} → ${outcome.status} (${source})${outcome.saleDeliveryStatus ? `, sale ${outcome.saleDeliveryStatus}` : ''}`,
      );
    }
    return outcome;
  }

  private pull(
    tracker: ShippingTrackingProvider,
    shipment: TrackingShipment,
  ): Promise<TrackingResult> {
    return tracker.track(
      {
        providerShipmentId: shipment.providerShipmentId,
        trackingNumber: shipment.trackingNumber ?? '',
        carrier: shipment.carrier,
      },
      AbortSignal.timeout(TRACKING_CALL_TIMEOUT_MS),
    );
  }

  private notFound() {
    return err(
      HttpStatus.NOT_FOUND,
      'SHIPMENT_NOT_FOUND',
      'Shipment not found',
    );
  }

  private readBlocked(provider: string) {
    return err(
      HttpStatus.SERVICE_UNAVAILABLE,
      'TRACKING_UNAVAILABLE',
      'This environment cannot read tracking from a production provider',
      { provider, reason: PRODUCTION_BLOCKED_IN_NON_PRODUCTION },
    );
  }
}
