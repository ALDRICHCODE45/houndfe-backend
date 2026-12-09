/**
 * pos-orders-shipping / T2 (S1, S3, S3b, S10) — «Pasar a pedido»: the
 * fulfillment of a POS draft, its shipping quote, the chosen option and the
 * audited charge adjustment (contract §1, §2, §10.5, §10.6, §10.8, §11.1,
 * §11.3).
 *
 * Rules the routes share:
 *   - Draft only (`409 SALE_NOT_DRAFT {status}`), tenant-scoped
 *     (`404 SALE_NOT_FOUND`).
 *   - Draft owner: fulfillment, quote and selection follow the
 *     `/sales/drafts/*` editors (`403 SALE_UPDATE_FORBIDDEN` for another
 *     user's draft) unless the caller holds `update:ShippingCharge` (the
 *     manager edits the cashier's draft). The charge adjustment is
 *     manager-only (route permission) and has no owner check.
 *   - Setting or changing the draft address emits
 *     `sale.shipping-address.set`, as `PUT /sales/drafts/:id/shipping-address`.
 *   - A POS quote is bound to the sale, the lines (product, variant,
 *     quantity, net price), the destination, the declared value and the
 *     package; selection and adjustment re-verify it (`409
 *     SHIPPING_QUOTE_STALE {changed}`, `409 SHIPPING_QUOTE_EXPIRED`).
 *   - A new quote or selection resets a manual adjustment and logs it.
 *   - The sale `totalCents` is NOT changed here; the order charge (T3,
 *     `PrismaOrderChargeGuard` + `SalesService.chargeDraft`) charges
 *     `merchandise + shipping`, the same total these responses and the draft
 *     reads show.
 *   - T3: re-sending the same fulfillment (same method, resolved address and
 *     pickupBy) is a no-op that keeps the selection, quote and adjustment.
 *     «Same address» means the same id AND the same copied fields: a
 *     corrected CustomerAddress is a real change (T3 verify D1).
 *   - T3 verify D1: a quote first refreshes the draft address copy from the
 *     live CustomerAddress (`shippingAddressId`), as the charge does, so the
 *     L13 colonia correction reaches the quote and the charge binding.
 *   - L18 (owner, 2026-12-02: «Re-cotizar y elegir otra tarifa sin cambiar
 *     el cobro»): quote and selection also work on a CONFIRMED CARRIER
 *     order with no active shipment (`409 SHIPMENT_ALREADY_ACTIVE`
 *     otherwise; CANCELLED / FAILED do not count) for a caller holding
 *     `create:Shipment` (403 otherwise; no draft-owner rule). The
 *     destination is the address copy saved at charge (never refreshed),
 *     the quote binds the confirmed lines, the charge and totals never
 *     change, own route cannot be chosen (`422 DELIVERY_METHOD_LOCKED`),
 *     insurance may change only if the customer charge would not (`422
 *     INSURANCE_CHARGE_LOCKED`), and every change is audited as
 *     `OPTION_CHANGE` with a reason (`details: { previous, new }`). The
 *     label purchase compares the price against the ORIGINAL quoted cost.
 */
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  DELIVERY_ZONE_REPOSITORY,
  type DeliveryZoneRecord,
  type IDeliveryZoneRepository,
} from '../../delivery-zones/domain/delivery-zone.repository';
import { ProductPackagingService } from '../../shipping/packaging/application/product-packaging.service';
import { ShippingSettingsService } from '../../shipping/packaging/application/shipping-settings.service';
import {
  buildOrderPackage,
  NoShippingBoxFitsError,
  PackagingDataMissingError,
  type PackageItem,
} from '../../shipping/packaging/domain/order-package';
import {
  QuoteAbortedError,
  quoteAllProviders,
} from '../../shipping/pos-quotes/application/quote-all-providers';
import {
  buildPosOptions,
  computeSelectionCharge,
  ownRouteCharge,
  resolveZoneMethods,
  type InsuranceSelection,
  type PickupInfo,
  type PosCreditLine,
  type PosDeliveryMethod,
  type PosQuoteOption,
  type PosQuotePackage,
  type PosSupportedCharge,
  type PosZone,
  type PosZoneStatus,
} from '../../shipping/pos-quotes/domain/pos-quote';
import {
  SHIPPING_LABEL_PROVIDERS,
  type ShippingLabelProvider,
  type UnavailableProvider,
} from '../../shipping/pos-quotes/domain/shipping-label-provider.port';
import {
  POS_QUOTE_OPTIONS,
  type PosQuoteOptions,
} from '../../shipping/pos-quotes/shipping-pos-quotes.module';
import {
  computeQuoteExpiry,
  generateQuoteToken,
  hashQuoteToken,
  type QuoteDestination,
} from '../../shipping/quotes/domain/shipping-quote-binding';
import type { ShippingCharge } from '../../shipping/quotes/domain/shipping-credit';
import { ShippingSupportPolicyService } from '../../shipping/support/application/shipping-support-policy.service';
import {
  SHIPPING_QUOTES_CONFIG,
  type ShippingQuotesConfig,
} from '../../shipping/quotes/shipping-quotes.config';
import { shippingHttpError } from '../../shipping/shipping-http-error';
import { InsufficientPermissionsError } from '../../shared/domain/domain-error';
import type { Sale } from '../domain/sale.entity';
import { SaleShippingAddressSetEvent } from '../domain/events/sale.events';
import {
  copyShippingAddress,
  type ShippingAddressSnapshot,
} from '../domain/shipping-address-snapshot';
import { compareShippingAddressSource } from '../domain/shipping-address-source-status';
import {
  SALE_REPOSITORY,
  type ISaleRepository,
} from '../domain/sale.repository';
import { orderShippingView, type OrderShippingView } from './pos-order-read';
import { posSupportView, type PosSupportView } from './pos-support-view';
import {
  assertQuoteFresh,
  assertQuoteNotExpired,
  orderCreditLines,
} from './pos-quote-freshness';
import {
  POS_ORDER_STORE,
  type AddressRow,
  type LatestChargeAdjustment,
  type OrderRow,
  type PosOrderStore,
  type PosOrderWriter,
  type StoredPosQuote,
} from './pos-order.store';

export const POS_ORDER_CLOCK = Symbol('POS_ORDER_CLOCK');

export const OWN_ROUTE_OPTION_ID = 'own_route';
const QUOTE_TOKEN = /^shq_[A-Za-z0-9_-]{43}$/;
const ZIP_CODE = /^\d{5}$/;
const REASON_MIN = 3;
const REASON_MAX = 200;

export interface SetFulfillmentInput {
  method: PosDeliveryMethod;
  shippingAddressId?: string | null;
  /** YYYY-MM-DD, STORE_PICKUP only (informative, owner Q2). */
  pickupBy?: string | null;
}

export interface QuoteInput {
  declaredValueCents?: number | null;
  packageOverride?: {
    lengthCm: number;
    widthCm: number;
    heightCm: number;
    weightGrams: number;
  } | null;
  packageOverrideReason?: unknown;
  /**
   * ENVIOS-18 — price ONLY the own route (FREE / SURCHARGE zone charge):
   * no packaging, no shipping origin, no provider call. 422
   * DELIVERY_METHOD_NOT_ALLOWED when the zone has no own route.
   */
  ownRouteOnly?: boolean;
}

/**
 * ENVIOS-02 — why the carriers could not be quoted while the own route still
 * was (missing packaging data / no box fits). Null when carriers were quoted
 * or deliberately skipped (`ownRouteOnly`).
 */
export interface CarrierBlocked {
  code: 'PACKAGING_DATA_MISSING' | 'NO_SHIPPING_BOX_FITS';
  details: Record<string, unknown>;
}

export interface SelectionInput {
  quoteId: string;
  optionId?: string | null;
  ownRoute?: boolean | null;
  insurance?: InsuranceSelection | null;
  /** L18 — required (3–200) to change the option of a confirmed order. */
  reason?: unknown;
}

/**
 * `PUT /sales/:id/shipping-charge` body: either `chargeCents` (unchanged) or,
 * shipping-support-policy / T2 (contract §5.2, Q6), a `preset` with its
 * `value` — exclusive.
 */
export interface ChargeInput {
  chargeCents?: unknown;
  reason: unknown;
  preset?: unknown;
  value?: unknown;
}

export type ChargePreset = 'FREE' | 'PERCENT' | 'AMOUNT' | 'DEFAULT';
const CHARGE_PRESETS: readonly ChargePreset[] = [
  'FREE',
  'PERCENT',
  'AMOUNT',
  'DEFAULT',
];
/** Same money ceiling as the support policy amounts ($1,000,000). */
const PRESET_AMOUNT_MAX = 100_000_000;

type ChargeRequest =
  | { kind: 'CENTS'; chargeCents: number }
  | { kind: 'PRESET'; preset: ChargePreset; value: number | null };

export interface OrderActor {
  userId: string;
  /**
   * The caller holds `update:ShippingCharge`: may override the package (Q8)
   * and edit another user's draft (bypasses the draft-owner rule).
   */
  canManageShippingCharge: boolean;
  /**
   * L18 — the caller holds `create:Shipment`: may re-quote / re-select a
   * CONFIRMED carrier order without an active shipment.
   */
  canCreateShipment?: boolean;
}

export interface QuoteContext extends OrderActor {
  /** Client disconnect (S3b). */
  signal?: AbortSignal;
}

export interface StoredOption extends Omit<PosQuoteOption, 'validUntil'> {
  validUntil: string | null;
}

export interface StoredPackage extends PosQuotePackage {
  boxName: string | null;
}

type ResolvedPackage = StoredPackage & {
  contentWeightG: number | null;
  boxSnapshot: unknown;
};

const err = shippingHttpError;

function saleNotFound() {
  return err(HttpStatus.NOT_FOUND, 'SALE_NOT_FOUND', 'Sale not found');
}

function requireDraft(row: OrderRow | null): OrderRow {
  if (!row) throw saleNotFound();
  if (row.status !== 'DRAFT') {
    throw err(
      HttpStatus.CONFLICT,
      'SALE_NOT_DRAFT',
      'The sale is not a draft',
      {
        status: row.status,
      },
    );
  }
  return row;
}

/** Draft + the `/sales/drafts/*` owner rule (bypassed by update:ShippingCharge). */
function requireEditableDraft(
  row: OrderRow | null,
  actor: OrderActor,
): OrderRow {
  const draft = requireDraft(row);
  if (!actor.canManageShippingCharge && draft.userId !== actor.userId) {
    throw err(
      HttpStatus.FORBIDDEN,
      'SALE_UPDATE_FORBIDDEN',
      'Only the draft owner (or a manager) can edit this order',
    );
  }
  return draft;
}

/**
 * A draft (owner rule) or, L18, a CONFIRMED CARRIER order — the latter needs
 * `create:Shipment`. Anything else keeps `409 SALE_NOT_DRAFT`.
 */
function requireQuotable(
  row: OrderRow | null,
  actor: OrderActor,
): { row: OrderRow; confirmed: boolean } {
  if (!row) throw saleNotFound();
  if (row.status === 'CONFIRMED' && row.deliveryMethod === 'CARRIER') {
    if (!actor.canCreateShipment) throw new InsufficientPermissionsError();
    return { row, confirmed: true };
  }
  return { row: requireEditableDraft(row, actor), confirmed: false };
}

/** The draft became an order (or the reverse) while quoting. */
function stateChanged(row: OrderRow) {
  return err(
    HttpStatus.CONFLICT,
    'SALE_NOT_DRAFT',
    'The sale changed meanwhile; reload it',
    { status: row.status },
  );
}

/** L18 — what an OPTION_CHANGE audit row keeps of one selection. */
interface SelectionSnapshot {
  shippingQuoteId: string;
  optionId: string;
  provider: string | null;
  carrier: string | null;
  service: string | null;
  costCents: number | null;
  insuranceCostCents: number | null;
  insured: boolean;
  /** Cost the label purchase compares with (shipping + insurance if insured). */
  quotedCostCents: number | null;
}

function selectionSnapshot(
  shippingQuoteId: string,
  optionId: string,
  option: StoredOption | undefined,
  insured: boolean,
): SelectionSnapshot {
  const cost = option?.costCents ?? null;
  return {
    shippingQuoteId,
    optionId,
    provider: option?.provider ?? null,
    carrier: option?.carrier ?? null,
    service: option?.service ?? null,
    costCents: cost,
    insuranceCostCents: option?.insuranceCostCents ?? null,
    insured,
    quotedCostCents:
      cost === null
        ? null
        : cost + (insured ? (option?.insuranceCostCents ?? 0) : 0),
  };
}

function toPosZone(zone: DeliveryZoneRecord | null): PosZone | null {
  return zone
    ? {
        type: zone.type,
        isActive: zone.isActive,
        surchargeCents: zone.surchargeCents,
      }
    : null;
}

/** The draft copy holds exactly the live address fields (T3 verify D1). */
function sameAddressCopy(
  copy: ShippingAddressSnapshot | null,
  live: ShippingAddressSnapshot,
): boolean {
  return (
    copy !== null &&
    compareShippingAddressSource(copy, live).sourceStatus === 'UNCHANGED'
  );
}

const isoDate = (date: Date | null): string | null =>
  date ? date.toISOString().slice(0, 10) : null;

function trimmed(value: string | null | undefined): string | null {
  return value?.trim() || null;
}

function readJson<T>(value: unknown): T {
  // SAFETY: POS quote JSON columns are written only by this service through
  // `PosOrderWriter.insertQuote`, from the shapes they are read back as.
  return value as T;
}

@Injectable()
export class PosOrderShippingService {
  private readonly logger = new Logger(PosOrderShippingService.name);

  constructor(
    @Inject(POS_ORDER_STORE) private readonly store: PosOrderStore,
    @Inject(SALE_REPOSITORY) private readonly sales: ISaleRepository,
    @Inject(DELIVERY_ZONE_REPOSITORY)
    private readonly zones: IDeliveryZoneRepository,
    private readonly packaging: ProductPackagingService,
    private readonly shippingSettings: ShippingSettingsService,
    @Inject(SHIPPING_QUOTES_CONFIG)
    private readonly config: ShippingQuotesConfig,
    @Inject(SHIPPING_LABEL_PROVIDERS)
    private readonly providers: ShippingLabelProvider[],
    @Inject(POS_QUOTE_OPTIONS) private readonly options: PosQuoteOptions,
    @Inject(POS_ORDER_CLOCK) private readonly clock: () => Date,
    private readonly events: EventEmitter2,
    private readonly supportPolicies: ShippingSupportPolicyService,
  ) {}

  // ── PUT /sales/:id/fulfillment ────────────────────────────────────────

  async setFulfillment(
    saleId: string,
    actor: OrderActor,
    input: SetFulfillmentInput,
  ) {
    const userId = actor.userId;
    const before = requireEditableDraft(
      await this.store.findSale(saleId),
      actor,
    );
    if (!before.customerId) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'CUSTOMER_REQUIRED_FOR_ORDER',
        'A customer is required to create an order',
      );
    }
    let address: AddressRow | null = null;
    let zoneStatus: PosZoneStatus | null = null;
    let methods: PosDeliveryMethod[] | null = null;
    if (input.method !== 'STORE_PICKUP') {
      address = await this.resolveAddress(
        before,
        input.shippingAddressId ?? null,
      );
      const zip = address.zipCode?.trim() ?? '';
      const zone = ZIP_CODE.test(zip)
        ? toPosZone(await this.zones.findByZipCode(zip))
        : null;
      ({ zoneStatus, methods } = resolveZoneMethods(zone));
      if (!methods.includes(input.method)) {
        throw err(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'DELIVERY_METHOD_NOT_ALLOWED',
          'This delivery method is not allowed for the destination zone',
          { method: input.method, zoneStatus },
        );
      }
    }
    const pickupBy =
      input.method === 'STORE_PICKUP' && input.pickupBy
        ? new Date(`${input.pickupBy}T00:00:00.000Z`)
        : null;

    const { previousAddressId, unchanged, addressChanged } =
      await this.store.withLockedDraft(saleId, async (locked, tx) => {
        const row = requireEditableDraft(locked, actor);
        // T3 verify D1 — the same id with corrected fields is a change too.
        const sameAddress =
          address !== null &&
          row.shippingAddressId === address.id &&
          sameAddressCopy(row.addressSnapshot, address);
        // pos-orders-shipping / T3 — re-sending the same fulfillment (same
        // method, same resolved address, same pickupBy) is a no-op: the
        // selection, its quote and any adjustment survive (no reset row).
        if (
          row.deliveryMethod === input.method &&
          (address ? sameAddress : isoDate(row.pickupBy) === isoDate(pickupBy))
        ) {
          return {
            previousAddressId: row.shippingAddressId,
            unchanged: true,
            addressChanged: false,
          };
        }
        await this.logResetIfAdjusted(
          tx,
          row,
          0,
          null,
          userId,
          'Reset: fulfillment changed',
        );
        await tx.updateSale(saleId, {
          deliveryMethod: input.method,
          fulfillmentMode:
            input.method === 'STORE_PICKUP' ? 'PICKUP' : 'DELIVERY',
          pickupBy,
          ...(address
            ? { shippingAddress: { id: address.id, snapshot: address } }
            : {}),
          ...CLEARED_SELECTION,
        });
        return {
          previousAddressId: row.shippingAddressId,
          unchanged: false,
          addressChanged: address !== null && !sameAddress,
        };
      });
    if (address && addressChanged) {
      this.events.emit(
        'sale.shipping-address.set',
        new SaleShippingAddressSetEvent(
          saleId,
          this.store.tenantId(),
          userId,
          previousAddressId,
          address.id,
        ),
      );
    }
    const after = (await this.store.findSale(saleId))!;
    const shipping =
      unchanged && after.shippingQuoteRecordId
        ? orderShippingView(await this.store.findOrderFacts(after))
        : null;
    return this.fulfillmentView(after, zoneStatus, methods, shipping);
  }

  // ── DELETE /sales/:id/fulfillment ─────────────────────────────────────

  async clearFulfillment(saleId: string, actor: OrderActor): Promise<void> {
    await this.store.withLockedDraft(saleId, async (locked, tx) => {
      const row = requireEditableDraft(locked, actor);
      await this.logResetIfAdjusted(
        tx,
        row,
        0,
        null,
        actor.userId,
        'Reset: fulfillment removed',
      );
      await tx.updateSale(saleId, {
        deliveryMethod: null,
        fulfillmentMode: null,
        pickupBy: null,
        ...CLEARED_SELECTION,
      });
    });
  }

  // ── POST /sales/:id/shipping-quotes ───────────────────────────────────

  async quote(saleId: string, input: QuoteInput, context: QuoteContext) {
    const { row, confirmed } = requireQuotable(
      await this.store.findSale(saleId),
      context,
    );
    if (confirmed) await this.assertNoActiveShipment(saleId);
    this.requireCarrierFulfillment(row);
    let overrideReason: string | null = null;
    if (input.packageOverride) {
      if (!context.canManageShippingCharge) {
        throw err(
          HttpStatus.FORBIDDEN,
          'FORBIDDEN',
          'Overriding the package needs update:ShippingCharge',
        );
      }
      overrideReason = this.requireReason(input.packageOverrideReason);
    }
    const sale = await this.requireSale(saleId);
    if (sale.items.length === 0) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'SALE_HAS_NO_ITEMS',
        'Add items to the sale before quoting its shipping',
      );
    }
    // L18 — a confirmed order ships to the address copied at charge.
    const refreshed = confirmed
      ? row
      : await this.refreshAddressCopy(saleId, context);
    const destination = this.requireCompleteDestination(refreshed);
    const lines = this.creditLines(sale);
    const zoneRecord = await this.zones.findByZipCode(destination.zipCode);
    const zone = toPosZone(zoneRecord);
    const { zoneStatus } = resolveZoneMethods(zone);
    // shipping-support-policy / T1 — the tenant's active support policy
    // prices every option (same engine as the bot) and is snapshotted.
    const support = {
      policy: await this.supportPolicies.getActive(this.store.tenantId()),
      lines,
    };
    // L18 — a confirmed carrier order cannot switch to own route.
    const ownRoute = confirmed ? null : ownRouteCharge(zone, support);

    // ENVIOS-02 / ENVIOS-18 — the own route costs the zone charge (0 or the
    // fixed surcharge): it never needs the package or a provider. With
    // `ownRouteOnly` the carriers are skipped outright; otherwise a package
    // the catalog cannot build blocks ONLY the carriers when an own route
    // exists (the error stays a 422 when it does not).
    let pkg: ResolvedPackage;
    let carrierBlocked: CarrierBlocked | null = null;
    if (input.ownRouteOnly === true) {
      if (!ownRoute) {
        throw err(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'DELIVERY_METHOD_NOT_ALLOWED',
          'This delivery method is not allowed for the destination zone',
          { method: 'OWN_ROUTE', zoneStatus },
        );
      }
      pkg = noPackage();
    } else if (input.packageOverride) {
      pkg = overridePackage(input.packageOverride);
    } else {
      try {
        pkg = await this.boxPackage(sale);
      } catch (error) {
        const blocked = ownRoute ? carrierBlockedFrom(error) : null;
        if (!blocked) throw error;
        pkg = noPackage();
        carrierBlocked = blocked;
      }
    }
    // T6 (L21) — on a confirmed order an absent declared value reuses the
    // order quote's (the charge-time quote, or the one a later option
    // change selected, itself defaulted the same way); an explicit value or
    // null still wins. Drafts never default.
    const declaredValueCents =
      input.declaredValueCents !== undefined
        ? input.declaredValueCents
        : confirmed
          ? await this.orderDeclaredValue(row)
          : null;

    // Carriers need a parcel and an origin; the own-route-only paths above
    // (`noPackage`) never ask a provider (ENVIOS-18: no ~10–30 s wait).
    let fanOut: Awaited<ReturnType<typeof quoteAllProviders>> = {
      rates: [],
      unavailable: [],
    };
    if (pkg.source !== 'NONE') {
      const origin = await this.store.findOrigin();
      if (!origin) {
        throw err(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'SHIPPING_ORIGIN_NOT_CONFIGURED',
          'The sucursal has no shipping origin; set it before quoting by carrier',
        );
      }
      try {
        fanOut = await quoteAllProviders(
          this.providers,
          {
            tenantId: this.store.tenantId(),
            origin: { ...origin },
            destination: {
              postalCode: destination.zipCode,
              state: destination.state,
              municipality: destination.municipality,
              neighborhood: destination.neighborhood,
            },
            parcel: {
              weightG: pkg.weightGrams,
              lengthCm: pkg.lengthCm,
              widthCm: pkg.widthCm,
              heightCm: pkg.heightCm,
            },
            declaredValueCents,
          },
          {
            timeoutMs: this.options.providerTimeoutMs,
            nodeEnv: this.options.nodeEnv,
            allowProductionReads: this.options.allowProductionReads,
            signal: context.signal,
          },
        );
      } catch (error) {
        if (error instanceof QuoteAbortedError) {
          this.logger.log(`POS quote of sale ${saleId} aborted by the client`);
        }
        throw error;
      }
    }
    const now = this.clock();
    const options = buildPosOptions(fanOut.rates, support, now);
    if (options.length === 0 && !ownRoute) {
      throw err(
        HttpStatus.SERVICE_UNAVAILABLE,
        'SHIPPING_QUOTE_UNAVAILABLE',
        'No provider returned a usable rate',
        { unavailableProviders: fanOut.unavailable },
      );
    }
    const recommended = options[0] ?? null;
    const headline: PosSupportedCharge = recommended ?? ownRoute!;
    const validities = options.flatMap((o) =>
      o.validUntil ? [o.validUntil.getTime()] : [],
    );
    const expiresAt = computeQuoteExpiry(
      now,
      this.config.ttlMinutes,
      validities.length > 0 ? new Date(Math.min(...validities)) : null,
    );
    const token = generateQuoteToken();
    const storedOptions: StoredOption[] = options.map((o) => ({
      ...o,
      validUntil: o.validUntil ? o.validUntil.toISOString() : null,
    }));
    const storedPackage: StoredPackage = {
      source: pkg.source,
      boxId: pkg.boxId,
      boxName: pkg.boxName,
      lengthCm: pkg.lengthCm,
      widthCm: pkg.widthCm,
      heightCm: pkg.heightCm,
      weightGrams: pkg.weightGrams,
    };
    const rateId = recommended?.providerRef.rateId;

    await this.store.withLockedDraft(saleId, async (locked, tx) => {
      const { row: current, confirmed: stillConfirmed } = requireQuotable(
        locked,
        context,
      );
      if (stillConfirmed !== confirmed) throw stateChanged(current);
      if (confirmed) await this.assertNoActiveShipment(saleId);
      const quoteRecordId = await tx.insertQuote(saleId, {
        tokenHash: hashQuoteToken(token),
        customerId: current.customerId,
        lines,
        destination: {
          ...destination,
          source: 'ADDRESS',
          shippingAddressId: current.shippingAddressId,
        },
        zoneType: zone && zone.isActive ? zone.type : null,
        zone: zoneRecord
          ? {
              status: zoneStatus,
              zoneId: zoneRecord.id,
              zipCode: zoneRecord.zipCode,
              type: zoneRecord.type,
              surchargeCents: zoneRecord.surchargeCents,
              etaDays: zoneRecord.etaDays,
            }
          : { status: zoneStatus },
        options: storedOptions,
        ownRoute,
        declaredValueCents,
        package: storedPackage,
        box: pkg.boxSnapshot,
        carrier: recommended?.carrier ?? null,
        service: recommended?.service ?? null,
        carrierRateId: typeof rateId === 'string' ? rateId : null,
        etaDays: recommended?.etaDays ?? null,
        costCents: headline.costCents,
        creditCents: headline.creditCents,
        customerChargeCents: headline.customerChargeCents,
        supportPolicyId: headline.supportPolicyId,
        supportPolicyVersion: headline.supportPolicyVersion,
        supportBreakdown: headline.supportBreakdown,
        expiresAt,
        createdAt: now,
      });
      if (overrideReason !== null) {
        await tx.addAdjustment(saleId, {
          kind: 'PACKAGE_OVERRIDE',
          previousCents: null,
          newCents: null,
          computedCents: null,
          reason: overrideReason,
          userId: context.userId,
          details: {
            packageOverride: {
              lengthCm: storedPackage.lengthCm,
              widthCm: storedPackage.widthCm,
              heightCm: storedPackage.heightCm,
              weightGrams: storedPackage.weightGrams,
            },
            shippingQuoteId: quoteRecordId,
          },
        });
      }
      // A new quote resets a manual adjustment of the current selection
      // (drafts only: a confirmed order's charge never changes, L18). S7
      // (L13) — an active adjustment equal to the computed charge is reset
      // too (system row only; the charge does not move).
      if (
        !confirmed &&
        current.shippingQuoteRecordId &&
        current.shippingChargeComputedCents !== null
      ) {
        await this.logResetIfAdjusted(
          tx,
          current,
          current.shippingChargeComputedCents,
          current.shippingChargeComputedCents,
          context.userId,
          'Reset: new quote',
        );
        if (
          current.shippingChargeCents !== current.shippingChargeComputedCents
        ) {
          await tx.updateSale(saleId, {
            shippingChargeCents: current.shippingChargeComputedCents,
          });
        }
      }
    });

    return {
      quoteId: token,
      expiresAt: expiresAt.toISOString(),
      zoneStatus,
      package: storedPackage,
      ownRoute: ownRoute && publicCharge(ownRoute),
      options: options.map(publicOption),
      unavailableProviders: fanOut.unavailable,
      carrierBlocked,
    };
  }

  // ── PUT /sales/:id/shipping-selection ─────────────────────────────────

  async select(saleId: string, actor: OrderActor, input: SelectionInput) {
    const userId = actor.userId;
    return this.store.withLockedDraft(saleId, async (locked, tx) => {
      const quotable = requireQuotable(locked, actor);
      if (quotable.confirmed) {
        return this.reselectConfirmed(quotable.row, actor, input, tx);
      }
      const row = quotable.row;
      this.requireCarrierFulfillment(row);
      const sale = await this.requireSale(saleId);
      const quote = await this.verifiedQuote(row, sale, input.quoteId);
      const options = readJson<StoredOption[]>(quote.options);
      const ownRoute = readJson<ShippingCharge | null>(quote.ownRoute);
      let chosen: {
        optionId: string;
        customerChargeCents: number;
        insuranceCostCents: number | null;
        provider: string | null;
      };
      let method: 'CARRIER' | 'OWN_ROUTE';
      if (input.ownRoute === true && !input.optionId) {
        if (!ownRoute) throw optionNotFound();
        chosen = {
          optionId: OWN_ROUTE_OPTION_ID,
          customerChargeCents: ownRoute.customerChargeCents,
          insuranceCostCents: null,
          provider: null,
        };
        method = 'OWN_ROUTE';
      } else {
        const option = input.optionId
          ? options.find((o) => o.optionId === input.optionId)
          : undefined;
        if (!option || input.ownRoute === true) throw optionNotFound();
        chosen = option;
        method = 'CARRIER';
      }
      const insurance = input.insurance?.enabled ? input.insurance : null;
      if (insurance) {
        if (quote.declaredValueCents === null) {
          throw err(
            HttpStatus.UNPROCESSABLE_ENTITY,
            'DECLARED_VALUE_REQUIRED',
            'Quote again with declaredValueCents to insure the shipment',
          );
        }
        if (chosen.insuranceCostCents === null) {
          throw err(
            HttpStatus.UNPROCESSABLE_ENTITY,
            'INSURANCE_NOT_AVAILABLE',
            'This option cannot be insured',
            { provider: chosen.provider },
          );
        }
      }
      const computed = computeSelectionCharge(chosen, insurance);
      await this.logResetIfAdjusted(
        tx,
        row,
        computed,
        computed,
        userId,
        'Reset: new selection',
      );
      await tx.updateSale(saleId, {
        deliveryMethod: method,
        fulfillmentMode: 'DELIVERY',
        shippingQuoteRecordId: quote.id,
        selectedShippingOptionId: chosen.optionId,
        shippingChargeComputedCents: computed,
        shippingChargeCents: computed,
        shippingInsuranceChargedToCustomer: insurance
          ? insurance.chargeToCustomer
          : null,
      });
      return this.chargeView(sale, input.quoteId, {
        deliveryMethod: method,
        selectedOptionId: chosen.optionId,
        computed,
        charged: computed,
        insurance: insurance
          ? {
              enabled: true,
              chargeToCustomer: insurance.chargeToCustomer,
              costCents: chosen.insuranceCostCents,
            }
          : null,
        adjustment: null,
      });
    });
  }

  // ── PUT /sales/:id/shipping-charge ────────────────────────────────────

  /**
   * shipping-support-policy / T2 — presets (contract §5.2; owner L8 «B:
   * solo sobre el envío»). The preset applies to the SHIPPING only: `cost`
   * is the selected option's provider `costCents` (own route: the own-route
   * `costCents`, i.e. the zone surcharge) and `insurance` is the option's
   * `insuranceCostCents` when the insurance is charged to the customer, else
   * 0. FREE → insurance; PERCENT (1–100) →
   * `round(cost × (100 − value) / 100) + insurance`; AMOUNT (cents ≥ 0) →
   * `max(0, cost − value) + insurance`; DEFAULT → `computedChargeCents`. Audited as a
   * CHARGE row with `details: { preset, value }` (value null for FREE /
   * DEFAULT).
   *
   * When the resulting charge equals the current `shippingChargeCents`
   * (either mode) the request is a no-op: 200 with the usual body,
   * `unchanged: true`, no `adjustment`, no audit row and no sale update.
   * Every other success carries `unchanged: false`.
   *
   * pos-manager-approval / T5 (S7) — exception: `DEFAULT` on a draft with an
   * active manager adjustment (see `hasActiveChargeAdjustment`) always clears
   * it, even when its amount already equals the computed charge: 200,
   * `unchanged: false`, no `adjustment` key, and a CHARGE audit row with
   * previous = new = the charge and `details: { preset: 'DEFAULT', value:
   * null }` (that row is what marks the adjustment as cleared). The sale is
   * not updated (the charge does not move). An equal `chargeCents` or any
   * other preset stays the no-op.
   */
  async adjustCharge(saleId: string, userId: string, input: ChargeInput) {
    return this.store.withLockedDraft(saleId, async (locked, tx) => {
      const row = requireDraft(locked);
      const request = parseChargeRequest(input);
      const reason = this.requireReason(input.reason);
      if (!row.shippingQuoteRecordId || !row.selectedShippingOptionId) {
        throw err(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'SHIPPING_SELECTION_REQUIRED',
          'Select a shipping option before adjusting its charge',
        );
      }
      const sale = await this.requireSale(saleId);
      const quote = await this.verifiedQuote(row, sale, null);
      const chargeCents =
        request.kind === 'CENTS'
          ? request.chargeCents
          : presetChargeCents(request, row, quote);
      const insuranceView =
        row.shippingInsuranceChargedToCustomer === null
          ? null
          : {
              enabled: true,
              chargeToCustomer: row.shippingInsuranceChargedToCustomer,
              costCents: null,
            };
      const clearsAdjustment =
        chargeCents === row.shippingChargeCents &&
        request.kind === 'PRESET' &&
        request.preset === 'DEFAULT' &&
        (await hasActiveChargeAdjustment(tx, row));
      if (clearsAdjustment) {
        await tx.addAdjustment(saleId, {
          kind: 'CHARGE',
          previousCents: row.shippingChargeCents,
          newCents: chargeCents,
          computedCents: row.shippingChargeComputedCents,
          reason,
          userId,
          details: { preset: 'DEFAULT', value: null },
        });
        return {
          ...this.chargeView(sale, null, {
            deliveryMethod: row.deliveryMethod,
            selectedOptionId: row.selectedShippingOptionId,
            computed: row.shippingChargeComputedCents,
            charged: chargeCents,
            insurance: insuranceView,
            adjustment: null,
          }),
          unchanged: false,
        };
      }
      if (chargeCents === row.shippingChargeCents) {
        return {
          ...this.chargeView(sale, null, {
            deliveryMethod: row.deliveryMethod,
            selectedOptionId: row.selectedShippingOptionId,
            computed: row.shippingChargeComputedCents,
            charged: chargeCents,
            insurance: insuranceView,
            adjustment: null,
          }),
          unchanged: true,
        };
      }
      const presetDetails =
        request.kind === 'PRESET'
          ? { preset: request.preset, value: request.value }
          : null;
      const recorded = await tx.addAdjustment(saleId, {
        kind: 'CHARGE',
        previousCents: row.shippingChargeCents,
        newCents: chargeCents,
        computedCents: row.shippingChargeComputedCents,
        reason,
        userId,
        // S7 (L13) — every manager row carries details (`system: false`
        // for a plain chargeCents save) so a legacy reset row (reset
        // reason, no details) is never confused with it.
        details: presetDetails ?? { system: false },
      });
      await tx.updateSale(saleId, { shippingChargeCents: chargeCents });
      return {
        ...this.chargeView(sale, null, {
          deliveryMethod: row.deliveryMethod,
          selectedOptionId: row.selectedShippingOptionId,
          computed: row.shippingChargeComputedCents,
          charged: chargeCents,
          insurance: insuranceView,
          adjustment: {
            previousCents: row.shippingChargeCents,
            newCents: chargeCents,
            computedCents: row.shippingChargeComputedCents,
            reason,
            userId,
            userName: recorded.userName,
            createdAt: recorded.createdAt.toISOString(),
            ...(presetDetails ?? {}),
          },
        }),
        unchanged: false,
      };
    });
  }

  // ── helpers ───────────────────────────────────────────────────────────

  /** L18 — `409 SHIPMENT_ALREADY_ACTIVE` while a label exists or is being bought. */
  private async assertNoActiveShipment(saleId: string): Promise<void> {
    const active = await this.store.findActiveShipment(saleId);
    if (active) {
      throw err(
        HttpStatus.CONFLICT,
        'SHIPMENT_ALREADY_ACTIVE',
        'The order already has an active shipment',
        { shipmentId: active.id, status: active.status },
      );
    }
  }

  /**
   * L18 — another option of a fresh quote for a CONFIRMED carrier order
   * (under the sale lock): the charge, computed charge and totals stay; the
   * change is audited as OPTION_CHANGE with the previous and new option.
   */
  private async reselectConfirmed(
    row: OrderRow,
    actor: OrderActor,
    input: SelectionInput,
    tx: PosOrderWriter,
  ) {
    await this.assertNoActiveShipment(row.id);
    if (input.ownRoute === true) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'DELIVERY_METHOD_LOCKED',
        'A charged carrier order can only choose another carrier option',
        { deliveryMethod: row.deliveryMethod },
      );
    }
    const reason = this.requireReason(input.reason);
    const sale = await this.requireSale(row.id);
    const quote = await this.verifiedQuote(row, sale, input.quoteId);
    const options = readJson<StoredOption[]>(quote.options);
    const option = input.optionId
      ? options.find((o) => o.optionId === input.optionId)
      : undefined;
    if (!option) throw optionNotFound();
    const insurance = input.insurance?.enabled ? input.insurance : null;
    const paidInsurance = row.shippingInsuranceChargedToCustomer === true;
    if (
      paidInsurance
        ? !insurance?.chargeToCustomer
        : insurance?.chargeToCustomer === true
    ) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'INSURANCE_CHARGE_LOCKED',
        paidInsurance
          ? 'The customer paid the insurance: keep it charged to the customer'
          : 'The order is charged: the store can only absorb the insurance',
        { insuranceChargedToCustomer: row.shippingInsuranceChargedToCustomer },
      );
    }
    if (insurance) {
      if (quote.declaredValueCents === null) {
        throw err(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'DECLARED_VALUE_REQUIRED',
          'Quote again with declaredValueCents to insure the shipment',
        );
      }
      if (option.insuranceCostCents === null) {
        throw err(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'INSURANCE_NOT_AVAILABLE',
          'This option cannot be insured',
          { provider: option.provider },
        );
      }
    }
    const previous = await this.currentSelection(row);
    const next = selectionSnapshot(
      quote.id,
      option.optionId,
      option,
      insurance !== null,
    );
    const recorded = await tx.addAdjustment(row.id, {
      kind: 'OPTION_CHANGE',
      previousCents: row.shippingChargeCents,
      newCents: row.shippingChargeCents,
      computedCents: row.shippingChargeComputedCents,
      reason,
      userId: actor.userId,
      details: { previous, new: next },
    });
    await tx.updateSale(row.id, {
      shippingQuoteRecordId: quote.id,
      selectedShippingOptionId: option.optionId,
      shippingInsuranceChargedToCustomer: insurance
        ? insurance.chargeToCustomer
        : null,
    });
    this.logger.log(
      `Order ${row.id}: carrier option changed by ${actor.userId} (${previous?.carrier ?? '-'} ${previous?.service ?? ''} → ${option.carrier} ${option.service}); charge unchanged`,
    );
    return this.chargeView(sale, input.quoteId, {
      deliveryMethod: 'CARRIER',
      selectedOptionId: option.optionId,
      computed: row.shippingChargeComputedCents,
      charged: row.shippingChargeCents,
      insurance: insurance
        ? {
            enabled: true,
            chargeToCustomer: insurance.chargeToCustomer,
            costCents: option.insuranceCostCents,
          }
        : null,
      adjustment: {
        kind: 'OPTION_CHANGE',
        reason,
        userId: actor.userId,
        userName: recorded.userName,
        createdAt: recorded.createdAt.toISOString(),
        previous,
        new: next,
      },
    });
  }

  /** T6 (L21) — declared value of the order's selected POS quote. */
  private async orderDeclaredValue(row: OrderRow): Promise<number | null> {
    if (!row.shippingQuoteRecordId) return null;
    const quote = await this.store.findQuoteById(
      row.id,
      row.shippingQuoteRecordId,
    );
    return quote?.declaredValueCents ?? null;
  }

  /** L18 — the selection being replaced (null when none). */
  private async currentSelection(
    row: OrderRow,
  ): Promise<SelectionSnapshot | null> {
    if (!row.shippingQuoteRecordId || !row.selectedShippingOptionId) {
      return null;
    }
    const quote = await this.store.findQuoteById(
      row.id,
      row.shippingQuoteRecordId,
    );
    const option = readJson<StoredOption[]>(quote?.options ?? []).find(
      (o) => o.optionId === row.selectedShippingOptionId,
    );
    return selectionSnapshot(
      row.shippingQuoteRecordId,
      row.selectedShippingOptionId,
      option,
      row.shippingInsuranceChargedToCustomer !== null,
    );
  }

  /**
   * T3 verify D1 — under the draft lock, re-copies the live CustomerAddress
   * (`shippingAddressId`) into the draft, as the charge does
   * (`SalesService.refreshShippingAddressSnapshot`), so a corrected address
   * (L13 colonia fix) is quoted and later matches the charge binding. Emits
   * `sale.shipping-address.set` only when the copy changed. No usable
   * address fails before any write.
   */
  private async refreshAddressCopy(
    saleId: string,
    actor: OrderActor,
  ): Promise<OrderRow> {
    const { row, changed } = await this.store.withLockedDraft(
      saleId,
      async (locked, tx) => {
        const draft = requireEditableDraft(locked, actor);
        this.requireCarrierFulfillment(draft);
        if (!draft.customerId) {
          throw err(
            HttpStatus.UNPROCESSABLE_ENTITY,
            'CUSTOMER_REQUIRED_FOR_ORDER',
            'A customer is required to create an order',
          );
        }
        if (!draft.shippingAddressId) {
          throw err(
            HttpStatus.UNPROCESSABLE_ENTITY,
            'SHIPPING_ADDRESS_REQUIRED',
            'The order has no shipping address; set its fulfillment again',
          );
        }
        const live = await this.store.findCustomerAddress(
          draft.customerId,
          draft.shippingAddressId,
        );
        if (!live) {
          throw err(
            HttpStatus.NOT_FOUND,
            'CUSTOMER_ADDRESS_NOT_FOUND',
            'Address not found for this customer',
          );
        }
        if (sameAddressCopy(draft.addressSnapshot, live)) {
          return { row: draft, changed: null };
        }
        const snapshot = copyShippingAddress(live);
        await tx.updateSale(saleId, {
          shippingAddress: { id: live.id, snapshot },
        });
        return {
          row: {
            ...draft,
            destination: {
              zipCode: snapshot.zipCode,
              state: snapshot.state,
              municipality: snapshot.municipality,
              neighborhood: snapshot.neighborhood,
            },
            addressSnapshot: snapshot,
          },
          changed: live.id,
        };
      },
    );
    if (changed !== null) {
      this.events.emit(
        'sale.shipping-address.set',
        new SaleShippingAddressSetEvent(
          saleId,
          this.store.tenantId(),
          actor.userId,
          changed,
          changed,
        ),
      );
    }
    return row;
  }

  private requireCarrierFulfillment(row: OrderRow): void {
    if (
      row.deliveryMethod !== 'CARRIER' &&
      row.deliveryMethod !== 'OWN_ROUTE'
    ) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'FULFILLMENT_REQUIRED',
        'Set the order fulfillment (carrier or own route) before quoting',
      );
    }
  }

  private requireReason(value: unknown): string {
    const reason = typeof value === 'string' ? value.trim() : '';
    if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'ADJUSTMENT_REASON_REQUIRED',
        `A reason of ${REASON_MIN}–${REASON_MAX} characters is required`,
        { minLength: REASON_MIN, maxLength: REASON_MAX },
      );
    }
    return reason;
  }

  private async requireSale(saleId: string): Promise<Sale> {
    const sale = await this.sales.findById(saleId);
    if (!sale) throw saleNotFound();
    return sale;
  }

  private async resolveAddress(
    row: OrderRow,
    addressId: string | null,
  ): Promise<AddressRow> {
    if (addressId) {
      const address = await this.store.findCustomerAddress(
        row.customerId!,
        addressId,
      );
      if (!address) {
        throw err(
          HttpStatus.NOT_FOUND,
          'CUSTOMER_ADDRESS_NOT_FOUND',
          'Address not found for this customer',
        );
      }
      return address;
    }
    // The draft's current address (if it is this customer's), else the
    // customer's default one (their oldest address, as the customers list).
    if (row.shippingAddressId) {
      const current = await this.store.findCustomerAddress(
        row.customerId!,
        row.shippingAddressId,
      );
      if (current) return current;
    }
    const fallback = await this.store.findCustomerAddress(
      row.customerId!,
      null,
    );
    if (!fallback) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'SHIPPING_ADDRESS_REQUIRED',
        'The customer has no address; add one or send shippingAddressId',
      );
    }
    return fallback;
  }

  private requireCompleteDestination(row: OrderRow): QuoteDestination {
    const d = row.destination;
    const zipCode = d.zipCode?.trim() ?? '';
    const missing: string[] = [];
    if (!ZIP_CODE.test(zipCode)) missing.push('zipCode');
    if (!trimmed(d.state)) missing.push('state');
    if (!trimmed(d.municipality)) missing.push('municipality');
    if (!trimmed(d.neighborhood)) missing.push('neighborhood');
    if (missing.length > 0) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'SHIPPING_ADDRESS_INCOMPLETE',
        'The shipping address needs a 5-digit postal code, state, municipality and colonia',
        { missing },
      );
    }
    return {
      zipCode,
      state: trimmed(d.state),
      municipality: trimmed(d.municipality),
      neighborhood: trimmed(d.neighborhood),
    };
  }

  /** POS draft prices (net of line and order discounts) → credit lines. */
  private creditLines(sale: Sale): PosCreditLine[] {
    return orderCreditLines(sale);
  }

  private async boxPackage(sale: Sale): Promise<ResolvedPackage> {
    // bulk-selling / T3 (S8): base units drawn from stock (grams of a bulk
    // product; packs × base of a presentation) — packaging converts them.
    const lines = sale.items.map((item) => ({
      productId: item.productId,
      variantId: item.variantId,
      quantity: item.stockQuantity ?? item.quantity,
    }));
    const scope = this.store.tenantId();
    const [items, boxes] = await Promise.all([
      this.packaging.resolvePackageItems(scope, lines),
      this.shippingSettings.listActiveBoxes(scope),
    ]);
    try {
      const built = buildOrderPackage(items, boxes);
      return {
        source: 'BOX',
        boxId: built.box.id,
        boxName: built.box.name,
        lengthCm: built.dims.lengthCm,
        widthCm: built.dims.widthCm,
        heightCm: built.dims.heightCm,
        weightGrams: built.totalWeightG,
        contentWeightG: built.contentWeightG,
        boxSnapshot: {
          box: built.box,
          contentWeightG: built.contentWeightG,
          totalWeightG: built.totalWeightG,
        },
      };
    } catch (error) {
      if (error instanceof PackagingDataMissingError) {
        throw err(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'PACKAGING_DATA_MISSING',
          'Some items have no package weight or dimensions',
          { items: missingPackaging(sale, items) },
        );
      }
      if (error instanceof NoShippingBoxFitsError) {
        throw err(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'NO_SHIPPING_BOX_FITS',
          'No active standard box fits the order items',
          { package: packageFootprint(items) },
        );
      }
      throw error;
    }
  }

  /**
   * Loads the POS quote of this sale and re-verifies it against the draft:
   * 404 NOT_FOUND → 409 EXPIRED → 409 STALE.
   */
  private async verifiedQuote(
    row: OrderRow,
    sale: Sale,
    quoteId: string | null,
  ) {
    let quote: StoredPosQuote | null;
    if (quoteId !== null) {
      quote = QUOTE_TOKEN.test(quoteId)
        ? await this.store.findQuote(row.id, hashQuoteToken(quoteId))
        : null;
    } else {
      quote = await this.store.findQuoteById(
        row.id,
        row.shippingQuoteRecordId!,
      );
    }
    if (!quote) {
      throw err(
        HttpStatus.NOT_FOUND,
        'SHIPPING_QUOTE_NOT_FOUND',
        'Shipping quote not found',
      );
    }
    assertQuoteNotExpired(quote, this.clock());
    await assertQuoteFresh(
      quote,
      {
        lines: this.creditLines(sale),
        destination: {
          zipCode: row.destination.zipCode?.trim() ?? '',
          state: row.destination.state,
          municipality: row.destination.municipality,
          neighborhood: row.destination.neighborhood,
        },
      },
      () => this.boxPackage(sale).catch(() => null),
    );
    return quote;
  }

  /**
   * Writes the system reset row when the current selection carries an
   * active manager adjustment (`hasActiveChargeAdjustment`: the charge
   * differs from the computed one, or — pos-manager-approval S7 / L13 — the
   * newest CHARGE row is a manager adjustment equal to it). The row is
   * marked `details: { system: true }`, which is what identifies it as a
   * reset (never the reason text).
   */
  private async logResetIfAdjusted(
    tx: PosOrderWriter,
    row: OrderRow,
    newCents: number,
    computedCents: number | null,
    userId: string,
    reason: string,
  ): Promise<void> {
    if (row.shippingQuoteRecordId === null) return;
    if (!(await hasActiveChargeAdjustment(tx, row))) return;
    await tx.addAdjustment(row.id, {
      kind: 'CHARGE',
      previousCents: row.shippingChargeCents,
      newCents,
      computedCents,
      reason,
      userId,
      details: { system: true },
    });
  }

  private fulfillmentView(
    row: OrderRow,
    zoneStatus: PosZoneStatus | null,
    methods: PosDeliveryMethod[] | null,
    shipping: OrderShippingView | null = null,
  ) {
    const hasAddress = row.deliveryMethod !== 'STORE_PICKUP';
    return {
      saleId: row.id,
      deliveryMethod: row.deliveryMethod,
      fulfillmentMode: row.fulfillmentMode,
      pickupBy: isoDate(row.pickupBy),
      shippingAddressId: hasAddress ? row.shippingAddressId : null,
      destination: hasAddress ? row.destination : null,
      zoneStatus,
      allowedMethods: methods ?? ['CARRIER', 'OWN_ROUTE', 'STORE_PICKUP'],
      // T3 — the kept selection on an unchanged (no-op) call; else null (a
      // real change clears it).
      shipping,
    };
  }

  private chargeView(
    sale: Sale,
    quoteId: string | null,
    state: {
      deliveryMethod: string | null;
      selectedOptionId: string | null;
      computed: number | null;
      charged: number;
      insurance: {
        enabled: boolean;
        chargeToCustomer: boolean;
        costCents: number | null;
      } | null;
      adjustment: Record<string, unknown> | null;
    },
  ) {
    const merchandiseTotalCents = sale.previewTotals().totalCents;
    return {
      saleId: sale.id,
      ...(quoteId ? { quoteId } : {}),
      deliveryMethod: state.deliveryMethod,
      selectedOptionId: state.selectedOptionId,
      insurance: state.insurance,
      merchandiseTotalCents,
      shippingChargeComputedCents: state.computed,
      shippingChargeCents: state.charged,
      totalCents: merchandiseTotalCents + state.charged,
      ...(state.adjustment ? { adjustment: state.adjustment } : {}),
    };
  }
}

const CLEARED_SELECTION = {
  shippingQuoteRecordId: null,
  selectedShippingOptionId: null,
  shippingChargeCents: 0,
  shippingChargeComputedCents: null,
  shippingInsuranceChargedToCustomer: null,
} as const;

function presetInvalid(field: string, rule: string) {
  return err(
    HttpStatus.BAD_REQUEST,
    'SHIPPING_CHARGE_PRESET_INVALID',
    'Send either chargeCents or a valid preset (FREE, PERCENT, AMOUNT, DEFAULT) with its value',
    { field, rule },
  );
}

/**
 * T2 — `chargeCents` XOR `preset` (`preset: null` counts as absent;
 * `chargeCents: null` keeps today's 422 SHIPPING_CHARGE_INVALID).
 */
function parseChargeRequest(input: ChargeInput): ChargeRequest {
  const hasPreset = input.preset !== undefined && input.preset !== null;
  const hasCents = input.chargeCents !== undefined;
  if (hasPreset && hasCents) throw presetInvalid('body', 'EXCLUSIVE');
  if (!hasPreset && !hasCents) throw presetInvalid('body', 'REQUIRED');
  if (hasCents) {
    const chargeCents = input.chargeCents;
    if (
      typeof chargeCents !== 'number' ||
      !Number.isSafeInteger(chargeCents) ||
      chargeCents < 0
    ) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'SHIPPING_CHARGE_INVALID',
        'chargeCents must be a whole number of cents ≥ 0',
        { min: 0 },
      );
    }
    return { kind: 'CENTS', chargeCents };
  }
  const preset = input.preset;
  if (typeof preset !== 'string') throw presetInvalid('preset', 'REQUIRED');
  if (!(CHARGE_PRESETS as readonly string[]).includes(preset)) {
    throw presetInvalid('preset', 'OUT_OF_RANGE');
  }
  const value = input.value;
  if (preset === 'FREE' || preset === 'DEFAULT') {
    if (value !== undefined && value !== null) {
      throw presetInvalid('value', 'NOT_ALLOWED');
    }
    return { kind: 'PRESET', preset, value: null };
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw presetInvalid('value', 'REQUIRED');
  }
  if (value < 0) throw presetInvalid('value', 'NEGATIVE');
  const [min, max] = preset === 'PERCENT' ? [1, 100] : [0, PRESET_AMOUNT_MAX];
  if (!Number.isInteger(value) || value < min || value > max) {
    throw presetInvalid('value', 'OUT_OF_RANGE');
  }
  return { kind: 'PRESET', preset: preset as ChargePreset, value };
}

/**
 * Reasons of the system reset rows written by `logResetIfAdjusted` before
 * they carried `details: { system: true }` (S7 / L13). Only recognised on
 * rows without `details`: since that change every row (manager or system)
 * carries details, so a manager reason equal to one of these texts is
 * still a manager adjustment.
 */
const LEGACY_SYSTEM_RESET_REASONS: ReadonlySet<string> = new Set([
  'Reset: fulfillment changed',
  'Reset: fulfillment removed',
  'Reset: new quote',
  'Reset: new selection',
]);

function isSystemResetRow(latest: LatestChargeAdjustment): boolean {
  if (latest.details === null || latest.details === undefined) {
    return LEGACY_SYSTEM_RESET_REASONS.has(latest.reason);
  }
  return (
    typeof latest.details === 'object' &&
    (latest.details as { system?: unknown }).system === true
  );
}

/**
 * pos-manager-approval / T5 (S7) — the draft has an active manager charge
 * adjustment when its newest CHARGE row was written by the manager (not a
 * system reset row — `details.system === true`, or a legacy row, see
 * `LEGACY_SYSTEM_RESET_REASONS` — and not a `DEFAULT` preset, which clears)
 * and still describes the current charge (`newCents` =
 * `shippingChargeCents` and `computedCents` = `shippingChargeComputedCents`,
 * so a row of an earlier selection does not count). A charge different from
 * the computed one is always adjusted; this also catches a manager
 * adjustment whose amount equals the computed charge.
 *
 * "Newest" is `createdAt` desc, then `id` desc (the store's
 * `findLatestChargeAdjustment`). Two rows of the same sale with the same
 * `createdAt` are ordered by their (random uuid) id, which is arbitrary;
 * this is accepted as is: rows are written under the sale lock, one per
 * request, so a tie needs two writes in the same millisecond (L13 —
 * documented, not fixed).
 */
async function hasActiveChargeAdjustment(
  tx: PosOrderWriter,
  row: OrderRow,
): Promise<boolean> {
  if (
    row.shippingChargeComputedCents !== null &&
    row.shippingChargeCents !== row.shippingChargeComputedCents
  ) {
    return true;
  }
  const latest = await tx.findLatestChargeAdjustment(row.id);
  if (!latest || isSystemResetRow(latest)) return false;
  const preset =
    latest.details !== null && typeof latest.details === 'object'
      ? (latest.details as { preset?: unknown }).preset
      : undefined;
  return (
    preset !== 'DEFAULT' &&
    latest.newCents === row.shippingChargeCents &&
    latest.computedCents === row.shippingChargeComputedCents
  );
}

/** T2 — the charge a preset sets on the current selection (see adjustCharge). */
function presetChargeCents(
  request: Extract<ChargeRequest, { kind: 'PRESET' }>,
  row: OrderRow,
  quote: StoredPosQuote,
): number {
  if (request.preset === 'DEFAULT') {
    if (row.shippingChargeComputedCents === null) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'SHIPPING_SELECTION_REQUIRED',
        'Select a shipping option before adjusting its charge',
      );
    }
    return row.shippingChargeComputedCents;
  }
  const { costCents, insuranceCents } = presetBasis(row, quote);
  const value = request.value;
  const shipping =
    request.preset === 'FREE'
      ? 0
      : request.preset === 'PERCENT'
        ? Math.round((costCents * (100 - value!)) / 100)
        : Math.max(0, costCents - value!);
  return shipping + insuranceCents;
}

/**
 * Owner L8 «B: solo sobre el envío» — the preset basis is the selected
 * option's provider `costCents` (shipping only); the insurance charged to
 * the customer is kept on top of the preset result. Own route: the own-route
 * cost, no insurance.
 */
function presetBasis(
  row: OrderRow,
  quote: StoredPosQuote,
): { costCents: number; insuranceCents: number } {
  const option = readJson<StoredOption[]>(quote.options).find(
    (o) => o.optionId === row.selectedShippingOptionId,
  );
  if (option) {
    return {
      costCents: option.costCents,
      insuranceCents:
        row.shippingInsuranceChargedToCustomer === true
          ? (option.insuranceCostCents ?? 0)
          : 0,
    };
  }
  const ownRoute = readJson<ShippingCharge | null>(quote.ownRoute);
  if (row.selectedShippingOptionId === OWN_ROUTE_OPTION_ID && ownRoute) {
    return { costCents: ownRoute.costCents, insuranceCents: 0 };
  }
  throw optionNotFound();
}

function optionNotFound() {
  return err(
    HttpStatus.UNPROCESSABLE_ENTITY,
    'SHIPPING_OPTION_NOT_FOUND',
    'The option is not part of this quote',
  );
}

/**
 * ENVIOS-02 / ENVIOS-18 — the own route needs no parcel. Stored as source
 * `NONE` (all zeros) so the freshness check never re-boxes it and no carrier
 * option can exist on that quote.
 */
function noPackage(): ResolvedPackage {
  return {
    source: 'NONE',
    boxId: null,
    boxName: null,
    lengthCm: 0,
    widthCm: 0,
    heightCm: 0,
    weightGrams: 0,
    contentWeightG: null,
    boxSnapshot: null,
  };
}

/** ENVIOS-02 — the packaging 422s that only block the carriers. */
function carrierBlockedFrom(error: unknown): CarrierBlocked | null {
  if (!(error instanceof HttpException)) return null;
  const body = error.getResponse() as {
    code?: unknown;
    details?: Record<string, unknown>;
  };
  if (
    body?.code === 'PACKAGING_DATA_MISSING' ||
    body?.code === 'NO_SHIPPING_BOX_FITS'
  ) {
    return { code: body.code, details: body.details ?? {} };
  }
  return null;
}

function overridePackage(
  input: NonNullable<QuoteInput['packageOverride']>,
): ResolvedPackage {
  return {
    source: 'OVERRIDE',
    boxId: null,
    boxName: null,
    lengthCm: input.lengthCm,
    widthCm: input.widthCm,
    heightCm: input.heightCm,
    weightGrams: input.weightGrams,
    contentWeightG: null,
    boxSnapshot: null,
  };
}

/**
 * The own-route block as the POS sees it: the money fields plus, T2, the
 * public `support` block (ids and raw snapshot stay stored).
 */
function publicCharge(
  charge: PosSupportedCharge,
): ShippingCharge & { support: PosSupportView | null } {
  return {
    costCents: charge.costCents,
    creditCents: charge.creditCents,
    customerChargeCents: charge.customerChargeCents,
    support: posSupportView(charge),
  };
}

function publicOption(option: PosQuoteOption): {
  optionId: string;
  provider: string;
  carrier: string;
  service: string;
  etaDays: number | null;
  costCents: number;
  insuranceCostCents: number | null;
  creditCents: number;
  customerChargeCents: number;
  pickup: PickupInfo;
  recommended: boolean;
  support: PosSupportView | null;
} {
  return {
    optionId: option.optionId,
    provider: option.provider,
    carrier: option.carrier,
    service: option.service,
    etaDays: option.etaDays,
    costCents: option.costCents,
    insuranceCostCents: option.insuranceCostCents,
    creditCents: option.creditCents,
    customerChargeCents: option.customerChargeCents,
    pickup: option.pickup,
    recommended: option.recommended,
    support: posSupportView(option),
  };
}

/** §10.5 C8: every line without packaging data, with what it lacks. */
function missingPackaging(sale: Sale, items: PackageItem[]) {
  const seen = new Set<string>();
  const result: Array<{
    productId: string;
    variantId: string | null;
    name: string;
    missing: string[];
  }> = [];
  for (const item of items) {
    const missing = [
      ...(item.packageWeightG === null ? ['weight'] : []),
      ...(item.dims === null ? ['length', 'width', 'height'] : []),
    ];
    const key = `${item.productId}:${item.variantId ?? ''}`;
    if (missing.length === 0 || seen.has(key)) continue;
    seen.add(key);
    const line = sale.items.find(
      (l) => l.productId === item.productId && l.variantId === item.variantId,
    );
    result.push({
      productId: item.productId,
      variantId: item.variantId,
      name: line
        ? [line.productName, line.variantName].filter(Boolean).join(' ')
        : item.productId,
      missing,
    });
  }
  return result;
}

function packageFootprint(items: PackageItem[]) {
  let weightGrams = 0;
  let volumeCm3 = 0;
  let maxItemCm = 0;
  for (const item of items) {
    if (item.packageWeightG !== null)
      weightGrams += item.packageWeightG * item.quantity;
    if (item.dims) {
      const { lengthCm, widthCm, heightCm } = item.dims;
      volumeCm3 += lengthCm * widthCm * heightCm * item.quantity;
      maxItemCm = Math.max(maxItemCm, lengthCm, widthCm, heightCm);
    }
  }
  return { weightGrams, volumeCm3, maxItemCm };
}

export type { UnavailableProvider };
