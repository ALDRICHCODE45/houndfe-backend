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
 *      never DELIVERED back).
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
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { ShippingProviderCode } from '@prisma/client';
import { PrismaService } from '../../../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../../../shared/prisma/tenant-prisma.service';
import type { NormalizedTrackingEvent } from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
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
  /** Cross-tenant: shipments of the provider with that id / tracking number. */
  findWebhookShipments(
    provider: ShippingProviderCode,
    providerShipmentId: string | null,
    trackingNumber: string | null,
  ): Promise<Array<{ id: string; tenantId: string }>>;
}

export const SHIPMENT_TRACKING_STORE = Symbol('SHIPMENT_TRACKING_STORE');

const TRACKABLE_SQL = Prisma.join(
  TRACKABLE_SHIPMENT_STATUSES.map((status) => Prisma.sql`${status}`),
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
      }
      const target =
        next !== locked.status || fresh.length > 0
          ? saleDeliveryFor(next)
          : null;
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
      return written.count === 1;
    }
    if (target === 'DELIVERED') {
      const written = await sales.updateMany({
        where: { ...base, deliveryStatus: { in: ['PENDING', 'SHIPPED'] } },
        data: { deliveryStatus: 'DELIVERED' },
      });
      return written.count === 1;
    }
    const written = await sales.updateMany({
      where: { ...base, deliveryStatus: 'SHIPPED' },
      data: { deliveryStatus: 'PENDING' },
    });
    return written.count === 1;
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
      WHERE "status"::text IN (${TRACKABLE_SQL})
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
        AND "status"::text IN (${TRACKABLE_SQL})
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
