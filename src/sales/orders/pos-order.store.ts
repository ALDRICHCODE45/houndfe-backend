/**
 * pos-orders-shipping / T2 — persistence of POS order fulfillment, POS
 * quotes and shipping charge adjustments (contract §1, §2.3–§2.5).
 *
 * Every write runs inside `withLockedDraft`: one transaction that locks the
 * sale row (`FOR UPDATE`, tenant-qualified) and re-reads it, so a concurrent
 * charge or edit cannot interleave with a selection / adjustment. Every
 * query repeats the tenant id (the adjustments table is not in the CLS
 * tenant allowlist).
 *
 * Only the columns this feature owns are written; `PrismaSaleRepository.save`
 * never touches them (nor `shippingChargeCents` / `shippingQuoteRecordId` /
 * `fulfillmentMode`), so draft edits keep the order fields.
 */
import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  hydrateShippingAddress,
  shippingAddressColumns,
  shippingAddressSnapshotSelect,
} from '../infrastructure/shipping-address-snapshot.mapper';
import type { ShippingAddressSnapshot } from '../domain/shipping-address-snapshot';
import {
  loadOrderDetailFacts,
  tenantUserNames,
  type OrderDetailFacts,
} from './pos-order-read';

export type OrderDeliveryMethod = 'CARRIER' | 'OWN_ROUTE' | 'STORE_PICKUP';

export interface OrderRow {
  id: string;
  status: string;
  /** Draft owner (the `/sales/drafts/*` owner rule). */
  userId: string;
  customerId: string | null;
  shippingAddressId: string | null;
  deliveryMethod: OrderDeliveryMethod | null;
  fulfillmentMode: 'DELIVERY' | 'PICKUP' | null;
  pickupBy: Date | null;
  shippingQuoteRecordId: string | null;
  selectedShippingOptionId: string | null;
  shippingChargeCents: number;
  shippingChargeComputedCents: number | null;
  shippingInsuranceChargedToCustomer: boolean | null;
  destination: {
    zipCode: string | null;
    state: string | null;
    municipality: string | null;
    neighborhood: string | null;
  };
  /**
   * The draft's full address copy (null when none). T3 D1: compared with the
   * live CustomerAddress so a corrected address refreshes the copy.
   */
  addressSnapshot: ShippingAddressSnapshot | null;
}

export interface AddressRow extends ShippingAddressSnapshot {
  id: string;
}

export interface OriginRow {
  postalCode: string;
  state: string;
  municipality: string;
  neighborhood: string;
  addressLine1: string;
  addressLine2: string | null;
  contactPhone: string;
}

/** Columns this feature writes on `sales`. */
export interface OrderUpdate {
  deliveryMethod?: OrderDeliveryMethod | null;
  fulfillmentMode?: 'DELIVERY' | 'PICKUP' | null;
  pickupBy?: Date | null;
  shippingAddress?: { id: string; snapshot: ShippingAddressSnapshot };
  shippingQuoteRecordId?: string | null;
  selectedShippingOptionId?: string | null;
  shippingChargeCents?: number;
  shippingChargeComputedCents?: number | null;
  shippingInsuranceChargedToCustomer?: boolean | null;
}

export interface NewAdjustment {
  kind: 'CHARGE' | 'PACKAGE_OVERRIDE' | 'OPTION_CHANGE';
  previousCents: number | null;
  newCents: number | null;
  computedCents: number | null;
  reason: string;
  userId: string;
  /**
   * PACKAGE_OVERRIDE: the override and the quote row it priced.
   * OPTION_CHANGE (L18): `{ previous, new }` option snapshots (quote id,
   * option id, provider, carrier, service, costs, insured, quotedCostCents).
   * CHARGE (pos-manager-approval S7 / L13): `{ system: true }` on a system
   * reset row; a manager row carries `{ preset, value }` or
   * `{ system: false }`.
   */
  details?: Record<string, unknown> | null;
}

export interface NewPosQuote {
  tokenHash: string;
  customerId: string | null;
  lines: unknown;
  destination: Record<string, unknown> & { shippingAddressId: string | null };
  zoneType: 'FREE' | 'SURCHARGE' | 'CARRIER_ONLY' | 'DENIED' | null;
  zone: unknown;
  options: unknown;
  ownRoute: unknown;
  declaredValueCents: number | null;
  package: unknown;
  box: unknown;
  carrier: string | null;
  service: string | null;
  carrierRateId: string | null;
  etaDays: number | null;
  costCents: number;
  creditCents: number;
  customerChargeCents: number;
  /** shipping-support-policy / T1 (§4.1) — the headline's policy snapshot. */
  supportPolicyId: string;
  supportPolicyVersion: number;
  supportBreakdown: unknown;
  expiresAt: Date;
  createdAt: Date;
}

export interface StoredPosQuote {
  id: string;
  lines: unknown;
  destination: unknown;
  zone: unknown;
  options: unknown;
  ownRoute: unknown;
  declaredValueCents: number | null;
  package: unknown;
  expiresAt: Date;
}

export interface PosOrderStore {
  /** Tenant of the request (CLS). */
  tenantId(): string;
  findSale(saleId: string): Promise<OrderRow | null>;
  /** `addressId` null → the customer's default (oldest) address. */
  findCustomerAddress(
    customerId: string,
    addressId: string | null,
  ): Promise<AddressRow | null>;
  findOrigin(): Promise<OriginRow | null>;
  /**
   * L18 — the sale's active shipment (anything but CANCELLED / FAILED:
   * PURCHASING and PURCHASE_UNKNOWN count); null when none. Inside
   * `withLockedDraft` it reads in the same transaction.
   */
  findActiveShipment(
    saleId: string,
  ): Promise<{ id: string; status: string } | null>;
  findQuote(saleId: string, tokenHash: string): Promise<StoredPosQuote | null>;
  /** The POS quote of this sale by row id (the current selection). */
  findQuoteById(saleId: string, id: string): Promise<StoredPosQuote | null>;
  /** T3 — selection / adjustments / contact of an order row (reads). */
  findOrderFacts(row: OrderRow): Promise<OrderDetailFacts>;
  /**
   * Runs `work` in one transaction with the sale row locked and re-read;
   * `row` is null when the sale is gone.
   */
  withLockedDraft<T>(
    saleId: string,
    work: (row: OrderRow | null, tx: PosOrderWriter) => Promise<T>,
  ): Promise<T>;
}

/** The persisted facts of a just-written adjustment row. */
export interface RecordedAdjustment {
  createdAt: Date;
  userName: string | null;
}

/** pos-manager-approval / T5 (S7) — the newest CHARGE audit row of a sale. */
export interface LatestChargeAdjustment {
  newCents: number | null;
  computedCents: number | null;
  reason: string;
  details: unknown;
}

export interface PosOrderWriter {
  updateSale(saleId: string, data: OrderUpdate): Promise<void>;
  insertQuote(saleId: string, quote: NewPosQuote): Promise<string>;
  /**
   * Inserts the audit row; resolves its persisted `createdAt` and the
   * actor's `userName` (same tenant-scoped resolution as the draft
   * `order.shipping.adjustments[]`, null outside the tenant).
   */
  addAdjustment(
    saleId: string,
    adjustment: NewAdjustment,
  ): Promise<RecordedAdjustment>;
  /**
   * pos-manager-approval / T5 (S7) — the sale's newest `CHARGE` row
   * (`createdAt`, then `id`, descending), read in the locked transaction;
   * null when none. L13 — a `createdAt` tie falls back to the (random
   * uuid) id, so the pick between two same-millisecond rows is arbitrary;
   * accepted as is (one CHARGE row per locked request).
   */
  findLatestChargeAdjustment(
    saleId: string,
  ): Promise<LatestChargeAdjustment | null>;
}

export const POS_ORDER_STORE = Symbol('POS_ORDER_STORE');

const ORDER_SELECT = {
  id: true,
  status: true,
  userId: true,
  customerId: true,
  shippingAddressId: true,
  deliveryMethod: true,
  fulfillmentMode: true,
  pickupBy: true,
  shippingQuoteRecordId: true,
  selectedShippingOptionId: true,
  shippingChargeCents: true,
  shippingChargeComputedCents: true,
  shippingInsuranceChargedToCustomer: true,
  // Every copied address column (zip/state/municipality/neighborhood too).
  ...shippingAddressSnapshotSelect,
} as const satisfies Prisma.SaleSelect;

type SelectedOrder = Prisma.SaleGetPayload<{ select: typeof ORDER_SELECT }>;

function toOrderRow(row: SelectedOrder): OrderRow {
  return {
    id: row.id,
    status: row.status,
    userId: row.userId,
    customerId: row.customerId,
    shippingAddressId: row.shippingAddressId,
    deliveryMethod: row.deliveryMethod,
    fulfillmentMode: row.fulfillmentMode,
    pickupBy: row.pickupBy,
    shippingQuoteRecordId: row.shippingQuoteRecordId,
    selectedShippingOptionId: row.selectedShippingOptionId,
    shippingChargeCents: row.shippingChargeCents,
    shippingChargeComputedCents: row.shippingChargeComputedCents,
    shippingInsuranceChargedToCustomer: row.shippingInsuranceChargedToCustomer,
    destination: {
      zipCode: row.shippingZipCode,
      state: row.shippingState,
      municipality: row.shippingMunicipality,
      neighborhood: row.shippingNeighborhood,
    },
    addressSnapshot: hydrateShippingAddress(row),
  };
}

const json = (value: unknown): Prisma.InputJsonValue =>
  // SAFETY: a JSON round trip of a plain object yields a JSON value (Dates
  // become ISO strings, read back by the service).
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

@Injectable()
export class PrismaPosOrderStore implements PosOrderStore {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  tenantId(): string {
    return this.tenantPrisma.getTenantId();
  }

  async findSale(saleId: string): Promise<OrderRow | null> {
    const row = await this.tenantPrisma.getClient().sale.findFirst({
      where: { id: saleId, tenantId: this.tenantId() },
      select: ORDER_SELECT,
    });
    return row ? toOrderRow(row) : null;
  }

  async findCustomerAddress(
    customerId: string,
    addressId: string | null,
  ): Promise<AddressRow | null> {
    const row = await this.tenantPrisma.getClient().customerAddress.findFirst({
      where: {
        tenantId: this.tenantId(),
        customerId,
        ...(addressId ? { id: addressId } : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return row;
  }

  findOrigin(): Promise<OriginRow | null> {
    return this.tenantPrisma.getClient().shippingOrigin.findFirst({
      where: { tenantId: this.tenantId() },
      select: {
        postalCode: true,
        state: true,
        municipality: true,
        neighborhood: true,
        addressLine1: true,
        addressLine2: true,
        contactPhone: true,
      },
    });
  }

  findActiveShipment(
    saleId: string,
  ): Promise<{ id: string; status: string } | null> {
    return this.tenantPrisma.getClient().shipment.findFirst({
      where: {
        tenantId: this.tenantId(),
        saleId,
        status: { notIn: ['CANCELLED', 'FAILED'] },
      },
      select: { id: true, status: true },
    });
  }

  findQuote(saleId: string, tokenHash: string): Promise<StoredPosQuote | null> {
    return this.quoteWhere({ tokenHash, saleId });
  }

  findQuoteById(saleId: string, id: string): Promise<StoredPosQuote | null> {
    return this.quoteWhere({ id, saleId });
  }

  findOrderFacts(row: OrderRow): Promise<OrderDetailFacts> {
    if (row.deliveryMethod === null) {
      throw new Error('findOrderFacts() is only for order rows');
    }
    return loadOrderDetailFacts(this.tenantPrisma, this.tenantId(), {
      ...row,
      deliveryMethod: row.deliveryMethod,
    });
  }

  private quoteWhere(
    where: { saleId: string } & ({ tokenHash: string } | { id: string }),
  ): Promise<StoredPosQuote | null> {
    return this.tenantPrisma.getClient().shippingQuote.findFirst({
      where: { tenantId: this.tenantId(), source: 'POS', ...where },
      select: {
        id: true,
        lines: true,
        destination: true,
        zone: true,
        options: true,
        ownRoute: true,
        declaredValueCents: true,
        package: true,
        expiresAt: true,
      },
    });
  }

  withLockedDraft<T>(
    saleId: string,
    work: (row: OrderRow | null, tx: PosOrderWriter) => Promise<T>,
  ): Promise<T> {
    return this.tenantPrisma.runInTransaction(async () => {
      const prisma = this.tenantPrisma.getClient();
      const tenantId = this.tenantId();
      await prisma.$queryRaw`
        SELECT id FROM sales
        WHERE id = ${saleId} AND "tenantId" = ${tenantId}
        FOR UPDATE
      `;
      const row = await this.findSale(saleId);
      return work(row, this.writer(tenantId));
    });
  }

  private writer(tenantId: string): PosOrderWriter {
    const client = () => this.tenantPrisma.getClient();
    return {
      updateSale: async (saleId, data) => {
        const { shippingAddress, ...columns } = data;
        await client().sale.update({
          where: { id: saleId, tenantId },
          data: {
            ...columns,
            ...(shippingAddress
              ? {
                  shippingAddressId: shippingAddress.id,
                  ...shippingAddressColumns(shippingAddress.snapshot),
                }
              : {}),
          },
        });
      },
      insertQuote: async (saleId, quote) => {
        const row = await client().shippingQuote.create({
          data: {
            tenantId,
            source: 'POS',
            saleId,
            tokenHash: quote.tokenHash,
            customerId: quote.customerId,
            lines: json(quote.lines),
            destination: json(quote.destination),
            shippingAddressId: quote.destination.shippingAddressId,
            zoneType: quote.zoneType,
            zone: json(quote.zone),
            options: json(quote.options),
            ownRoute:
              quote.ownRoute === null ? undefined : json(quote.ownRoute),
            declaredValueCents: quote.declaredValueCents,
            package: json(quote.package),
            box: quote.box === null ? undefined : json(quote.box),
            carrier: quote.carrier,
            service: quote.service,
            carrierRateId: quote.carrierRateId,
            etaDays: quote.etaDays,
            costCents: quote.costCents,
            creditCents: quote.creditCents,
            customerChargeCents: quote.customerChargeCents,
            supportPolicyId: quote.supportPolicyId,
            supportPolicyVersion: quote.supportPolicyVersion,
            supportBreakdown: json(quote.supportBreakdown),
            currency: 'MXN',
            expiresAt: quote.expiresAt,
            createdAt: quote.createdAt,
          },
          select: { id: true },
        });
        return row.id;
      },
      addAdjustment: async (saleId, adjustment) => {
        const { details, ...columns } = adjustment;
        const created = await client().saleShippingChargeAdjustment.create({
          data: {
            tenantId,
            saleId,
            ...columns,
            ...(details ? { details: json(details) } : {}),
          },
          select: { createdAt: true },
        });
        const names = await tenantUserNames(client(), tenantId, [
          adjustment.userId,
        ]);
        return {
          createdAt: created.createdAt,
          userName: names.get(adjustment.userId) ?? null,
        };
      },
      findLatestChargeAdjustment: (saleId) =>
        client().saleShippingChargeAdjustment.findFirst({
          where: { tenantId, saleId, kind: 'CHARGE' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
            newCents: true,
            computedCents: true,
            reason: true,
            details: true,
          },
        }),
    };
  }
}
