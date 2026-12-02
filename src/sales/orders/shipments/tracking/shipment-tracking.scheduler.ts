/**
 * pos-orders-shipping / T5 (S6; contract §5.2) — tracking poller for BOTH
 * providers (Envíos Perros has no webhooks; Skydropx webhooks keep no
 * history, so polling stays as backup).
 *
 * Same pattern as the hold sweep: `@Interval`, bounded batches, never
 * overlaps in a process, never rejects out of the interval, gated in
 * integration tests by the scheduler gate (specs call `tick()`).
 *
 *   - Every tick (10 min) takes the trackable shipments (PURCHASED,
 *     PICKUP_REQUESTED, IN_TRANSIT, OUT_FOR_DELIVERY, EXCEPTION, with a
 *     tracking number) whose last pull (`lastTrackedAt`) is older than 2 h,
 *     oldest first: each shipment is pulled about every 2 h, spread over the
 *     ticks, and a restart does not pull everything again.
 *   - Single runner per shipment across replicas: each candidate is claimed
 *     with a compare-and-set of `lastTrackedAt` before the provider call; a
 *     replica that loses the claim skips it (no long-held lock).
 *   - Spaced per provider (Skydropx 1 s between shipments on top of the
 *     shared 2 req/s client limiter, leaving room for POS quotes; Envíos
 *     Perros 200 ms ≈ 300/min, under its 500/min).
 *   - Disabled while no provider is connected, and skips providers the
 *     production READ guard blocks (§11.6).
 *   - Each shipment runs in ITS tenant (from the row, `runWithTenant`); a
 *     failure is logged with ids only and never stops the batch (the claim
 *     already pushed its next pull 2 h away).
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { ShippingProviderCode } from '@prisma/client';
import { TenantRunnerService } from '../../../../shared/tenant/tenant-runner.service';
import {
  SHIPPING_TRACKERS,
  type ShippingTrackingProvider,
} from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import { ShipmentTrackingService } from './shipment-tracking.service';
import {
  SHIPMENT_TRACKING_STORE,
  type ShipmentTrackingStore,
} from './shipment-tracking.store';

/** Cadence of each shipment's pull (contract §5.2). */
export const TRACKING_POLL_EVERY_MS = 2 * 60 * 60 * 1000;
/** How often the poller looks for due shipments. */
export const TRACKING_POLL_TICK_MS = 10 * 60 * 1000;

export interface TrackingPollOptions {
  batchSize: number;
  maxBatches: number;
  /** Pause after each pulled shipment, per provider. */
  spacingMs: Record<ShippingProviderCode, number>;
  sleep: (ms: number) => Promise<void>;
}

export const TRACKING_POLL_OPTIONS = Symbol('TRACKING_POLL_OPTIONS');

export const DEFAULT_TRACKING_POLL_OPTIONS: TrackingPollOptions = {
  batchSize: 25,
  maxBatches: 8,
  spacingMs: { SKYDROPX: 1000, ENVIOS_PERROS: 200 },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface TrackingPollResult {
  disabled: boolean;
  candidates: number;
  claimed: number;
  /** Claimed meanwhile by another replica. */
  lost: number;
  tracked: number;
  skipped: number;
  failed: number;
}

const empty = (disabled: boolean): TrackingPollResult => ({
  disabled,
  candidates: 0,
  claimed: 0,
  lost: 0,
  tracked: 0,
  skipped: 0,
  failed: 0,
});

@Injectable()
export class ShipmentTrackingScheduler {
  private readonly logger = new Logger(ShipmentTrackingScheduler.name);
  private running = false;

  constructor(
    @Inject(SHIPMENT_TRACKING_STORE)
    private readonly store: ShipmentTrackingStore,
    private readonly tracking: ShipmentTrackingService,
    @Inject(SHIPPING_TRACKERS)
    private readonly trackers: ShippingTrackingProvider[],
    private readonly runner: TenantRunnerService,
    @Inject(TRACKING_POLL_OPTIONS)
    private readonly options: TrackingPollOptions,
  ) {}

  @Interval(TRACKING_POLL_TICK_MS)
  async poll(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const result = await this.tick();
      if (result.claimed + result.failed > 0) {
        this.logger.log(
          `tracking poll: ${result.tracked} tracked, ${result.skipped} skipped, ${result.failed} failed, ${result.lost} lost`,
        );
      }
    } catch (error) {
      this.logger.error(
        `tracking poll failed: ${error instanceof Error ? error.name : 'error'}`,
      );
    } finally {
      this.running = false;
    }
  }

  /** One bounded run: the seam of the specs. */
  async tick(now: Date = new Date()): Promise<TrackingPollResult> {
    const providers = this.readableProviders();
    if (providers.length === 0) return empty(true);
    const result = empty(false);
    const staleBefore = new Date(now.getTime() - TRACKING_POLL_EVERY_MS);
    for (let batch = 0; batch < this.options.maxBatches; batch++) {
      const candidates = await this.store.findDue(
        providers,
        staleBefore,
        this.options.batchSize,
      );
      result.candidates += candidates.length;
      for (const candidate of candidates) {
        if (!(await this.store.claimDue(candidate, staleBefore, now))) {
          result.lost += 1;
          continue;
        }
        result.claimed += 1;
        try {
          const outcome = await this.runner.runWithTenant(
            candidate.tenantId,
            () => this.tracking.pollShipment(candidate.id),
          );
          result[outcome] += 1;
        } catch (error) {
          result.failed += 1;
          this.logger.warn(
            `tracking poll failed for shipment ${candidate.id} tenant ${candidate.tenantId}: ${error instanceof Error ? error.name : 'error'}`,
          );
        }
        await this.options.sleep(this.options.spacingMs[candidate.provider]);
      }
      if (candidates.length < this.options.batchSize) break;
    }
    return result;
  }

  private readableProviders(): ShippingProviderCode[] {
    return this.trackers.flatMap((tracker) => {
      try {
        tracker.assertReadAllowed();
        return [tracker.provider];
      } catch {
        return [];
      }
    });
  }
}
