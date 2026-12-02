/**
 * pos-orders-shipping / T6 (S7; contract §4.5, §4.6) — persistence of the
 * label cancel and the carrier pickup request, with the never-twice
 * discipline of the purchase (§4.3):
 *
 *   - one transaction locks the sale, then the shipment (the order of the
 *     purchase and of tracking ingestion), takes the operation's
 *     `SaleIdempotency` slot (`shipment_cancel` / `shipment_pickup`),
 *     re-checks the locked shipment and COMMITS the intermediate state
 *     (CANCEL_REQUESTED / pickup REQUESTING) BEFORE the provider is called;
 *   - the outcome is written compare-and-set on that intermediate state, so
 *     a concurrent tracking update or a second request never overwrites it;
 *     a lost compare-and-set still settles the slot SUCCEEDED (the key
 *     replays the shipment as it is, never stays IN_FLIGHT);
 *   - a cancel with a NEW key is refused (`cancel_in_progress`) while the
 *     shipment is CANCEL_REQUESTED with another key's `shipment_cancel` slot
 *     IN_FLIGHT (and recent: a crashed request must not block forever), so
 *     concurrent cancels never call the provider twice.
 *
 * Every query repeats the tenant id (raw SQL included).
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { ShipmentRefundStatus } from '@prisma/client';
import type { PickupInfo } from '../../../../shipping/pos-quotes/domain/pos-quote';
import type { RequestedPickup } from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import { TenantPrismaService } from '../../../../shared/prisma/tenant-prisma.service';
import {
  SHIPMENT_EVENT_SELECT,
  SHIPMENT_RECORD_SELECT,
} from '../shipment-select';
import type { ShipmentRecord, ShipmentStatus } from '../shipment-view';
import {
  acquireShipmentSlot,
  eventDedupeHash,
  lookupShipmentSlot,
  type IdempotencyLookup,
  type NewShipmentEvent,
  type ShipmentWithEvents,
} from '../shipment.store';

export const SHIPMENT_CANCEL_OPERATION = 'shipment_cancel';
export const SHIPMENT_PICKUP_OPERATION = 'shipment_pickup';
export type ShipmentActionOperation =
  | typeof SHIPMENT_CANCEL_OPERATION
  | typeof SHIPMENT_PICKUP_OPERATION;

export type BeginActionOutcome =
  | { kind: 'started'; shipment: ShipmentRecord; token: string }
  /** T6 verify D1 — another key's cancel of this shipment is in flight. */
  | { kind: 'cancel_in_progress'; shipmentId: string }
  | Exclude<IdempotencyLookup, { kind: 'none' }>;

/**
 * How long an IN_FLIGHT `shipment_cancel` slot blocks a cancel with another
 * key. The provider call is bounded by seconds; past this a crashed request
 * no longer blocks the reconcile-by-new-key path.
 */
export const CANCEL_IN_FLIGHT_LEASE_MS = 10 * 60_000;

/** Rolls the begin transaction back (slot included) when busy. */
class CancelInProgressSignal extends Error {}

/** What the pickup rules need besides the shipment (§10.6). */
export interface PickupContext {
  /** The order's selected POS option when it is the shipment's service. */
  option: {
    carrier: string;
    service: string;
    pickup: PickupInfo | null;
  } | null;
  /** Package weight as bought (grams); null when unreadable. */
  weightGrams: number | null;
}

export type CancelFinish =
  | {
      kind: 'cancelled';
      refundStatus: ShipmentRefundStatus;
      refundedCents: number | null;
      at: Date;
      event: NewShipmentEvent;
    }
  /** Provider took it, not confirmed: stays CANCEL_REQUESTED. */
  | { kind: 'pending'; event: NewShipmentEvent }
  /** Uncertain outcome: stays CANCEL_REQUESTED, never retried. */
  | { kind: 'unknown'; event: NewShipmentEvent }
  /** Definite refusal / rejection: the previous status comes back. */
  | {
      kind: 'reverted';
      restoreStatus: ShipmentStatus;
      event: NewShipmentEvent;
    };

export type PickupFinish =
  | { kind: 'requested'; pickup: RequestedPickup; event: NewShipmentEvent }
  | { kind: 'unknown'; event: NewShipmentEvent }
  | { kind: 'refused'; event: NewShipmentEvent | null };

export interface ShipmentActionStore {
  tenantId(): string;
  findShipment(shipmentId: string): Promise<ShipmentRecord | null>;
  /** `eventsCap` null → every event. Newest first. */
  getShipment(
    shipmentId: string,
    eventsCap: number | null,
  ): Promise<ShipmentWithEvents | null>;
  findPickupContext(shipment: ShipmentRecord): Promise<PickupContext>;
  lookupIdempotency(
    operation: ShipmentActionOperation,
    key: string,
    requestHash: string,
  ): Promise<IdempotencyLookup>;
  /**
   * Locks sale + shipment, takes the `shipment_cancel` slot, runs `check` on
   * the locked shipment (throws to abort: the slot rolls back) and commits
   * CANCEL_REQUESTED (+ who / why / when, the status to restore) with a
   * SYSTEM event. `cancel_in_progress` (nothing written, slot rolled back)
   * when the locked shipment is CANCEL_REQUESTED and another key's cancel
   * slot is still IN_FLIGHT.
   */
  beginCancel(
    shipmentId: string,
    key: string,
    requestHash: string,
    check: (locked: ShipmentRecord) => void,
    input: { reason: string; userId: string; at: Date },
  ): Promise<BeginActionOutcome>;
  /**
   * Compare-and-set on CANCEL_REQUESTED; settles the slot (`reverted` →
   * FAILED: the same key may try again; else SUCCEEDED). `cancelled` also
   * moves a SHIPPED order sale back to PENDING (§5.1); `reverted` restores
   * PICKUP_REQUESTED instead of PURCHASED when a pickup is on record. Null
   * when the shipment left CANCEL_REQUESTED meanwhile (nothing written but
   * the slot, settled SUCCEEDED).
   */
  finishCancel(
    shipmentId: string,
    token: string,
    finish: CancelFinish,
  ): Promise<ShipmentRecord | null>;
  /**
   * Locks sale + shipment, takes the `shipment_pickup` slot, runs `check`
   * and commits pickup REQUESTING with the asked date / window.
   */
  beginPickup(
    shipmentId: string,
    key: string,
    requestHash: string,
    check: (locked: ShipmentRecord) => void,
    input: { date: string; windowFrom: string | null; windowTo: string | null },
  ): Promise<BeginActionOutcome>;
  /**
   * Compare-and-set on pickup REQUESTING; `requested` also moves a
   * PURCHASED shipment to PICKUP_REQUESTED. Slot: `refused` → FAILED, else
   * SUCCEEDED. Null when the pickup left REQUESTING meanwhile (nothing
   * written but the slot, settled SUCCEEDED).
   */
  finishPickup(
    shipmentId: string,
    token: string,
    finish: PickupFinish,
  ): Promise<ShipmentRecord | null>;
}

export const SHIPMENT_ACTION_STORE = Symbol('SHIPMENT_ACTION_STORE');

const json = (value: unknown): Prisma.InputJsonValue =>
  // SAFETY: a JSON round trip of a plain object yields a JSON value.
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

const dateOnly = (date: string): Date => new Date(`${date}T00:00:00.000Z`);

/** The stored POS option / package shapes this store reads. */
interface StoredOptionShape {
  optionId?: unknown;
  carrier?: unknown;
  service?: unknown;
  pickup?: unknown;
}

const normalize = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

@Injectable()
export class PrismaShipmentActionStore implements ShipmentActionStore {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  tenantId(): string {
    return this.tenantPrisma.getTenantId();
  }

  private client() {
    return this.tenantPrisma.getClient();
  }

  findShipment(shipmentId: string): Promise<ShipmentRecord | null> {
    return this.client().shipment.findFirst({
      where: { id: shipmentId, tenantId: this.tenantId() },
      select: SHIPMENT_RECORD_SELECT,
    });
  }

  async getShipment(
    shipmentId: string,
    eventsCap: number | null,
  ): Promise<ShipmentWithEvents | null> {
    const row = await this.client().shipment.findFirst({
      where: { id: shipmentId, tenantId: this.tenantId() },
      select: {
        ...SHIPMENT_RECORD_SELECT,
        events: {
          orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
          ...(eventsCap === null ? {} : { take: eventsCap }),
          select: SHIPMENT_EVENT_SELECT,
        },
      },
    });
    if (!row) return null;
    const { events, ...record } = row;
    return { record, events };
  }

  async findPickupContext(shipment: ShipmentRecord): Promise<PickupContext> {
    const tenantId = this.tenantId();
    const prisma = this.client();
    const [sale, row] = await Promise.all([
      prisma.sale.findFirst({
        where: { id: shipment.saleId, tenantId },
        select: {
          shippingQuoteRecordId: true,
          selectedShippingOptionId: true,
        },
      }),
      prisma.shipment.findFirst({
        where: { id: shipment.id, tenantId },
        select: { package: true },
      }),
    ]);
    const quote = sale?.shippingQuoteRecordId
      ? await prisma.shippingQuote.findFirst({
          where: {
            id: sale.shippingQuoteRecordId,
            tenantId,
            source: 'POS',
            saleId: shipment.saleId,
          },
          select: { options: true },
        })
      : null;
    // SAFETY: POS quote JSON is written only by `PosOrderShippingService`.
    const options = Array.isArray(quote?.options)
      ? (quote.options as StoredOptionShape[])
      : [];
    const selected = options.find(
      (o) => o.optionId === sale?.selectedShippingOptionId,
    );
    // Only when it is the bought service (a re-selection is blocked while
    // a shipment is active, so this is the normal case).
    const matches =
      selected &&
      typeof selected.carrier === 'string' &&
      typeof selected.service === 'string' &&
      normalize(selected.carrier) === normalize(shipment.carrier) &&
      normalize(selected.service) === normalize(shipment.service);
    const weight = (row?.package as { weightGrams?: unknown } | null)
      ?.weightGrams;
    return {
      option: matches
        ? {
            carrier: selected.carrier as string,
            service: selected.service as string,
            pickup:
              typeof selected.pickup === 'object' && selected.pickup !== null
                ? (selected.pickup as PickupInfo)
                : null,
          }
        : null,
      weightGrams:
        typeof weight === 'number' && Number.isFinite(weight) && weight > 0
          ? weight
          : null,
    };
  }

  lookupIdempotency(
    operation: ShipmentActionOperation,
    key: string,
    requestHash: string,
  ): Promise<IdempotencyLookup> {
    return lookupShipmentSlot(
      this.client(),
      this.tenantId(),
      operation,
      key,
      requestHash,
    );
  }

  beginCancel(
    shipmentId: string,
    key: string,
    requestHash: string,
    check: (locked: ShipmentRecord) => void,
    input: { reason: string; userId: string; at: Date },
  ): Promise<BeginActionOutcome> {
    return this.begin(
      SHIPMENT_CANCEL_OPERATION,
      shipmentId,
      key,
      requestHash,
      check,
      async (locked, tenantId) => {
        const moved = await this.client().shipment.updateMany({
          where: { id: shipmentId, tenantId, status: locked.status },
          data: {
            status: 'CANCEL_REQUESTED',
            // A repeated cancel keeps the status the FIRST request saw.
            cancelFromStatus:
              locked.status === 'CANCEL_REQUESTED'
                ? (locked.cancelFromStatus ?? null)
                : locked.status,
            cancelReason: input.reason,
            cancelledByUserId: input.userId,
            cancelRequestedAt: input.at,
          },
        });
        if (moved.count !== 1) throw new Error('Shipment lock lost');
        await this.insertEvent(tenantId, shipmentId, {
          status: 'CANCEL_REQUESTED',
          description: 'Cancelación solicitada',
          occurredAt: input.at,
          source: 'SYSTEM',
        });
      },
      async (locked, tenantId, saleId, token) => {
        if (locked.status !== 'CANCEL_REQUESTED') return false;
        const others = await this.client().saleIdempotency.count({
          where: {
            tenantId,
            operation: SHIPMENT_CANCEL_OPERATION,
            saleId,
            status: 'IN_FLIGHT',
            id: { not: token },
            updatedAt: {
              gte: new Date(Date.now() - CANCEL_IN_FLIGHT_LEASE_MS),
            },
            responseJson: { path: ['shipmentId'], equals: shipmentId },
          },
        });
        return others > 0;
      },
    );
  }

  beginPickup(
    shipmentId: string,
    key: string,
    requestHash: string,
    check: (locked: ShipmentRecord) => void,
    input: { date: string; windowFrom: string | null; windowTo: string | null },
  ): Promise<BeginActionOutcome> {
    return this.begin(
      SHIPMENT_PICKUP_OPERATION,
      shipmentId,
      key,
      requestHash,
      check,
      async (locked, tenantId) => {
        const moved = await this.client().shipment.updateMany({
          where: {
            id: shipmentId,
            tenantId,
            status: locked.status,
            pickupStatus: null,
          },
          data: {
            pickupStatus: 'REQUESTING',
            pickupDate: dateOnly(input.date),
            pickupWindowFrom: input.windowFrom,
            pickupWindowTo: input.windowTo,
            pickupRef: null,
          },
        });
        if (moved.count !== 1) throw new Error('Shipment lock lost');
      },
    );
  }

  finishCancel(
    shipmentId: string,
    token: string,
    finish: CancelFinish,
  ): Promise<ShipmentRecord | null> {
    return this.tenantPrisma.runInTransaction(async () => {
      const prisma = this.client();
      const tenantId = this.tenantId();
      const head = await this.lockSaleThenShipment(tenantId, shipmentId);
      if (!head) return null;
      const locked = await this.findShipment(shipmentId);
      // T6 verify D4 — a pickup confirmed meanwhile is not forgotten.
      const restoreStatus: ShipmentStatus | null =
        finish.kind !== 'reverted'
          ? null
          : finish.restoreStatus === 'PURCHASED' &&
              locked?.pickupStatus === 'REQUESTED'
            ? 'PICKUP_REQUESTED'
            : finish.restoreStatus;
      const data: Prisma.ShipmentUpdateManyMutationInput =
        finish.kind === 'cancelled'
          ? {
              status: 'CANCELLED',
              refundStatus: finish.refundStatus,
              refundedCents: finish.refundedCents,
              cancelledAt: finish.at,
            }
          : restoreStatus !== null
            ? {
                status: restoreStatus,
                cancelFromStatus: null,
                cancelReason: null,
                cancelledByUserId: null,
                cancelRequestedAt: null,
              }
            : finish.kind === 'pending'
              ? { refundStatus: 'PENDING' }
              : // Uncertain: nothing changes but the row must match (an empty
                // update matches nothing in Prisma).
                { updatedAt: finish.event.occurredAt };
      const moved = await prisma.shipment.updateMany({
        where: { id: shipmentId, tenantId, status: 'CANCEL_REQUESTED' },
        data,
      });
      if (moved.count !== 1) {
        // T6 verify D2 — never leave the key IN_FLIGHT: it replays the
        // shipment as tracking / the other request left it.
        await this.settle(tenantId, token, shipmentId, 'SUCCEEDED');
        return null;
      }
      await this.insertEvent(
        tenantId,
        shipmentId,
        restoreStatus !== null
          ? { ...finish.event, status: restoreStatus }
          : finish.event,
      );
      if (finish.kind === 'cancelled') {
        // §5.1 — CANCELLED → PENDING (only a SHIPPED order sale moves; the
        // order may buy a new label).
        await prisma.sale.updateMany({
          where: {
            id: head.saleId,
            tenantId,
            status: 'CONFIRMED',
            deliveryMethod: 'CARRIER',
            deliveryStatus: 'SHIPPED',
          },
          data: { deliveryStatus: 'PENDING' },
        });
      }
      await this.settle(
        tenantId,
        token,
        shipmentId,
        finish.kind === 'reverted' ? 'FAILED' : 'SUCCEEDED',
      );
      return this.findShipment(shipmentId);
    });
  }

  finishPickup(
    shipmentId: string,
    token: string,
    finish: PickupFinish,
  ): Promise<ShipmentRecord | null> {
    return this.tenantPrisma.runInTransaction(async () => {
      const prisma = this.client();
      const tenantId = this.tenantId();
      const head = await this.lockSaleThenShipment(tenantId, shipmentId);
      if (!head) return null;
      const data: Prisma.ShipmentUpdateManyMutationInput =
        finish.kind === 'requested'
          ? {
              pickupStatus: 'REQUESTED',
              pickupRef: finish.pickup.ref,
              pickupDate: dateOnly(finish.pickup.date),
              pickupWindowFrom: finish.pickup.windowFrom,
              pickupWindowTo: finish.pickup.windowTo,
            }
          : finish.kind === 'unknown'
            ? { pickupStatus: 'UNKNOWN' }
            : {
                pickupStatus: null,
                pickupDate: null,
                pickupWindowFrom: null,
                pickupWindowTo: null,
                pickupRef: null,
              };
      const moved = await prisma.shipment.updateMany({
        where: { id: shipmentId, tenantId, pickupStatus: 'REQUESTING' },
        data,
      });
      if (moved.count !== 1) {
        // T6 verify D2 — settle the key even when nothing is written.
        await this.settle(tenantId, token, shipmentId, 'SUCCEEDED');
        return null;
      }
      if (finish.kind === 'requested') {
        // Only a still-PURCHASED label moves (tracking may be ahead).
        await prisma.shipment.updateMany({
          where: { id: shipmentId, tenantId, status: 'PURCHASED' },
          data: { status: 'PICKUP_REQUESTED' },
        });
      }
      if (finish.event) {
        await this.insertEvent(tenantId, shipmentId, finish.event);
      }
      await this.settle(
        tenantId,
        token,
        shipmentId,
        finish.kind === 'refused' ? 'FAILED' : 'SUCCEEDED',
      );
      return this.findShipment(shipmentId);
    });
  }

  // ── helpers ───────────────────────────────────────────────────────────

  private begin(
    operation: ShipmentActionOperation,
    shipmentId: string,
    key: string,
    requestHash: string,
    check: (locked: ShipmentRecord) => void,
    apply: (locked: ShipmentRecord, tenantId: string) => Promise<void>,
    busy?: (
      locked: ShipmentRecord,
      tenantId: string,
      saleId: string,
      token: string,
    ) => Promise<boolean>,
  ): Promise<BeginActionOutcome> {
    return this.tenantPrisma
      .runInTransaction(async (): Promise<BeginActionOutcome> => {
        const tenantId = this.tenantId();
        const head = await this.lockSaleThenShipment(tenantId, shipmentId);
        const locked = head ? await this.findShipment(shipmentId) : null;
        if (!head || !locked) throw new Error('Shipment not found');
        const token = await acquireShipmentSlot(
          this.client(),
          tenantId,
          operation,
          head.saleId,
          key,
          requestHash,
        );
        if (typeof token !== 'string') return token;
        // Throws to roll the slot back: another key's request is in flight.
        if (busy && (await busy(locked, tenantId, head.saleId, token))) {
          throw new CancelInProgressSignal();
        }
        // Throws on a broken precondition: the whole transaction (slot
        // included) rolls back and nothing is stored.
        check(locked);
        await apply(locked, tenantId);
        await this.client().saleIdempotency.updateMany({
          where: { id: token, tenantId },
          data: { responseJson: json({ shipmentId }) },
        });
        const shipment = await this.findShipment(shipmentId);
        return { kind: 'started' as const, shipment: shipment!, token };
      })
      .catch((error: unknown) => {
        if (error instanceof CancelInProgressSignal) {
          return { kind: 'cancel_in_progress' as const, shipmentId };
        }
        throw error;
      });
  }

  /** Lock order: sale, then shipment (purchase / tracking use the same). */
  private async lockSaleThenShipment(
    tenantId: string,
    shipmentId: string,
  ): Promise<{ saleId: string } | null> {
    const prisma = this.client();
    const head = await prisma.shipment.findFirst({
      where: { id: shipmentId, tenantId },
      select: { saleId: true },
    });
    if (!head) return null;
    await prisma.$queryRaw`
      SELECT "id" FROM "sales"
      WHERE "id" = ${head.saleId} AND "tenantId" = ${tenantId}
      FOR UPDATE`;
    await prisma.$queryRaw`
      SELECT "id" FROM "shipments"
      WHERE "id" = ${shipmentId} AND "tenantId" = ${tenantId}
      FOR UPDATE`;
    return head;
  }

  private async settle(
    tenantId: string,
    token: string,
    shipmentId: string,
    status: 'SUCCEEDED' | 'FAILED',
  ): Promise<void> {
    await this.client().saleIdempotency.updateMany({
      where: { id: token, tenantId },
      data: {
        status,
        responseJson:
          status === 'SUCCEEDED' ? json({ shipmentId }) : Prisma.DbNull,
      },
    });
  }

  private async insertEvent(
    tenantId: string,
    shipmentId: string,
    event: NewShipmentEvent,
  ): Promise<void> {
    await this.client().shipmentTrackingEvent.createMany({
      data: [
        {
          tenantId,
          shipmentId,
          occurredAt: event.occurredAt,
          status: event.status,
          description: event.description,
          source: event.source,
          dedupeHash: eventDedupeHash(event),
        },
      ],
      skipDuplicates: true,
    });
  }
}
