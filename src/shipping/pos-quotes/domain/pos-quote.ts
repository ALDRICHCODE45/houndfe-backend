/**
 * pos-orders-shipping / T2 (S1, S3; contract §1.2, §2.2, §2.3, §10.6,
 * §11.1, §11.3) — pure POS quote rules. No clock, database or provider here.
 *
 *   resolveZoneMethods  — which methods a destination allows (owner Q1).
 *   ownRouteCharge      — own-route price, the bot's FREE/SURCHARGE formula.
 *   posCreditLines      — POS draft lines → the support engine input (Q6).
 *   buildPosOptions     — every provider rate, support applied, sorted, the
 *                         cheapest `recommended` (owner D1), §10.6 pickup.
 *
 * shipping-support-policy / T1 — the credit is the support of the tenant's
 * active policy (`computeShippingSupport`, same engine as the bot); every
 * option and the own-route block carry the policy snapshot (§4.1).
 *   computeSelectionCharge — option charge + insurance when charged (Q5).
 *   findQuoteStaleness  — what changed since the quote (409 STALE).
 */
import { destinationKey } from '../../quotes/domain/shipping-quote-binding';
import type { QuoteDestination } from '../../quotes/domain/shipping-quote-binding';
import type {
  CreditLine,
  ShippingCharge,
} from '../../quotes/domain/shipping-credit';
import {
  computeShippingSupport,
  supportCharge,
  supportInputFromCreditLines,
  supportSnapshot,
  type ShippingSupportPolicy,
  type SupportSnapshot,
  type SupportZoneType,
} from '../../support/domain/shipping-support';
import type { ShippingProviderCode } from '../../providers/domain/shipping-provider';
import type { ProviderRate } from './shipping-label-provider.port';

export type PosDeliveryMethod = 'CARRIER' | 'OWN_ROUTE' | 'STORE_PICKUP';

export type PosZoneStatus =
  | 'FREE'
  | 'SURCHARGE'
  | 'CARRIER_ONLY'
  | 'DENIED'
  | 'PENDING';

export interface PosZone {
  type: 'FREE' | 'SURCHARGE' | 'CARRIER_ONLY' | 'DENIED';
  isActive: boolean;
  surchargeCents: number | null;
}

/**
 * Q1: FREE and SURCHARGE → own route + carrier; CARRIER_ONLY and DENIED →
 * carrier; missing/inactive → carrier (own route ZONE_PENDING). Store pickup
 * needs no zone.
 */
export function resolveZoneMethods(zone: PosZone | null): {
  zoneStatus: PosZoneStatus;
  methods: PosDeliveryMethod[];
} {
  const zoneStatus: PosZoneStatus =
    zone && zone.isActive ? zone.type : 'PENDING';
  const ownRoute = zoneStatus === 'FREE' || zoneStatus === 'SURCHARGE';
  return {
    zoneStatus,
    methods: ownRoute
      ? ['CARRIER', 'OWN_ROUTE', 'STORE_PICKUP']
      : ['CARRIER', 'STORE_PICKUP'],
  };
}

/** The active support policy and the draft's repriced lines. */
export interface PosSupport {
  policy: ShippingSupportPolicy;
  lines: readonly CreditLine[];
}

/** A charge priced by the support engine, with its policy snapshot. */
export type PosSupportedCharge = ShippingCharge & SupportSnapshot;

function supportedCharge(
  support: PosSupport,
  costCents: number,
  zoneType: SupportZoneType,
): PosSupportedCharge {
  const result = computeShippingSupport(support.policy, {
    ...supportInputFromCreditLines(support.lines),
    costCents,
    zoneType,
  });
  return {
    ...supportCharge(costCents, result),
    ...supportSnapshot(support.policy, result),
  };
}

/**
 * Own route at the zone price: FREE 0, SURCHARGE `surchargeCents`, the
 * support applied only when the policy covers the own-route surcharge —
 * exactly the bot quote for FREE / SURCHARGE
 * (`chatbot-api/application/shipping-quote.service.ts`).
 */
export function ownRouteCharge(
  zone: PosZone | null,
  support: PosSupport,
): PosSupportedCharge | null {
  if (!resolveZoneMethods(zone).methods.includes('OWN_ROUTE')) return null;
  const free = zone!.type === 'FREE';
  return supportedCharge(
    support,
    free ? 0 : (zone!.surchargeCents ?? 0),
    free ? 'FREE' : 'SURCHARGE',
  );
}

export interface PosDraftLine {
  productId: string;
  variantId: string | null;
  quantity: number;
  /** Line total after line discounts (what the draft shows for the line). */
  netCents: number;
}

export interface PosCreditLine extends CreditLine {
  productId: string;
  variantId: string | null;
}

/**
 * The credit uses what the customer actually pays at the POS: each line's net
 * total minus its share of the order discount (spread proportionally, the
 * rounding remainder to the largest lines first), never below 0.
 */
export function posCreditLines(
  lines: readonly PosDraftLine[],
  orderDiscountCents: number,
): PosCreditLine[] {
  const total = lines.reduce(
    (sum, line) => sum + Math.max(0, line.netCents),
    0,
  );
  const discount = Math.max(0, Math.min(orderDiscountCents, total));
  const shares = lines.map((line) =>
    total === 0
      ? 0
      : Math.floor((Math.max(0, line.netCents) * discount) / total),
  );
  let remainder = discount - shares.reduce((sum, share) => sum + share, 0);
  const order = lines
    .map((line, index) => ({ index, net: line.netCents }))
    .sort((a, b) => b.net - a.net || a.index - b.index);
  for (const { index } of order) {
    if (remainder <= 0) break;
    if (shares[index] < Math.max(0, lines[index].netCents)) {
      shares[index] += 1;
      remainder -= 1;
    }
  }
  return lines.map((line, index) => ({
    productId: line.productId,
    variantId: line.variantId,
    quantity: line.quantity,
    finalPriceCents: Math.max(0, line.netCents - shares[index]),
  }));
}

export interface PickupInfo {
  available: boolean;
  requiredAtPurchase: boolean;
  earliestDate: string | null;
  latestDate: string | null;
  weekdaysOnly: boolean | null;
  windows: Array<{ from: string; to: string }> | null;
}

const PICKUP_TIME_ZONE = 'America/Mexico_City';

function localDate(at: Date, plusDays: number): string {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: PICKUP_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + plusDays)).toISOString().slice(0, 10);
}

/**
 * Envíos Perros documented pickup windows (docs «Recolecciones», read
 * 2026-12-02): the carrier comes within ONE of them; `pickupAt` must fall
 * inside one (any time 11:00–19:00 does).
 */
export const ENVIOS_PERROS_PICKUP_WINDOWS: ReadonlyArray<{
  from: string;
  to: string;
}> = Object.freeze([
  { from: '11:00', to: '16:00' },
  { from: '12:00', to: '17:00' },
  { from: '13:00', to: '18:00' },
  { from: '14:00', to: '19:00' },
]);

/** 403 «no puede ser solicitada con más de 3 días de anticipación». */
const ENVIOS_PERROS_PICKUP_MAX_DAYS_AHEAD = 3;
/** «No puede ser solicitada después de 4 días de haber sido generada». */
const ENVIOS_PERROS_PICKUP_MAX_DAYS_AFTER_LABEL = 4;

/**
 * Docs «Recolecciones»: «Estafeta y J&T no cuentan con servicio de
 * recolección». Carrier names compared on letters / digits only («J&T
 * Express», «JTExpress», «J & T»).
 */
export function enviosPerrosCarrierHasPickup(carrier: string): boolean {
  const key = carrier
    .normalize('NFD')
    .replace(/[^A-Za-z0-9]/g, '')
    .toLowerCase();
  return !(key === 'estafeta' || key === 'jt' || key.startsWith('jtexpress'));
}

/**
 * Envíos Perros documented rules (v3 docs «Recolecciones» + requestPickupV3,
 * read 2026-12-02): Estafeta and J&T have no pickup; PaqueteExpress /
 * TresGuerras «Económica con Recolección» need it at purchase; otherwise
 * from the day after the label, Monday–Friday, in one of the four windows
 * (11–16, 12–17, 13–18, 14–19), never more than 3 days ahead of today and
 * never after label + 4 days. The label date is unknown at quote time, so
 * the dates assume a label bought now (CDMX); the shipment recomputes them
 * from the real label date (T4). `now` defaults to the label date.
 */
export function enviosPerrosPickupRules(
  rate: Pick<
    ProviderRate,
    'carrier' | 'pickupAvailable' | 'pickupRequiredAtPurchase'
  >,
  labelAt: Date,
  now: Date = labelAt,
): PickupInfo {
  const available =
    rate.pickupAvailable && enviosPerrosCarrierHasPickup(rate.carrier);
  if (!available) {
    return {
      available: false,
      requiredAtPurchase: false,
      earliestDate: null,
      latestDate: null,
      weekdaysOnly: null,
      windows: null,
    };
  }
  const afterLabel = localDate(
    labelAt,
    ENVIOS_PERROS_PICKUP_MAX_DAYS_AFTER_LABEL,
  );
  const ahead = localDate(now, ENVIOS_PERROS_PICKUP_MAX_DAYS_AHEAD);
  return {
    available: true,
    requiredAtPurchase: rate.pickupRequiredAtPurchase,
    earliestDate: localDate(labelAt, 1),
    latestDate: ahead < afterLabel ? ahead : afterLabel,
    weekdaysOnly: true,
    windows: ENVIOS_PERROS_PICKUP_WINDOWS.map((w) => ({ ...w })),
  };
}

/** Skydropx: availability from the rate; dates/windows unknown until sandbox. */
function skydropxPickupRules(rate: ProviderRate): PickupInfo {
  return {
    available: rate.pickupAvailable,
    requiredAtPurchase: rate.pickupRequiredAtPurchase,
    earliestDate: null,
    latestDate: null,
    weekdaysOnly: null,
    windows: null,
  };
}

export interface PosQuoteOption extends SupportSnapshot {
  optionId: string;
  provider: ShippingProviderCode;
  carrier: string;
  service: string;
  etaDays: number | null;
  costCents: number;
  insuranceCostCents: number | null;
  creditCents: number;
  customerChargeCents: number;
  pickup: PickupInfo;
  recommended: boolean;
  /** Stored with the quote, never returned to the POS. */
  providerRef: ProviderRate['providerRef'];
  validUntil: Date | null;
}

function usable(rate: ProviderRate, now: Date): boolean {
  return (
    Number.isSafeInteger(rate.costCents) &&
    rate.costCents >= 0 &&
    (rate.insuranceCostCents === null ||
      (Number.isSafeInteger(rate.insuranceCostCents) &&
        rate.insuranceCostCents >= 0)) &&
    (rate.etaDays === null ||
      (Number.isInteger(rate.etaDays) && rate.etaDays >= 0)) &&
    (rate.validUntil === null || rate.validUntil.getTime() > now.getTime())
  );
}

const compareText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

const etaRank = (etaDays: number | null): number =>
  etaDays ?? Number.POSITIVE_INFINITY;

/**
 * Carrier support per the policy's `appliesTo.carrier` (as the bot's
 * CARRIER_ONLY quote). Sorted by
 * customer charge, then ETA (unknown last), then carrier, service and
 * provider names, so the order never depends on answer timing.
 */
export function buildPosOptions(
  rates: ReadonlyArray<{ provider: ShippingProviderCode; rate: ProviderRate }>,
  support: PosSupport,
  now: Date,
): PosQuoteOption[] {
  const priced = rates
    .filter(({ rate }) => usable(rate, now))
    .map(({ provider, rate }) => {
      const charge = supportedCharge(support, rate.costCents, 'CARRIER');
      return {
        provider,
        carrier: rate.carrier,
        service: rate.service,
        etaDays: rate.etaDays,
        costCents: charge.costCents,
        insuranceCostCents: rate.insuranceCostCents,
        creditCents: charge.creditCents,
        customerChargeCents: charge.customerChargeCents,
        pickup:
          provider === 'ENVIOS_PERROS'
            ? enviosPerrosPickupRules(rate, now)
            : skydropxPickupRules(rate),
        providerRef: rate.providerRef,
        validUntil: rate.validUntil,
        supportPolicyId: charge.supportPolicyId,
        supportPolicyVersion: charge.supportPolicyVersion,
        supportBreakdown: charge.supportBreakdown,
      };
    });
  priced.sort(
    (a, b) =>
      a.customerChargeCents - b.customerChargeCents ||
      etaRank(a.etaDays) - etaRank(b.etaDays) ||
      compareText(a.carrier, b.carrier) ||
      compareText(a.service, b.service) ||
      compareText(a.provider, b.provider),
  );
  return priced.map((option, index) => ({
    optionId: `opt_${index + 1}`,
    ...option,
    recommended: index === 0,
  }));
}

export interface InsuranceSelection {
  enabled: boolean;
  chargeToCustomer: boolean;
}

/** Q5: insurance is added to the charge only when the customer pays it. */
export function computeSelectionCharge(
  option: { customerChargeCents: number; insuranceCostCents: number | null },
  insurance: InsuranceSelection | null,
): number {
  const insured =
    insurance?.enabled === true &&
    insurance.chargeToCustomer &&
    option.insuranceCostCents !== null;
  return (
    option.customerChargeCents + (insured ? option.insuranceCostCents! : 0)
  );
}

export interface PosQuotePackage {
  /**
   * `NONE` (ENVIOS-02 / ENVIOS-18): an own-route-only quote — no parcel was
   * built (all dimensions 0) and no carrier option exists on it. Like an
   * OVERRIDE it is never re-boxed by the freshness check.
   */
  source: 'BOX' | 'OVERRIDE' | 'NONE';
  boxId: string | null;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  weightGrams: number;
}

export interface PosQuoteBinding {
  lines: PosCreditLine[];
  destination: QuoteDestination;
  declaredValueCents: number | null;
  package: PosQuotePackage;
}

export type QuoteStaleness =
  | 'LINES'
  | 'DESTINATION'
  | 'PACKAGE'
  | 'DECLARED_VALUE';

/** (productId, variantId) summed; quantity AND net price bind the quote. */
function linesKey(lines: readonly PosCreditLine[]): string {
  const summed = new Map<string, [string, string | null, number, number]>();
  for (const line of lines) {
    const key = JSON.stringify([line.productId, line.variantId ?? null]);
    const current = summed.get(key);
    summed.set(key, [
      line.productId,
      line.variantId ?? null,
      (current?.[2] ?? 0) + line.quantity,
      (current?.[3] ?? 0) + line.finalPriceCents,
    ]);
  }
  return JSON.stringify(
    [...summed.entries()]
      .sort(([a], [b]) => compareText(a, b))
      .map(([, v]) => v),
  );
}

const packageKey = (pkg: PosQuotePackage): string =>
  JSON.stringify([
    pkg.source,
    pkg.boxId,
    pkg.lengthCm,
    pkg.widthCm,
    pkg.heightCm,
    pkg.weightGrams,
  ]);

/**
 * Compares the stored binding with the draft as it is now. `package` and
 * `declaredValueCents` are skipped when the caller passes `undefined` (it has
 * no way to know them).
 */
export function findQuoteStaleness(
  stored: PosQuoteBinding,
  current: Omit<PosQuoteBinding, 'declaredValueCents' | 'package'> & {
    declaredValueCents?: number | null;
    package?: PosQuotePackage;
  },
): QuoteStaleness[] {
  const changed: QuoteStaleness[] = [];
  if (linesKey(stored.lines) !== linesKey(current.lines)) changed.push('LINES');
  if (
    destinationKey(stored.destination) !== destinationKey(current.destination)
  ) {
    changed.push('DESTINATION');
  }
  if (
    current.package !== undefined &&
    packageKey(stored.package) !== packageKey(current.package)
  ) {
    changed.push('PACKAGE');
  }
  if (
    current.declaredValueCents !== undefined &&
    stored.declaredValueCents !== current.declaredValueCents
  ) {
    changed.push('DECLARED_VALUE');
  }
  return changed;
}
