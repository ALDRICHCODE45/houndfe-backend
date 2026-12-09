/**
 * pos-orders-shipping / T5 (S6; contract §4.4, §5) — persistence of carrier
 * tracking: the single ingestion transaction shared by polling, the manual
 * refresh and the Skydropx webhook, the per-shipment pull claims and the
 * cross-tenant reads of the poller and the webhook.
 *
 * Ingestion (one tenant transaction, `ingest`):
 *   1. lock the SALE row, then the SHIPMENT row (`FOR UPDATE`, tenant-
 *      qualified) — the purchase takes the sale lock first too, so the order
 *      is the same everywhere and a concurrent webhook + poll serialize;
 *   2. insert the events `ON CONFLICT ("shipmentId", "dedupeHash") DO
 *      NOTHING RETURNING` — only events this transaction inserted drive the
 *      status (a duplicate was already applied by whoever inserted it);
 *   3. plan the new status from the LOCKED status (`planShipmentStatus`,
 *      monotonic) and write it compare-and-set on that status;
 *   4. map the sale (§5.1) with a conditional update that only touches a
 *      CONFIRMED `deliveryMethod = CARRIER` sale in an allowed
 *      `deliveryStatus` (never the bot ONLINE flow, never a cancelled sale,
 *      never DELIVERED back) — and only for a status change (or new events
 *      of a still-moving shipment) of the sale's CURRENT shipment: a late
 *      event of an old cancelled label never overrides a newer one
 *      (`saleTarget`).
 *
 * Pull claims write `lastTrackedAt` with one compare-and-set UPDATE (raw SQL:
 * `updatedAt` keeps meaning «the shipment changed»), so two replicas never
 * pull the same shipment in the same window and restarts never hammer.
 *
 * Tenant-scoped methods read the tenant from CLS (`TenantPrismaService`);
 * `findDue` / `claimDue` / `findWebhookShipments` are the only cross-tenant
 * reads (the scheduler and the webhook have no request tenant) and always
 * return the row's own tenant.
 */
import { randomUUID } from 'node:crypto';
import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { ShippingProviderCode } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../../../shared/prisma/tenant-prisma.service';
import type { NormalizedTrackingEvent } from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import { SaleStockService } from '../../../sale-stock.service';
import type { ShipmentStatus } from '../shipment-view';
import {
  planShipmentStatus,
  saleDeliveryFor,
  TRACKABLE_SHIPMENT_STATUSES,
  trackingDedupeHash,
  type SaleDeliveryTarget,
} from './shipment-tracking';

export interface TrackingShipment {
  id: string;
  saleId: string;
  provider: ShippingProviderCode;
  providerShipmentId: string | null;
  trackingNumber: string | null;
  carrier: string;
  status: ShipmentStatus;
  lastTrackedAt: Date | null;
}

export interface TrackingIngestInput {
  events: NormalizedTrackingEvent[];
  estimatedDeliveryAt: Date | null;
  source: 'POLL' | 'WEBHOOK';
  /** Stored as `occurredAt` of events without provider timestamp. */
  receivedAt: Date;
}

export interface TrackingIngestOutcome {
  /** Events this call stored (duplicates excluded). */
  inserted: number;
  previousStatus: ShipmentStatus;
  status: ShipmentStatus;
  /** The sale deliveryStatus written by this call; null when untouched. */
  saleDeliveryStatus: SaleDeliveryTarget | null;
}

export type RefreshClaim =
  | { claimed: true }
  | { claimed: false; retryAt: Date };

export interface DueShipment {
  id: string;
  tenantId: string;
  provider: ShippingProviderCode;
}

export interface ShipmentTrackingStore {
  findForTracking(shipmentId: string): Promise<TrackingShipment | null>;
  /** Tenant-scoped; null when the shipment does not exist. */
  claimRefresh(
    shipmentId: string,
    now: Date,
    minIntervalMs: number,
  ): Promise<RefreshClaim | null>;
  /** Tenant-scoped, one transaction; null when the shipment does not exist. */
  ingest(
    shipmentId: string,
    input: TrackingIngestInput,
  ): Promise<TrackingIngestOutcome | null>;
  /** Cross-tenant: trackable shipments not pulled since `staleBefore`. */
  findDue(
    providers: readonly ShippingProviderCode[],
    staleBefore: Date,
    limit: number,
  ): Promise<DueShipment[]>;
  /** Cross-tenant compare-and-set of `lastTrackedAt`; false when lost. */
  claimDue(
    candidate: DueShipment,
    staleBefore: Date,
    now: Date,
  ): Promise<boolean>;
  /**
   * S5 (L45) — cross-tenant: uncertain purchases of `providers` with a
   * provider shipment id (PURCHASE_UNKNOWN, or PURCHASING created before
   * `purchasingBefore`), created after `createdAfter`, not looked at since
   * `staleBefore` (`lastTrackedAt`), oldest look first.
   */
  findPendingLabels(
    providers: readonly ShippingProviderCode[],
    staleBefore: Date,
    purchasingBefore: Date,
    createdAfter: Date,
    limit: number,
  ): Promise<DueShipment[]>;
  /** S5 — cross-tenant compare-and-set of `lastTrackedAt`; false when lost. */
  claimPendingLabel(
    candidate: DueShipment,
    staleBefore: Date,
    purchasingBefore: Date,
    now: Date,
  ): Promise<boolean>;
  /**
   * FE refund follow-up — cross-tenant: FAILED shipments of `providers`
   * with a provider shipment id and `providerRef.providerPaymentStatus =
   * 'paid'` (charged, refund pending), created after `createdAfter`, not
   * looked at since `staleBefore` (`lastTrackedAt`), oldest look first.
   */
  findRefundChecks(
    providers: readonly ShippingProviderCode[],
    staleBefore: Date,
    createdAfter: Date,
    limit: number,
  ): Promise<DueShipment[]>;
  /** FE — cross-tenant compare-and-set of `lastTrackedAt`; false when lost. */
  claimRefundCheck(
    candidate: DueShipment,
    staleBefore: Date,
    now: Date,
  ): Promise<boolean>;
  /** Cross-tenant: shipments of the provider with that id / tracking number. */
  findWebhookShipments(
    provider: ShippingProviderCode,
    providerShipmentId: string | null,
    trackingNumber: string | null,
  ): Promise<Array<{ id: string; tenantId: string }>>;
}

export const SHIPMENT_TRACKING_STORE = Symbol('SHIPMENT_TRACKING_STORE');

/**
 * The trackable statuses as fixed enum LITERALS (not bound parameters, not a
 * `::text` cast): `"status" IN (${TRACKABLE_SQL})` then matches the predicate
 * of the partial index `shipments_tracking_due_idx`, so the poller's due
 * query can use it. Safe as raw SQL: a constant list of enum identifiers,
 * checked here.
 */
const TRACKABLE_SQL = Prisma.raw(
  TRACKABLE_SHIPMENT_STATUSES.map((status) => {
    if (!/^[A-Z_]+$/.test(status)) {
      throw new Error(`invalid shipment status literal: ${status}`);
    }
    return `'${status}'`;
  }).join(', '),
);

interface PreparedEvent {
  id: string;
  occurredAt: Date;
  plannedStatus: NormalizedTrackingEvent['status'];
  storedStatus: string;
  rawStatus: string;
  description: string | null;
  location: string | null;
  dedupeHash: string;
}

@Injectable()
export class PrismaShipmentTrackingStore implements ShipmentTrackingStore {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly prisma: PrismaService,
    // reserved-stock / T1 (S4) — carrier dispatch / delivery converts an
    // AT_DELIVERY reservation. Optional only for narrow unit doubles.
    @Optional() private readonly saleStock?: SaleStockService,
  ) {}

  private tenantId(): string {
    return this.tenantPrisma.getTenantId();
  }

  findForTracking(shipmentId: string): Promise<TrackingShipment | null> {
    return this.tenantPrisma.getClient().shipment.findFirst({
      where: { id: shipmentId, tenantId: this.tenantId() },
      select: {
        id: true,
        saleId: true,
        provider: true,
        providerShipmentId: true,
        trackingNumber: true,
        carrier: true,
        status: true,
        lastTrackedAt: true,
      },
    });
  }

  async claimRefresh(
    shipmentId: string,
    now: Date,
    minIntervalMs: number,
  ): Promise<RefreshClaim | null> {
    const tenantId = this.tenantId();
    const client = this.tenantPrisma.getClient();
    const threshold = new Date(now.getTime() - minIntervalMs);
    const claimed = await client.$executeRaw`
      UPDATE "shipments" SET "lastTrackedAt" = ${now}
      WHERE "id" = ${shipmentId} AND "tenantId" = ${tenantId}
        AND ("lastTrackedAt" IS NULL OR "lastTrackedAt" <= ${threshold})`;
    if (claimed === 1) return { claimed: true };
    const row = await client.shipment.findFirst({
      where: { id: shipmentId, tenantId },
      select: { lastTrackedAt: true },
    });
    if (!row) return null;
    const last = row.lastTrackedAt ?? now;
    return {
      claimed: false,
      retryAt: new Date(last.getTime() + minIntervalMs),
    };
  }

  ingest(
    shipmentId: string,
    input: TrackingIngestInput,
  ): Promise<TrackingIngestOutcome | null> {
    return this.tenantPrisma.runInTransaction(async () => {
      const tenantId = this.tenantId();
      const tx = this.tenantPrisma.getClient();
      const head = await tx.shipment.findFirst({
        where: { id: shipmentId, tenantId },
        select: { saleId: true },
      });
      if (!head) return null;
      // Lock order: sale, then shipment (same as the label purchase).
      await tx.$queryRaw`
        SELECT "id" FROM "sales"
        WHERE "id" = ${head.saleId} AND "tenantId" = ${tenantId}
        FOR UPDATE`;
      const [locked] = await tx.$queryRaw<
        Array<{
          status: ShipmentStatus;
          carrier: string;
          trackingNumber: string | null;
        }>
      >`
        SELECT "status"::text AS "status", "carrier", "trackingNumber"
        FROM "shipments"
        WHERE "id" = ${shipmentId} AND "tenantId" = ${tenantId}
        FOR UPDATE`;
      if (!locked) return null;
      const [{ last }] = await tx.$queryRaw<Array<{ last: Date | null }>>`
        SELECT MAX("occurredAt") AS "last" FROM "shipment_tracking_events"
        WHERE "shipmentId" = ${shipmentId} AND "tenantId" = ${tenantId}
          AND "source" IN ('POLL', 'WEBHOOK')`;

      const prepared = this.prepare(input, locked.status);
      const insertedHashes = await this.insertEvents(
        tenantId,
        shipmentId,
        input.source,
        prepared,
      );
      const fresh = prepared.filter((event) =>
        insertedHashes.has(event.dedupeHash),
      );
      const next = planShipmentStatus(
        locked.status,
        last,
        fresh.map((event) => ({
          status: event.plannedStatus,
          occurredAt: event.occurredAt,
        })),
      );
      if (next !== locked.status) {
        await tx.shipment.updateMany({
          where: { id: shipmentId, tenantId, status: locked.status },
          data: { status: next },
        });
        if (locked.status === 'CANCEL_REQUESTED' && next === 'CANCELLED') {
          // T6 verify D3 — the provider confirmed our cancel: stamp it and
          // mark the refund pending, never overwriting what is known.
          await tx.shipment.updateMany({
            where: {
              id: shipmentId,
              tenantId,
              status: 'CANCELLED',
              cancelledAt: null,
            },
            data: { cancelledAt: input.receivedAt },
          });
          await tx.shipment.updateMany({
            where: {
              id: shipmentId,
              tenantId,
              status: 'CANCELLED',
              refundStatus: 'NONE',
            },
            data: { refundStatus: 'PENDING' },
          });
        }
      }
      const target = await this.saleTarget(
        tenantId,
        head.saleId,
        shipmentId,
        locked.status,
        next,
        fresh.length,
      );
      const written = target
        ? await this.mapSale(tenantId, head.saleId, target, {
            carrierName: locked.carrier,
            trackingRef: locked.trackingNumber,
            estimatedDeliveryAt: input.estimatedDeliveryAt,
          })
        : false;
      return {
        inserted: fresh.length,
        previousStatus: locked.status,
        status: next,
        saleDeliveryStatus: written ? target : null,
      };
    });
  }

  /**
   * The sale target of this ingestion, or null when the sale must not move:
   *   - a status CHANGE maps the sale (§5.1);
   *   - without a change, only a still-moving shipment (target SHIPPED) with
   *     new events re-maps it (carrier data / new estimate); a terminal
   *     shipment that only gains events (late scans, webhook retries) never
   *     touches the sale again;
   *   - never when the sale has ANOTHER active shipment (not CANCELLED /
   *     FAILED): an old cancelled label's late events must not override the
   *     label the order bought after it. At most one active shipment per sale
   *     (`shipments_one_active_per_sale`), so any other active one is newer.
   * The sale row is locked by the caller, so a concurrent purchase cannot
   * insert that newer shipment in between.
   */
  private async saleTarget(
    tenantId: string,
    saleId: string,
    shipmentId: string,
    previous: ShipmentStatus,
    next: ShipmentStatus,
    inserted: number,
  ): Promise<SaleDeliveryTarget | null> {
    const target = saleDeliveryFor(next);
    if (!target) return null;
    const changed = next !== previous;
    if (!changed && !(inserted > 0 && target === 'SHIPPED')) return null;
    const newerActive = await this.tenantPrisma.getClient().shipment.count({
      where: {
        tenantId,
        saleId,
        id: { not: shipmentId },
        status: { notIn: ['CANCELLED', 'FAILED'] },
      },
    });
    return newerActive === 0 ? target : null;
  }

  /** Normalized events → rows; unknown statuses keep the locked status. */
  private prepare(
    input: TrackingIngestInput,
    lockedStatus: ShipmentStatus,
  ): PreparedEvent[] {
    const byHash = new Map<string, PreparedEvent>();
    for (const event of input.events) {
      const dedupeHash = trackingDedupeHash(event);
      if (byHash.has(dedupeHash)) continue;
      byHash.set(dedupeHash, {
        id: randomUUID(),
        occurredAt: event.occurredAt ?? input.receivedAt,
        plannedStatus: event.status,
        storedStatus: event.status ?? lockedStatus,
        rawStatus: event.rawStatus,
        description: event.description,
        location: event.location,
        dedupeHash,
      });
    }
    return [...byHash.values()];
  }

  private async insertEvents(
    tenantId: string,
    shipmentId: string,
    source: 'POLL' | 'WEBHOOK',
    events: PreparedEvent[],
  ): Promise<Set<string>> {
    if (events.length === 0) return new Set();
    const values = Prisma.join(
      events.map(
        (event) => Prisma.sql`(
          ${event.id}, ${tenantId}, ${shipmentId}, ${event.occurredAt},
          ${event.storedStatus}, ${event.rawStatus}, ${event.description},
          ${event.location}, ${source}::"ShipmentEventSource",
          ${event.dedupeHash}
        )`,
      ),
    );
    const rows = await this.tenantPrisma.getClient().$queryRaw<
      Array<{ dedupeHash: string }>
    >`
      INSERT INTO "shipment_tracking_events"
        ("id", "tenantId", "shipmentId", "occurredAt", "status", "rawStatus",
         "description", "location", "source", "dedupeHash")
      VALUES ${values}
      ON CONFLICT ("shipmentId", "dedupeHash") DO NOTHING
      RETURNING "dedupeHash"`;
    return new Set(rows.map((row) => row.dedupeHash));
  }

  /** §5.1 — conditional: CONFIRMED CARRIER sales only, never backwards. */
  private async mapSale(
    tenantId: string,
    saleId: string,
    target: SaleDeliveryTarget,
    carrier: {
      carrierName: string;
      trackingRef: string | null;
      estimatedDeliveryAt: Date | null;
    },
  ): Promise<boolean> {
    const base = {
      id: saleId,
      tenantId,
      status: 'CONFIRMED' as const,
      deliveryMethod: 'CARRIER' as const,
    };
    const sales = this.tenantPrisma.getClient().sale;
    if (target === 'SHIPPED') {
      const written = await sales.updateMany({
        where: { ...base, deliveryStatus: { in: ['PENDING', 'SHIPPED'] } },
        data: {
          deliveryStatus: 'SHIPPED',
          carrierName: carrier.carrierName,
          trackingRef: carrier.trackingRef,
          ...(carrier.estimatedDeliveryAt
            ? { estimatedDeliveryAt: carrier.estimatedDeliveryAt }
            : {}),
        },
      });
      if (written.count === 1) await this.convertReservation(saleId);
      return written.count === 1;
    }
    if (target === 'DELIVERED') {
      const written = await sales.updateMany({
        where: { ...base, deliveryStatus: { in: ['PENDING', 'SHIPPED'] } },
        data: { deliveryStatus: 'DELIVERED' },
      });
      if (written.count === 1) await this.convertReservation(saleId);
      return written.count === 1;
    }
    const written = await sales.updateMany({
      where: { ...base, deliveryStatus: 'SHIPPED' },
      data: { deliveryStatus: 'PENDING' },
    });
    return written.count === 1;
  }

  /**
   * reserved-stock / T1 (S4) — the parcel left (or arrived): an AT_DELIVERY
   * reservation becomes a SALE, in this transaction (sale row locked by
   * `ingest`, then the stock). Idempotent; no-op for AT_SALE sales. A label
   * cancelled afterwards (SHIPPED → PENDING) does not re-reserve.
   */
  private async convertReservation(saleId: string): Promise<void> {
    await this.saleStock?.convertReservation({
      saleId,
      actor: { kind: 'system', userId: '' },
      // reserved-stock / T2 (S7) — a carrier fact cannot be refused: a sale
      // with a shortage re-reserves when it can, else converts what it holds
      // and keeps the shortage flagged (re-reserve endpoint).
      onShortage: 'keep',
    });
  }

  findDue(
    providers: readonly ShippingProviderCode[],
    staleBefore: Date,
    limit: number,
  ): Promise<DueShipment[]> {
    if (providers.length === 0) return Promise.resolve([]);
    const providerList = Prisma.join(
      providers.map((p) => Prisma.sql`${p}::"ShippingProviderCode"`),
    );
    return this.prisma.$queryRaw<DueShipment[]>`
      SELECT "id", "tenantId", "provider"::text AS "provider"
      FROM "shipments"
      WHERE "status" IN (${TRACKABLE_SQL})
        AND "trackingNumber" IS NOT NULL
        AND "provider" IN (${providerList})
        AND ("lastTrackedAt" IS NULL OR "lastTrackedAt" <= ${staleBefore})
      ORDER BY "lastTrackedAt" ASC NULLS FIRST, "id"
      LIMIT ${limit}`;
  }

  async claimDue(
    candidate: DueShipment,
    staleBefore: Date,
    now: Date,
  ): Promise<boolean> {
    const claimed = await this.prisma.$executeRaw`
      UPDATE "shipments" SET "lastTrackedAt" = ${now}
      WHERE "id" = ${candidate.id} AND "tenantId" = ${candidate.tenantId}
        AND "status" IN (${TRACKABLE_SQL})
        AND ("lastTrackedAt" IS NULL OR "lastTrackedAt" <= ${staleBefore})`;
    return claimed === 1;
  }

  findPendingLabels(
    providers: readonly ShippingProviderCode[],
    staleBefore: Date,
    purchasingBefore: Date,
    createdAfter: Date,
    limit: number,
  ): Promise<DueShipment[]> {
    if (providers.length === 0) return Promise.resolve([]);
    const providerList = Prisma.join(
      providers.map((p) => Prisma.sql`${p}::"ShippingProviderCode"`),
    );
    return this.prisma.$queryRaw<DueShipment[]>`
      SELECT "id", "tenantId", "provider"::text AS "provider"
      FROM "shipments"
      WHERE ("status" = 'PURCHASE_UNKNOWN'
          OR ("status" = 'PURCHASING' AND "createdAt" <= ${purchasingBefore}))
        AND "providerShipmentId" IS NOT NULL
        AND "provider" IN (${providerList})
        AND "createdAt" >= ${createdAfter}
        AND ("lastTrackedAt" IS NULL OR "lastTrackedAt" <= ${staleBefore})
      ORDER BY "lastTrackedAt" ASC NULLS FIRST, "id"
      LIMIT ${limit}`;
  }

  async claimPendingLabel(
    candidate: DueShipment,
    staleBefore: Date,
    purchasingBefore: Date,
    now: Date,
  ): Promise<boolean> {
    const claimed = await this.prisma.$executeRaw`
      UPDATE "shipments" SET "lastTrackedAt" = ${now}
      WHERE "id" = ${candidate.id} AND "tenantId" = ${candidate.tenantId}
        AND ("status" = 'PURCHASE_UNKNOWN'
          OR ("status" = 'PURCHASING' AND "createdAt" <= ${purchasingBefore}))
        AND ("lastTrackedAt" IS NULL OR "lastTrackedAt" <= ${staleBefore})`;
    return claimed === 1;
  }

  findRefundChecks(
    providers: readonly ShippingProviderCode[],
    staleBefore: Date,
    createdAfter: Date,
    limit: number,
  ): Promise<DueShipment[]> {
    if (providers.length === 0) return Promise.resolve([]);
    const providerList = Prisma.join(
      providers.map((p) => Prisma.sql`${p}::"ShippingProviderCode"`),
    );
    return this.prisma.$queryRaw<DueShipment[]>`
      SELECT "id", "tenantId", "provider"::text AS "provider"
      FROM "shipments"
      WHERE "status" = 'FAILED'
        AND "providerRef"->>'providerPaymentStatus' = 'paid'
        AND "providerShipmentId" IS NOT NULL
        AND "provider" IN (${providerList})
        AND "createdAt" >= ${createdAfter}
        AND ("lastTrackedAt" IS NULL OR "lastTrackedAt" <= ${staleBefore})
      ORDER BY "lastTrackedAt" ASC NULLS FIRST, "id"
      LIMIT ${limit}`;
  }

  async claimRefundCheck(
    candidate: DueShipment,
    staleBefore: Date,
    now: Date,
  ): Promise<boolean> {
    const claimed = await this.prisma.$executeRaw`
      UPDATE "shipments" SET "lastTrackedAt" = ${now}
      WHERE "id" = ${candidate.id} AND "tenantId" = ${candidate.tenantId}
        AND "status" = 'FAILED'
        AND "providerRef"->>'providerPaymentStatus' = 'paid'
        AND ("lastTrackedAt" IS NULL OR "lastTrackedAt" <= ${staleBefore})`;
    return claimed === 1;
  }

  async findWebhookShipments(
    provider: ShippingProviderCode,
    providerShipmentId: string | null,
    trackingNumber: string | null,
  ): Promise<Array<{ id: string; tenantId: string }>> {
    const or: Prisma.ShipmentWhereInput[] = [];
    if (providerShipmentId) or.push({ providerShipmentId });
    if (trackingNumber) or.push({ trackingNumber });
    if (or.length === 0) return [];
    return this.prisma.shipment.findMany({
      where: { provider, OR: or },
      select: { id: true, tenantId: true },
      take: 2,
    });
  }
}
