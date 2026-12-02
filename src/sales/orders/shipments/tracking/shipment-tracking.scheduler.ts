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
 *
 * S5 async labels (Log L45) — the same tick (no other `@Interval`) first
 * resolves Skydropx uncertain purchases: PURCHASE_UNKNOWN (or PURCHASING
 * older than the 10-min lease) with a provider shipment id, created in the
 * last 7 days, not looked at for 2 min. Each one is claimed with the same
 * `lastTrackedAt` compare-and-set, then `PosShipmentService
 * .resolvePendingLabel` asks `GET /api/v1/shipments/{id}` (never buys): label
 * ready → PURCHASED, definite failure → FAILED, still pending → left for the
 * next tick (~3 min). Only when the Skydropx READ guard allows it; Envíos
 * Perros has no lookup endpoint (manual reconcile only). The tick runs every
 * 3 min; the per-shipment tracking cadence stays 2 h (`findDue`).
 *
 * FE refund follow-up (2026-12-02) — right after it, the same step re-checks
 * FAILED Skydropx shipments whose provider still reported `payment_status:
 * paid` (`providerRef.providerPaymentStatus`), created in the last 7 days,
 * not looked at for 10 min (same `lastTrackedAt` claim), through
 * `PosShipmentService.checkProviderRefund` (never buys, never changes the
 * status nor the idempotency slot) until Skydropx reports `refunded`. Same
 * READ guard; Envíos Perros never.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { ShippingProviderCode } from '@prisma/client';
import { TenantRunnerService } from '../../../../shared/tenant/tenant-runner.service';
import {
  SHIPPING_TRACKERS,
  type ShippingTrackingProvider,
} from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import { PosShipmentService } from '../pos-shipment.service';
import { PURCHASING_LEASE_MS } from '../shipment-view';
import { ShipmentTrackingService } from './shipment-tracking.service';
import {
  SHIPMENT_TRACKING_STORE,
  type DueShipment,
  type ShipmentTrackingStore,
} from './shipment-tracking.store';

/** Cadence of each shipment's pull (contract §5.2). */
export const TRACKING_POLL_EVERY_MS = 2 * 60 * 60 * 1000;
/**
 * How often the poller looks for due shipments (and pending labels, S5:
 * 3 min so a Skydropx label is picked up a few minutes after it is ready).
 */
export const TRACKING_POLL_TICK_MS = 3 * 60 * 1000;
/** S5 (L45) — minimum gap between two lookups of one pending label. */
export const LABEL_RESOLVE_EVERY_MS = 2 * 60 * 1000;
/** S5 (L45) — older uncertain purchases are left to a person (reconcile). */
export const LABEL_RESOLVE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** FE — minimum gap between two refund checks of one FAILED «paid» shipment. */
export const REFUND_CHECK_EVERY_MS = 10 * 60 * 1000;
/** Providers with a shipment lookup (Envíos Perros has none). */
const LABEL_RESOLVABLE: readonly ShippingProviderCode[] = ['SKYDROPX'];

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

/** S5 (L45) — counters of the pending-label step of one tick. */
export interface LabelResolveResult {
  candidates: number;
  claimed: number;
  lost: number;
  purchased: number;
  failed: number;
  pending: number;
  unknown: number;
  skipped: number;
  /** Resolutions (or the candidate query) that threw. */
  errors: number;
}

/** FE — counters of the refund follow-up of one tick. */
export interface RefundCheckResult {
  candidates: number;
  claimed: number;
  lost: number;
  refunded: number;
  paid: number;
  unknown: number;
  skipped: number;
  /** Checks (or the candidate query) that threw. */
  errors: number;
}

export interface TrackingPollResult {
  disabled: boolean;
  candidates: number;
  claimed: number;
  /** Claimed meanwhile by another replica. */
  lost: number;
  tracked: number;
  skipped: number;
  failed: number;
  labels: LabelResolveResult;
  refunds: RefundCheckResult;
}

const emptyLabels = (): LabelResolveResult => ({
  candidates: 0,
  claimed: 0,
  lost: 0,
  purchased: 0,
  failed: 0,
  pending: 0,
  unknown: 0,
  skipped: 0,
  errors: 0,
});

const emptyRefunds = (): RefundCheckResult => ({
  candidates: 0,
  claimed: 0,
  lost: 0,
  refunded: 0,
  paid: 0,
  unknown: 0,
  skipped: 0,
  errors: 0,
});

const empty = (disabled: boolean): TrackingPollResult => ({
  disabled,
  candidates: 0,
  claimed: 0,
  lost: 0,
  tracked: 0,
  skipped: 0,
  failed: 0,
  labels: emptyLabels(),
  refunds: emptyRefunds(),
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
    private readonly labels: PosShipmentService,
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
      const labels = result.labels;
      if (labels.claimed + labels.errors > 0) {
        this.logger.log(
          `pending labels: ${labels.purchased} purchased, ${labels.failed} failed, ${labels.pending} pending, ${labels.unknown} unknown, ${labels.skipped} skipped, ${labels.errors} errors, ${labels.lost} lost`,
        );
      }
      const refunds = result.refunds;
      if (refunds.claimed + refunds.errors > 0) {
        this.logger.log(
          `refund checks: ${refunds.refunded} refunded, ${refunds.paid} still paid, ${refunds.unknown} unknown, ${refunds.skipped} skipped, ${refunds.errors} errors, ${refunds.lost} lost`,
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
    result.labels = await this.resolvePendingLabels(providers, now);
    result.refunds = await this.checkRefunds(providers, now);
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

  /** S5 (L45) — the pending-label step; never throws. */
  private async resolvePendingLabels(
    readable: readonly ShippingProviderCode[],
    now: Date,
  ): Promise<LabelResolveResult> {
    const result = emptyLabels();
    const providers = LABEL_RESOLVABLE.filter((p) => readable.includes(p));
    if (providers.length === 0) return result;
    const staleBefore = new Date(now.getTime() - LABEL_RESOLVE_EVERY_MS);
    const purchasingBefore = new Date(now.getTime() - PURCHASING_LEASE_MS);
    const createdAfter = new Date(now.getTime() - LABEL_RESOLVE_MAX_AGE_MS);
    for (let batch = 0; batch < this.options.maxBatches; batch++) {
      let candidates: DueShipment[];
      try {
        candidates = await this.store.findPendingLabels(
          providers,
          staleBefore,
          purchasingBefore,
          createdAfter,
          this.options.batchSize,
        );
      } catch (error) {
        result.errors += 1;
        this.logger.warn(
          `pending labels query failed: ${error instanceof Error ? error.name : 'error'}`,
        );
        return result;
      }
      result.candidates += candidates.length;
      for (const candidate of candidates) {
        try {
          if (
            !(await this.store.claimPendingLabel(
              candidate,
              staleBefore,
              purchasingBefore,
              now,
            ))
          ) {
            result.lost += 1;
            continue;
          }
          result.claimed += 1;
          const outcome = await this.runner.runWithTenant(
            candidate.tenantId,
            () => this.labels.resolvePendingLabel(candidate.id),
          );
          result[outcome] += 1;
        } catch (error) {
          result.errors += 1;
          this.logger.warn(
            `pending label failed for shipment ${candidate.id} tenant ${candidate.tenantId}: ${error instanceof Error ? error.name : 'error'}`,
          );
        }
        await this.options.sleep(this.options.spacingMs[candidate.provider]);
      }
      if (candidates.length < this.options.batchSize) break;
    }
    return result;
  }

  /** FE — refund follow-up of FAILED «paid» Skydropx shipments; never throws. */
  private async checkRefunds(
    readable: readonly ShippingProviderCode[],
    now: Date,
  ): Promise<RefundCheckResult> {
    const result = emptyRefunds();
    const providers = LABEL_RESOLVABLE.filter((p) => readable.includes(p));
    if (providers.length === 0) return result;
    const staleBefore = new Date(now.getTime() - REFUND_CHECK_EVERY_MS);
    const createdAfter = new Date(now.getTime() - LABEL_RESOLVE_MAX_AGE_MS);
    for (let batch = 0; batch < this.options.maxBatches; batch++) {
      let candidates: DueShipment[];
      try {
        candidates = await this.store.findRefundChecks(
          providers,
          staleBefore,
          createdAfter,
          this.options.batchSize,
        );
      } catch (error) {
        result.errors += 1;
        this.logger.warn(
          `refund checks query failed: ${error instanceof Error ? error.name : 'error'}`,
        );
        return result;
      }
      result.candidates += candidates.length;
      for (const candidate of candidates) {
        try {
          if (
            !(await this.store.claimRefundCheck(candidate, staleBefore, now))
          ) {
            result.lost += 1;
            continue;
          }
          result.claimed += 1;
          const outcome = await this.runner.runWithTenant(
            candidate.tenantId,
            () => this.labels.checkProviderRefund(candidate.id),
          );
          result[outcome] += 1;
        } catch (error) {
          result.errors += 1;
          this.logger.warn(
            `refund check failed for shipment ${candidate.id} tenant ${candidate.tenantId}: ${error instanceof Error ? error.name : 'error'}`,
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
