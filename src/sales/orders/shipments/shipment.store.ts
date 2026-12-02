/**
 * pos-orders-shipping / T4 (S5; contract §4.3, §4.4) — persistence of POS
 * order shipments: the purchase facts of a sale, the never-buy-twice
 * transaction (sale row lock + `shipment_purchase` idempotency slot +
 * PURCHASING row, committed BEFORE the provider call), the outcome write,
 * reconcile compare-and-set and the reads.
 *
 * Every query repeats the tenant id (raw SQL included); `Shipment` and
 * `ShipmentTrackingEvent` are also in the CLS tenant allowlist.
 */
import { Injectable } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { ShipmentEventSource, ShippingProviderCode } from '@prisma/client';
import { TenantPrismaService } from '../../../shared/prisma/tenant-prisma.service';
import {
  hydrateShippingAddress,
  shippingAddressSnapshotSelect,
} from '../../infrastructure/shipping-address-snapshot.mapper';
import type { ShippingAddressSnapshot } from '../../domain/shipping-address-snapshot';
import { loadSalePickupOptions } from './shipment-pickup-option';
import type { PickupOption } from './shipment-pickup-rules';
import {
  SHIPMENT_EVENT_SELECT,
  SHIPMENT_RECORD_SELECT,
} from './shipment-select';
import type {
  ShipmentEventRecord,
  ShipmentRecord,
  ShipmentStatus,
} from './shipment-view';

export const SHIPMENT_PURCHASE_OPERATION = 'shipment_purchase';

export interface PurchaseSaleRow {
  id: string;
  status: string;
  deliveryMethod: 'CARRIER' | 'OWN_ROUTE' | 'STORE_PICKUP' | null;
  openDebtCents: number;
  customerId: string | null;
  shippingQuoteRecordId: string | null;
  selectedShippingOptionId: string | null;
  shippingInsuranceChargedToCustomer: boolean | null;
  address: ShippingAddressSnapshot | null;
}

export interface PurchaseFacts {
  sale: PurchaseSaleRow;
  quote: {
    id: string;
    options: unknown;
    declaredValueCents: number | null;
    package: unknown;
  } | null;
  customer: {
    firstName: string;
    lastName: string | null;
    email: string | null;
    phone: string | null;
    rfc: string | null;
  } | null;
  origin: {
    addressLine1: string;
    addressLine2: string | null;
    neighborhood: string;
    municipality: string;
    state: string;
    postalCode: string;
    contactPhone: string;
    contactName: string | null;
    contactEmail: string | null;
    rfc: string | null;
    defaultSatProductCode: string | null;
    defaultSatUnitCode: string | null;
    defaultSkydropxPackageType: string | null;
  } | null;
  tenantName: string;
  /** Product names of the lines (label content description). */
  itemNames: string[];
  /**
   * L18 — the quoted cost of the selection that existed at charge time
   * (`details.previous.quotedCostCents` of the FIRST OPTION_CHANGE row);
   * null when the option never changed (the current selection is it).
   */
  originalQuotedCostCents: number | null;
  /**
   * T6 (L19-1) — the same original selection split in parts, so the
   * purchase compares shipping with shipping and insurance with insurance
   * (dropping store-paid insurance cannot hide a shipping increase). Null /
   * absent when the option never changed.
   */
  originalSelection?: OriginalSelection | null;
}

export interface OriginalSelection {
  costCents: number | null;
  insuranceCostCents: number | null;
  insured: boolean;
}

export interface NewShipment {
  provider: ShippingProviderCode;
  carrier: string;
  service: string;
  quotedCostCents: number;
  declaredValueCents: number | null;
  labelFormat: string;
  cartaPorte: unknown;
  package: unknown;
  insurance: unknown;
  providerRef: unknown;
  createdByUserId: string;
}

export interface ShipmentUpdate {
  status?: ShipmentStatus;
  providerShipmentId?: string | null;
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  costCents?: number | null;
  insuranceCostCents?: number | null;
  policyNumber?: string | null;
  labelStorageKey?: string | null;
  policyStorageKey?: string | null;
  failureCode?: string | null;
  failureMessage?: string | null;
  purchasedAt?: Date | null;
  reconcileResolution?: string | null;
  reconcileReason?: string | null;
  reconciledByUserId?: string | null;
  reconciledAt?: Date | null;
  /**
   * The whole provider reference JSON (rate ref + markers such as S5
   * `labelPending` / `providerWorkflowStatus`); callers merge, never drop.
   */
  providerRef?: Prisma.InputJsonValue;
}

export interface NewShipmentEvent {
  status: string;
  description: string | null;
  occurredAt: Date;
  source: ShipmentEventSource;
}

export type IdempotencyLookup =
  | { kind: 'none' }
  | { kind: 'replay'; shipmentId: string }
  | { kind: 'conflict' }
  | { kind: 'in_flight' };

export type BeginPurchaseOutcome =
  | { kind: 'started'; shipment: ShipmentRecord; token: string }
  | Exclude<IdempotencyLookup, { kind: 'none' }>;

export interface LockedPurchaseState {
  sale: PurchaseSaleRow | null;
  active: ShipmentRecord | null;
}

export interface ShipmentWithEvents {
  record: ShipmentRecord;
  events: ShipmentEventRecord[];
  /**
   * T6 (§10.6) — the order's selected option when it is the bought service
   * (the view's `pickup.rules` input); optional so fakes stay valid.
   */
  pickupOption?: PickupOption | null;
}

export interface ShipmentStore {
  tenantId(): string;
  loadPurchaseFacts(saleId: string): Promise<PurchaseFacts | null>;
  findActiveShipment(saleId: string): Promise<ShipmentRecord | null>;
  saleExists(saleId: string): Promise<boolean>;
  lookupIdempotency(
    key: string,
    requestHash: string,
  ): Promise<IdempotencyLookup>;
  /**
   * One transaction: lock the sale row (tenant-qualified FOR UPDATE),
   * acquire the idempotency slot, re-run `check` on the locked state (it
   * throws to abort; the slot rolls back with it) and insert the PURCHASING
   * row. Committed before the provider is called.
   */
  beginPurchase(
    saleId: string,
    key: string,
    requestHash: string,
    check: (state: LockedPurchaseState) => void,
    shipment: NewShipment,
  ): Promise<BeginPurchaseOutcome>;
  /**
   * Records the provider outcome and settles the idempotency slot —
   * compare-and-set on `PURCHASING` (T4 verify D2): null (nothing written,
   * slot untouched) when the shipment moved meanwhile (reconciled).
   */
  finishPurchase(
    shipmentId: string,
    token: string,
    update: ShipmentUpdate,
    event: NewShipmentEvent | null,
    idempotency: 'SUCCEEDED' | 'FAILED',
  ): Promise<ShipmentRecord | null>;
  /** Adds one event when the shipment exists (false otherwise). */
  addEvent(shipmentId: string, event: NewShipmentEvent): Promise<boolean>;
  findShipment(shipmentId: string): Promise<ShipmentRecord | null>;
  /** `eventsCap` null → every event. Newest first. */
  getShipment(
    shipmentId: string,
    eventsCap: number | null,
  ): Promise<ShipmentWithEvents | null>;
  listShipments(
    saleId: string,
    eventsCap: number,
  ): Promise<ShipmentWithEvents[]>;
  updateShipment(shipmentId: string, update: ShipmentUpdate): Promise<void>;
  /**
   * Compare-and-set on the status; null when it moved meanwhile. Also
   * settles the shipment's idempotency slot left IN_FLIGHT (a request that
   * died mid-purchase): PURCHASED → SUCCEEDED (replays the shipment),
   * FAILED → FAILED (the key may buy again), so the key is never stuck.
   * T6 (L19-2): FAILED also settles the SUCCEEDED slot of a
   * PURCHASE_UNKNOWN, so the same key may buy again.
   */
  resolveShipment(
    shipmentId: string,
    expected: ShipmentStatus,
    update: ShipmentUpdate,
    event: NewShipmentEvent | null,
  ): Promise<ShipmentRecord | null>;
}

export const SHIPMENT_STORE = Symbol('SHIPMENT_STORE');

const SALE_SELECT = {
  id: true,
  status: true,
  deliveryMethod: true,
  openDebtCents: true,
  customerId: true,
  shippingQuoteRecordId: true,
  selectedShippingOptionId: true,
  shippingInsuranceChargedToCustomer: true,
  ...shippingAddressSnapshotSelect,
} as const satisfies Prisma.SaleSelect;

type SelectedSale = Prisma.SaleGetPayload<{ select: typeof SALE_SELECT }>;

function toSaleRow(row: SelectedSale): PurchaseSaleRow {
  return {
    id: row.id,
    status: row.status,
    deliveryMethod: row.deliveryMethod,
    openDebtCents: row.openDebtCents,
    customerId: row.customerId,
    shippingQuoteRecordId: row.shippingQuoteRecordId,
    selectedShippingOptionId: row.selectedShippingOptionId,
    shippingInsuranceChargedToCustomer: row.shippingInsuranceChargedToCustomer,
    address: hydrateShippingAddress(row),
  };
}

const json = (value: unknown): Prisma.InputJsonValue =>
  // SAFETY: a JSON round trip of a plain object yields a JSON value.
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

const INACTIVE: ShipmentStatus[] = ['CANCELLED', 'FAILED'];

/** Stable per-shipment event key (`@@unique([shipmentId, dedupeHash])`). */
export function eventDedupeHash(event: NewShipmentEvent): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        event.status,
        event.description,
        event.occurredAt.toISOString(),
        event.source,
      ]),
    )
    .digest('hex');
}

/**
 * SUCCEEDED → replay; IN_FLIGHT → in flight; FAILED → null (a definite
 * rejection did nothing: the same key may try again). Shared by every
 * shipment operation (purchase, T6 cancel / pickup).
 */
export function slotOutcome(
  existing: {
    requestHash: string;
    status: string;
    responseJson: Prisma.JsonValue;
  } | null,
  requestHash: string,
): Exclude<IdempotencyLookup, { kind: 'none' }> | null {
  if (!existing) return null;
  if (existing.requestHash !== requestHash) return { kind: 'conflict' };
  if (existing.status === 'SUCCEEDED') {
    const payload = existing.responseJson as { shipmentId?: unknown } | null;
    return typeof payload?.shipmentId === 'string'
      ? { kind: 'replay', shipmentId: payload.shipmentId }
      : { kind: 'in_flight' };
  }
  if (existing.status === 'FAILED') return null;
  return { kind: 'in_flight' };
}

type SlotClient = ReturnType<TenantPrismaService['getClient']>;

/** Read-only lookup of one shipment operation slot. */
export async function lookupShipmentSlot(
  prisma: SlotClient,
  tenantId: string,
  operation: string,
  key: string,
  requestHash: string,
): Promise<IdempotencyLookup> {
  const existing = await prisma.saleIdempotency.findUnique({
    where: { tenantId_operation_key: { tenantId, operation, key } },
  });
  return slotOutcome(existing, requestHash) ?? { kind: 'none' };
}

/**
 * Conflict-safe acquire inside the ambient transaction (the protocol of
 * the sale charge / quotation conversion): `INSERT … ON CONFLICT DO
 * NOTHING`, then one resolve read. A FAILED slot of the same request is
 * re-armed (compare-and-set) so a definite rejection can be retried.
 * Returns the slot id (token) or the prior outcome.
 */
export async function acquireShipmentSlot(
  prisma: SlotClient,
  tenantId: string,
  operation: string,
  saleId: string,
  key: string,
  requestHash: string,
): Promise<string | Exclude<IdempotencyLookup, { kind: 'none' }>> {
  const token = randomUUID();
  const inserted = await prisma.saleIdempotency.createMany({
    data: [
      {
        id: token,
        tenantId,
        operation,
        key,
        requestHash,
        status: 'IN_FLIGHT',
        saleId,
      },
    ],
    skipDuplicates: true,
  });
  if (inserted.count === 1) return token;
  const existing = await prisma.saleIdempotency.findUnique({
    where: { tenantId_operation_key: { tenantId, operation, key } },
  });
  const outcome = slotOutcome(existing, requestHash);
  if (outcome) return outcome;
  if (!existing) return { kind: 'in_flight' };
  const rearmed = await prisma.saleIdempotency.updateMany({
    where: { id: existing.id, tenantId, status: 'FAILED' },
    data: { status: 'IN_FLIGHT', responseJson: Prisma.DbNull },
  });
  return rearmed.count === 1 ? existing.id : { kind: 'in_flight' };
}

@Injectable()
export class PrismaShipmentStore implements ShipmentStore {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  tenantId(): string {
    return this.tenantPrisma.getTenantId();
  }

  private client() {
    return this.tenantPrisma.getClient();
  }

  async loadPurchaseFacts(saleId: string): Promise<PurchaseFacts | null> {
    const tenantId = this.tenantId();
    const prisma = this.client();
    const sale = await prisma.sale.findFirst({
      where: { id: saleId, tenantId },
      select: {
        ...SALE_SELECT,
        items: { select: { productName: true }, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!sale) return null;
    const [quote, customer, origin, tenant, firstChange] = await Promise.all([
      sale.shippingQuoteRecordId
        ? prisma.shippingQuote.findFirst({
            where: {
              id: sale.shippingQuoteRecordId,
              tenantId,
              source: 'POS',
              saleId,
            },
            select: {
              id: true,
              options: true,
              declaredValueCents: true,
              package: true,
            },
          })
        : Promise.resolve(null),
      sale.customerId
        ? prisma.customer.findFirst({
            where: { id: sale.customerId, tenantId },
            select: {
              firstName: true,
              lastName: true,
              email: true,
              phone: true,
              rfc: true,
            },
          })
        : Promise.resolve(null),
      prisma.shippingOrigin.findFirst({
        where: { tenantId },
        select: {
          addressLine1: true,
          addressLine2: true,
          neighborhood: true,
          municipality: true,
          state: true,
          postalCode: true,
          contactPhone: true,
          contactName: true,
          contactEmail: true,
          rfc: true,
          defaultSatProductCode: true,
          defaultSatUnitCode: true,
          defaultSkydropxPackageType: true,
        },
      }),
      prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { name: true },
      }),
      prisma.saleShippingChargeAdjustment.findFirst({
        where: { tenantId, saleId, kind: 'OPTION_CHANGE' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { details: true },
      }),
    ]);
    const { items, ...saleRow } = sale;
    // SAFETY: OPTION_CHANGE details are written only by
    // `PosOrderShippingService.reselectConfirmed` as `{ previous, new }`.
    const previous = (
      firstChange?.details as {
        previous?: {
          quotedCostCents?: unknown;
          costCents?: unknown;
          insuranceCostCents?: unknown;
          insured?: unknown;
        } | null;
      } | null
    )?.previous;
    const original = previous?.quotedCostCents;
    const safeInt = (value: unknown): number | null =>
      typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
    return {
      sale: toSaleRow(saleRow),
      quote,
      customer,
      origin,
      tenantName: tenant?.name ?? '',
      itemNames: items.map((item) => item.productName),
      originalQuotedCostCents:
        typeof original === 'number' && Number.isSafeInteger(original)
          ? original
          : null,
      originalSelection: previous
        ? {
            costCents: safeInt(previous.costCents),
            insuranceCostCents: safeInt(previous.insuranceCostCents),
            insured: previous.insured === true,
          }
        : null,
    };
  }

  findActiveShipment(saleId: string): Promise<ShipmentRecord | null> {
    return this.client().shipment.findFirst({
      where: {
        tenantId: this.tenantId(),
        saleId,
        status: { notIn: INACTIVE },
      },
      select: SHIPMENT_RECORD_SELECT,
    });
  }

  async saleExists(saleId: string): Promise<boolean> {
    const row = await this.client().sale.findFirst({
      where: { id: saleId, tenantId: this.tenantId() },
      select: { id: true },
    });
    return row !== null;
  }

  lookupIdempotency(
    key: string,
    requestHash: string,
  ): Promise<IdempotencyLookup> {
    return lookupShipmentSlot(
      this.client(),
      this.tenantId(),
      SHIPMENT_PURCHASE_OPERATION,
      key,
      requestHash,
    );
  }

  beginPurchase(
    saleId: string,
    key: string,
    requestHash: string,
    check: (state: LockedPurchaseState) => void,
    shipment: NewShipment,
  ): Promise<BeginPurchaseOutcome> {
    return this.tenantPrisma.runInTransaction(async () => {
      const prisma = this.client();
      const tenantId = this.tenantId();
      // Serializes every purchase of this sale (different keys too).
      await prisma.$queryRaw`
        SELECT id FROM sales
        WHERE id = ${saleId} AND "tenantId" = ${tenantId}
        FOR UPDATE
      `;
      const token = await this.acquireSlot(tenantId, saleId, key, requestHash);
      if (typeof token !== 'string') return token;
      const saleRow = await prisma.sale.findFirst({
        where: { id: saleId, tenantId },
        select: SALE_SELECT,
      });
      const active = await this.findActiveShipment(saleId);
      // Throws on a broken precondition: the whole transaction (slot
      // included) rolls back and nothing is stored.
      check({ sale: saleRow ? toSaleRow(saleRow) : null, active });
      const created = await prisma.shipment.create({
        data: {
          tenantId,
          saleId,
          status: 'PURCHASING',
          provider: shipment.provider,
          carrier: shipment.carrier,
          service: shipment.service,
          quotedCostCents: shipment.quotedCostCents,
          declaredValueCents: shipment.declaredValueCents,
          labelFormat: shipment.labelFormat,
          cartaPorte: json(shipment.cartaPorte),
          package: json(shipment.package),
          insurance:
            shipment.insurance === null
              ? Prisma.DbNull
              : json(shipment.insurance),
          providerRef: json(shipment.providerRef),
          createdByUserId: shipment.createdByUserId,
        },
        select: SHIPMENT_RECORD_SELECT,
      });
      // T4 verify D2 — the slot names its shipment, so reconcile can settle
      // it when this request dies mid-purchase.
      await prisma.saleIdempotency.updateMany({
        where: { id: token, tenantId },
        data: { responseJson: json({ shipmentId: created.id }) },
      });
      return { kind: 'started' as const, shipment: created, token };
    });
  }

  private acquireSlot(
    tenantId: string,
    saleId: string,
    key: string,
    requestHash: string,
  ): Promise<string | Exclude<IdempotencyLookup, { kind: 'none' }>> {
    return acquireShipmentSlot(
      this.client(),
      tenantId,
      SHIPMENT_PURCHASE_OPERATION,
      saleId,
      key,
      requestHash,
    );
  }

  finishPurchase(
    shipmentId: string,
    token: string,
    update: ShipmentUpdate,
    event: NewShipmentEvent | null,
    idempotency: 'SUCCEEDED' | 'FAILED',
  ): Promise<ShipmentRecord | null> {
    return this.tenantPrisma.runInTransaction(async () => {
      const prisma = this.client();
      const tenantId = this.tenantId();
      const moved = await prisma.shipment.updateMany({
        where: { id: shipmentId, tenantId, status: 'PURCHASING' },
        data: update,
      });
      if (moved.count !== 1) return null;
      const record = await this.findShipment(shipmentId);
      if (!record) return null;
      if (event) await this.insertEvent(tenantId, shipmentId, event);
      await prisma.saleIdempotency.updateMany({
        where: { id: token, tenantId },
        data: {
          status: idempotency,
          responseJson:
            idempotency === 'SUCCEEDED' ? json({ shipmentId }) : Prisma.DbNull,
        },
      });
      return record;
    });
  }

  async addEvent(
    shipmentId: string,
    event: NewShipmentEvent,
  ): Promise<boolean> {
    const tenantId = this.tenantId();
    const exists = await this.client().shipment.findFirst({
      where: { id: shipmentId, tenantId },
      select: { id: true },
    });
    if (!exists) return false;
    await this.insertEvent(tenantId, shipmentId, event);
    return true;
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
    const optionFor = await loadSalePickupOptions(
      this.client(),
      this.tenantId(),
      record.saleId,
    );
    return { record, events, pickupOption: optionFor(record) };
  }

  async listShipments(
    saleId: string,
    eventsCap: number,
  ): Promise<ShipmentWithEvents[]> {
    const rows = await this.client().shipment.findMany({
      where: { tenantId: this.tenantId(), saleId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        ...SHIPMENT_RECORD_SELECT,
        events: {
          orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
          take: eventsCap,
          select: SHIPMENT_EVENT_SELECT,
        },
      },
    });
    if (rows.length === 0) return [];
    const optionFor = await loadSalePickupOptions(
      this.client(),
      this.tenantId(),
      saleId,
    );
    return rows.map(({ events, ...record }) => ({
      record,
      events,
      pickupOption: optionFor(record),
    }));
  }

  async updateShipment(
    shipmentId: string,
    update: ShipmentUpdate,
  ): Promise<void> {
    await this.client().shipment.updateMany({
      where: { id: shipmentId, tenantId: this.tenantId() },
      data: update,
    });
  }

  resolveShipment(
    shipmentId: string,
    expected: ShipmentStatus,
    update: ShipmentUpdate,
    event: NewShipmentEvent | null,
  ): Promise<ShipmentRecord | null> {
    return this.tenantPrisma.runInTransaction(async () => {
      const tenantId = this.tenantId();
      const moved = await this.client().shipment.updateMany({
        where: { id: shipmentId, tenantId, status: expected },
        data: update,
      });
      if (moved.count !== 1) return null;
      if (event) await this.insertEvent(tenantId, shipmentId, event);
      const settled =
        update.status === 'PURCHASED'
          ? {
              status: 'SUCCEEDED' as const,
              responseJson: json({ shipmentId }),
            }
          : update.status === 'FAILED'
            ? { status: 'FAILED' as const }
            : null;
      if (settled) {
        await this.client().saleIdempotency.updateMany({
          where: {
            tenantId,
            operation: SHIPMENT_PURCHASE_OPERATION,
            // T6 (L19 follow-up 2) — a PURCHASE_UNKNOWN left its slot
            // SUCCEEDED (replays the uncertain shipment). Resolved as not
            // bought, that slot is settled FAILED too, so the same key may
            // buy again; a PURCHASED resolution keeps replaying it.
            status:
              update.status === 'FAILED'
                ? { in: ['IN_FLIGHT', 'SUCCEEDED'] }
                : 'IN_FLIGHT',
            responseJson: { path: ['shipmentId'], equals: shipmentId },
          },
          data: settled,
        });
      }
      return this.findShipment(shipmentId);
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
