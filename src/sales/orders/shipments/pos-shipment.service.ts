/**
 * pos-orders-shipping / T4 (S5, S10; contract §4.1–§4.4, §10.4, §10.5,
 * §11.1 Q4, §11.2, §11.3, §11.6) — buying a carrier label for a POS order,
 * reconciling an uncertain purchase, the label / policy PDFs and the reads.
 *
 * Purchase (`POST /sales/:id/shipments`), in this order:
 *   1. Idempotency replay / conflict / in-flight (no provider call).
 *   2. Preconditions: sale (404), CONFIRMED (409), CARRIER (422), fully paid
 *      (422 ORDER_BALANCE_DUE, owner D2), no active shipment (409
 *      SHIPMENT_ALREADY_ACTIVE, PURCHASING / PURCHASE_UNKNOWN included), a
 *      selection, the provider connected (503).
 *   3. Purchase guard (§11.6): `403 PRODUCTION_PURCHASE_BLOCKED` before any
 *      row or provider call (the adapter re-checks inside `purchase`).
 *   4. Label format, contact emails (§11.2), Carta Porte (never guessed),
 *      insurance from the selection (§11.3; the body only carries provider
 *      data), pickup-at-purchase, the destination address, then the
 *      provider's own field limits (`validatePurchase`: 422
 *      CONTACT_PHONE_INVALID / LABEL_FIELD_INVALID, EP audit 2026-12-02).
 *   5. Price check (Q4): re-quote the selected option; any increase → `409
 *      SHIPPING_COST_CHANGED` unless `acceptCostCents === currentCostCents`;
 *      a decrease buys. The customer charge never changes. L18: after an
 *      option change on the confirmed order the reference is the ORIGINAL
 *      quoted cost (selection at charge time); the locked re-check refuses a
 *      selection changed meanwhile (`409 SHIPPING_SELECTION_CHANGED`).
 *   6. Never buy twice (§4.3): one transaction locks the sale, takes the
 *      `shipment_purchase` slot, re-checks and commits the PURCHASING row;
 *      the provider call runs OUTSIDE any transaction; definite rejection →
 *      FAILED (the order may buy again); timeout / 5xx / network → 202
 *      PURCHASE_UNKNOWN, never retried automatically.
 *   7. After PURCHASED: label (and policy) PDF downloaded and stored
 *      privately; a failed download never fails the purchase
 *      (`labelAvailable: false`, `GET /shipments/:id/label` retries).
 *
 * The sale `deliveryStatus` stays PENDING (tracking is T5).
 *
 * S5 async labels (Log L45, sandbox 2026-12-02): Skydropx may charge and
 * keep generating the label for minutes. A purchase that ends «bought, label
 * pending» (`ProviderLabelPendingError`) is stored as PURCHASE_UNKNOWN (the
 * CHECK needs a tracking number once PURCHASED) with `providerRef.labelPending
 * = true` + `providerWorkflowStatus`, answered 202 with `pendingReason:
 * "LABEL_PENDING"`, still blocks any new purchase, and is resolved by
 * `resolvePendingLabel` (tracking tick) or reconcile (`409
 * SHIPMENT_LABEL_PENDING` while still generating).
 */
import { createHash } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import type { ShippingProviderCode } from '@prisma/client';
import type { ReceiptStoragePort } from '../../../receipts/domain/receipt-storage.port';
import {
  ProductionPurchaseBlockedError,
  PRODUCTION_PURCHASE_BLOCKED,
} from '../../../shipping/pos-quotes/domain/purchase-guard';
import type { PickupInfo } from '../../../shipping/pos-quotes/domain/pos-quote';
import {
  LabelFormatNotSupportedError,
  ProviderDocumentNotAvailableError,
  ProviderLabelPendingError,
  ProviderPurchaseRejectedError,
  ProviderShipmentFailedError,
  ProviderPurchaseUnknownError,
  ProviderQuoteUnavailableError,
  PurchaseRequestInvalidError,
  SHIPPING_LABEL_PURCHASERS,
  type CartaPorte,
  type CartaPorteField,
  type LabelFormat,
  type ProviderPaymentStatus,
  type ProviderRate,
  type PurchasedLabel,
  type PurchaseDraft,
  type PurchaseInsurance,
  type PurchaseParty,
  type ShipmentLookup,
  type ShippingLabelPurchaser,
} from '../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import {
  POS_QUOTE_OPTIONS,
  type PosQuoteOptions,
} from '../../../shipping/pos-quotes/shipping-pos-quotes.module';
import { ShippingProviderError } from '../../../shipping/providers/domain/shipping-provider';
import { shippingHttpError } from '../../../shipping/shipping-http-error';
import {
  EMBEDDED_EVENTS_CAP,
  isActiveShipmentStatus,
  shipmentProviderPaymentStatus,
  isReconcilable,
  LABEL_STATUSES,
  toShipmentView,
  type ShipmentRecord,
  type ShipmentView,
} from './shipment-view';
import {
  SHIPMENT_STORE,
  type LockedPurchaseState,
  type PurchaseFacts,
  type PurchaseSaleRow,
  type ShipmentStore,
  type ShipmentUpdate,
} from './shipment.store';

export const SHIPMENT_CLOCK = Symbol('SHIPMENT_CLOCK');
/** Private storage for label / policy PDFs (the receipts adapter, reused). */
export const SHIPMENT_FILE_STORAGE = Symbol('SHIPMENT_FILE_STORAGE');

const err = shippingHttpError;
const REASON_MIN = 3;
const REASON_MAX = 200;
const TRACKING = /^[A-Za-z0-9-]{3,64}$/;

export interface PurchaseInput {
  labelFormat: LabelFormat;
  cartaPorte?: {
    satProductCode?: string | null;
    satUnitCode?: string | null;
    packageType?: string | null;
  } | null;
  insurance?: {
    commodityId?: number | null;
    commodityDescription?: string | null;
    beneficiary?: 'sender' | 'recipient' | null;
    condition?: 'new' | 'used' | null;
    nationality?: string | null;
  } | null;
  pickup?: { date: string } | null;
  acceptCostCents?: number | null;
}

export interface ReconcileInput {
  resolution?: 'purchased' | 'not_purchased' | null;
  trackingNumber?: string | null;
  reason?: string | null;
}

export interface PurchaseResult {
  status: HttpStatus.CREATED | HttpStatus.ACCEPTED;
  body: ShipmentView;
}

export interface ShipmentFile {
  bytes: Buffer;
  filename: string;
}

/** The stored POS quote option (`PosOrderShippingService.quote`). */
interface StoredOption {
  optionId: string;
  provider: ShippingProviderCode;
  carrier: string;
  service: string;
  costCents: number;
  insuranceCostCents: number | null;
  pickup: PickupInfo;
  providerRef: ProviderRate['providerRef'];
}

interface StoredPackage {
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  weightGrams: number;
}

const trimmed = (value: string | null | undefined): string | null =>
  value?.trim() || null;

const normalize = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/**
 * T4 verify D3 — provider strings (tracking, policy number) end up in a
 * `Content-Disposition` header: only `[A-Za-z0-9_-]` survive (quotes,
 * CR/LF, spaces, slashes are dropped); empty → `sin-numero`.
 */
export function safeNamePart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'sin-numero';
}

/** Error name (+ the safe-download reason, D1) for logs; never a URL. */
function failureName(error: unknown): string {
  const name = (error as Error | null)?.name ?? 'error';
  const reason = (error as { reason?: unknown } | null)?.reason;
  return typeof reason === 'string' ? `${name}:${reason}` : name;
}

const PROVIDER_NAMES: Record<ShippingProviderCode, string> = {
  SKYDROPX: 'Skydropx',
  ENVIOS_PERROS: 'Envíos Perros',
};

/** Providers whose uncertain purchases can be looked up automatically. */
const AUTO_RESOLVABLE: ReadonlySet<ShippingProviderCode> = new Set([
  'SKYDROPX',
]);

type ProviderRefJson = Record<string, string | number | boolean | null>;

/** The stored provider ref as an object (`{}` when absent / not an object). */
function refObject(providerRef: unknown): ProviderRefJson {
  return typeof providerRef === 'object' &&
    providerRef !== null &&
    !Array.isArray(providerRef)
    ? (providerRef as ProviderRefJson)
    : {};
}

/** S5 (L45) — merge the label-pending markers into the stored provider ref. */
function withLabelPending(
  providerRef: unknown,
  workflowStatus: string | null,
): ProviderRefJson {
  return {
    ...refObject(providerRef),
    labelPending: true,
    providerWorkflowStatus: workflowStatus,
  };
}

/**
 * FE (2026-12-02) — merge `providerPaymentStatus` (`paid` | `refunded` |
 * null, see `toProviderPaymentStatus`) into the stored provider ref; the
 * view exposes it as `failure.providerPaymentStatus`.
 */
function withProviderPaymentStatus(
  providerRef: unknown,
  status: ProviderPaymentStatus | null | undefined,
): ProviderRefJson {
  return { ...refObject(providerRef), providerPaymentStatus: status ?? null };
}

/** Outcome of one automatic resolution attempt (`resolvePendingLabel`). */
export type PendingLabelOutcome =
  | 'purchased'
  | 'failed'
  | 'pending'
  | 'unknown'
  | 'skipped';

/** Outcome of one refund follow-up attempt (`checkProviderRefund`). */
export type RefundCheckOutcome = 'refunded' | 'paid' | 'unknown' | 'skipped';

function saleNotFound() {
  return err(HttpStatus.NOT_FOUND, 'SALE_NOT_FOUND', 'Sale not found');
}

function shipmentNotFound() {
  return err(HttpStatus.NOT_FOUND, 'SHIPMENT_NOT_FOUND', 'Shipment not found');
}

export function purchaseRequestHash(
  saleId: string,
  input: PurchaseInput,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        saleId,
        labelFormat: input.labelFormat,
        cartaPorte: input.cartaPorte ?? null,
        insurance: input.insurance ?? null,
        pickup: input.pickup ?? null,
        acceptCostCents: input.acceptCostCents ?? null,
      }),
    )
    .digest('hex');
}

/**
 * Q4 / L18 / T6 (L19-1) — what the purchase price check compares with.
 * Without an option change: the selected option (shipping, plus its
 * insurance when insured). After an option change on the confirmed order:
 * the ORIGINAL selection's shipping, and its insurance when it was insured
 * (else the new option's quoted insurance when the store now insures).
 * Audit rows written before the split carry only a total: `legacyTotal`
 * keeps the old single comparison for them.
 */
export function priceReference(
  facts: Pick<PurchaseFacts, 'originalQuotedCostCents' | 'originalSelection'>,
  option: { costCents: number; insuranceCostCents: number | null },
  insured: boolean,
): {
  shippingCents: number;
  insuranceCents: number | null;
  legacyTotal: boolean;
} {
  const original = facts.originalSelection ?? null;
  if (original && original.costCents !== null) {
    return {
      shippingCents: original.costCents,
      insuranceCents: insured
        ? original.insured && original.insuranceCostCents !== null
          ? original.insuranceCostCents
          : (option.insuranceCostCents ?? 0)
        : null,
      legacyTotal: false,
    };
  }
  if (facts.originalQuotedCostCents !== null) {
    return {
      shippingCents: facts.originalQuotedCostCents,
      insuranceCents: null,
      legacyTotal: true,
    };
  }
  return {
    shippingCents: option.costCents,
    insuranceCents: insured ? (option.insuranceCostCents ?? 0) : null,
    legacyTotal: false,
  };
}

/** §10.5 preconditions, shared by the read pass and the locked re-check. */
function assertPurchasable(
  sale: PurchaseSaleRow | null,
  active: ShipmentRecord | null,
): PurchaseSaleRow {
  if (!sale) throw saleNotFound();
  if (sale.status !== 'CONFIRMED') {
    throw err(
      HttpStatus.CONFLICT,
      'SALE_NOT_CONFIRMED',
      'Only a confirmed order can buy a label',
      { status: sale.status },
    );
  }
  if (sale.deliveryMethod !== 'CARRIER') {
    throw err(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'ORDER_NOT_CARRIER',
      'Only a carrier order can buy a label',
      { deliveryMethod: sale.deliveryMethod },
    );
  }
  if (sale.openDebtCents > 0) {
    throw err(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'ORDER_BALANCE_DUE',
      'Collect the whole balance before buying the label',
      { openDebtCents: sale.openDebtCents },
    );
  }
  if (active && isActiveShipmentStatus(active.status)) {
    throw err(
      HttpStatus.CONFLICT,
      'SHIPMENT_ALREADY_ACTIVE',
      'The order already has an active shipment',
      { shipmentId: active.id, status: active.status },
    );
  }
  if (!sale.shippingQuoteRecordId || !sale.selectedShippingOptionId) {
    throw err(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'SHIPPING_SELECTION_REQUIRED',
      'The order has no selected shipping option',
    );
  }
  return sale;
}

function rejectionHttp(
  provider: ShippingProviderCode,
  error: ProviderPurchaseRejectedError,
  shipmentId: string,
) {
  switch (error.code) {
    case 'PROVIDER_INSUFFICIENT_BALANCE':
      return err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'PROVIDER_INSUFFICIENT_BALANCE',
        'The provider balance is not enough to buy this label',
        { provider, message: error.details.message ?? null, shipmentId },
      );
    case 'PROVIDER_VALIDATION':
      return err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'PROVIDER_VALIDATION',
        'The provider refused the label data',
        {
          provider,
          fields: error.details.fields ?? {},
          message: error.details.message ?? null,
          shipmentId,
        },
      );
    case 'INSURANCE_RFC_REQUIRED':
      return err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'INSURANCE_RFC_REQUIRED',
        'The insurance beneficiary needs a real RFC',
        { beneficiary: error.details.beneficiary ?? 'sender', shipmentId },
      );
    case 'PROVIDER_AUTH_FAILED':
      return err(
        HttpStatus.SERVICE_UNAVAILABLE,
        'PROVIDER_AUTH_FAILED',
        'The provider refused the credentials',
        { provider, shipmentId },
      );
    default:
      return err(
        HttpStatus.BAD_GATEWAY,
        'PROVIDER_ERROR',
        'The provider refused the label; nothing was bought',
        { provider, message: error.details.message ?? null, shipmentId },
      );
  }
}

function blockedHttp(error: ProductionPurchaseBlockedError) {
  return err(
    HttpStatus.FORBIDDEN,
    PRODUCTION_PURCHASE_BLOCKED,
    'Buying with a production provider account is blocked outside production',
    { provider: error.provider, environment: error.environment },
  );
}

@Injectable()
export class PosShipmentService {
  private readonly logger = new Logger(PosShipmentService.name);

  constructor(
    @Inject(SHIPMENT_STORE) private readonly store: ShipmentStore,
    @Inject(SHIPPING_LABEL_PURCHASERS)
    private readonly purchasers: ShippingLabelPurchaser[],
    @Inject(POS_QUOTE_OPTIONS) private readonly options: PosQuoteOptions,
    @Inject(SHIPMENT_FILE_STORAGE)
    private readonly files: ReceiptStoragePort,
    @Inject(SHIPMENT_CLOCK) private readonly clock: () => Date,
  ) {}

  // ── POST /sales/:id/shipments ─────────────────────────────────────────

  async purchase(
    saleId: string,
    userId: string,
    input: PurchaseInput,
    idempotencyKey: string,
  ): Promise<PurchaseResult> {
    const requestHash = purchaseRequestHash(saleId, input);
    const prior = await this.store.lookupIdempotency(
      idempotencyKey,
      requestHash,
    );
    if (prior.kind !== 'none') return this.priorOutcome(prior);

    const facts = await this.store.loadPurchaseFacts(saleId);
    if (!facts) throw saleNotFound();
    const sale = assertPurchasable(
      facts.sale,
      await this.store.findActiveShipment(saleId),
    );
    const option = this.selectedOption(facts, sale);
    const provider = this.purchaserFor(option.provider);
    this.assertGuard(provider);

    if (!provider.labelFormats.purchase.includes(input.labelFormat)) {
      throw this.formatNotSupported(
        provider.provider,
        provider.labelFormats.purchase,
      );
    }
    const origin = facts.origin;
    if (!origin) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'SHIPPING_ORIGIN_NOT_CONFIGURED',
        'The sucursal has no shipping origin',
      );
    }
    const senderEmail = trimmed(origin.contactEmail);
    if (!senderEmail) throw this.contactEmailRequired('sender');
    const recipientEmail = trimmed(facts.customer?.email) ?? senderEmail;

    const cartaPorte = this.cartaPorte(provider, facts, input);
    const insured = sale.shippingInsuranceChargedToCustomer !== null;
    const insurance = insured
      ? this.insurance(provider, facts, option, input)
      : null;
    this.assertPickup(provider, option, input);
    const destination = this.destination(facts, recipientEmail);
    const senderParty: PurchaseParty = {
      company: facts.tenantName || trimmed(origin.contactName) || 'Tienda',
      name: trimmed(origin.contactName) || facts.tenantName || 'Tienda',
      phone: origin.contactPhone,
      email: senderEmail,
      street: origin.addressLine1,
      exteriorNumber: 'S/N',
      interiorNumber: trimmed(origin.addressLine2),
      neighborhood: origin.neighborhood,
      municipality: origin.municipality,
      state: origin.state,
      postalCode: origin.postalCode,
      references: null,
      rfc: trimmed(origin.rfc),
    };
    const pkg = facts.quote!.package as StoredPackage;
    const parcel = {
      weightG: pkg.weightGrams,
      lengthCm: pkg.lengthCm,
      widthCm: pkg.widthCm,
      heightCm: pkg.heightCm,
    };
    // EP audit (2026-12-02) — provider field limits (phone, street, numbers,
    // colonia…) BEFORE the price check, the PURCHASING row and the label
    // call: our own data, so nothing is written or bought.
    const draft: PurchaseDraft = {
      tenantId: this.store.tenantId(),
      rateRef: option.providerRef,
      carrier: option.carrier,
      service: option.service,
      origin: senderParty,
      destination,
      parcel,
      contentDescription: facts.itemNames[0] ?? 'Mercancía',
      labelFormat: input.labelFormat,
      cartaPorte,
      insurance,
    };
    this.validateDraft(provider, draft);

    // Q4 — the price is re-checked right before buying.
    const current = await this.requote(provider, option, {
      tenantId: this.store.tenantId(),
      origin: {
        postalCode: origin.postalCode,
        state: origin.state,
        municipality: origin.municipality,
        neighborhood: origin.neighborhood,
        addressLine1: origin.addressLine1,
        addressLine2: origin.addressLine2,
        contactPhone: origin.contactPhone,
      },
      destination: {
        postalCode: destination.postalCode,
        state: destination.state,
        municipality: destination.municipality,
        neighborhood: destination.neighborhood,
      },
      parcel,
      declaredValueCents: facts.quote!.declaredValueCents,
    });
    // Verify D1 — the label is bought with the RE-QUOTED reference (its
    // colonia / option may differ): validate that one too, still before any
    // write.
    this.validateDraft(provider, { ...draft, rateRef: current.providerRef });
    if (insured && current.insuranceCostCents === null) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'INSURANCE_NOT_AVAILABLE',
        'The provider no longer prices insurance for this option',
        { provider: provider.provider },
      );
    }
    const reference = priceReference(facts, option, insured);
    const quotedCostCents =
      reference.shippingCents + (reference.insuranceCents ?? 0);
    const currentInsurance = insured ? (current.insuranceCostCents ?? 0) : null;
    const currentCostCents = current.costCents + (currentInsurance ?? 0);
    // T6 (L19-1) — each part against its own reference: a shipping increase
    // hidden by dropped store-paid insurance (or the reverse) still asks.
    const increased = reference.legacyTotal
      ? currentCostCents > quotedCostCents
      : current.costCents > reference.shippingCents ||
        (currentInsurance !== null &&
          currentInsurance > (reference.insuranceCents ?? 0));
    if (increased && input.acceptCostCents !== currentCostCents) {
      throw err(
        HttpStatus.CONFLICT,
        'SHIPPING_COST_CHANGED',
        'The label costs more than quoted; confirm the new cost to buy it',
        {
          quotedCostCents,
          currentCostCents,
          shipping: {
            quotedCents: reference.shippingCents,
            currentCents: current.costCents,
          },
          insurance:
            currentInsurance === null
              ? null
              : {
                  quotedCents: reference.insuranceCents ?? 0,
                  currentCents: currentInsurance,
                },
        },
      );
    }

    const begun = await this.store.beginPurchase(
      saleId,
      idempotencyKey,
      requestHash,
      (state: LockedPurchaseState) => {
        const locked = assertPurchasable(state.sale, state.active);
        // L18 — the option may change on a confirmed order: never buy a
        // selection other than the one priced above.
        if (
          locked.shippingQuoteRecordId !== sale.shippingQuoteRecordId ||
          locked.selectedShippingOptionId !== sale.selectedShippingOptionId ||
          locked.shippingInsuranceChargedToCustomer !==
            sale.shippingInsuranceChargedToCustomer
        ) {
          throw err(
            HttpStatus.CONFLICT,
            'SHIPPING_SELECTION_CHANGED',
            'The shipping option changed meanwhile; review it and buy again',
          );
        }
      },
      {
        provider: provider.provider,
        carrier: option.carrier,
        service: option.service,
        quotedCostCents,
        declaredValueCents: insurance?.declaredValueCents ?? null,
        labelFormat: input.labelFormat,
        cartaPorte,
        package: pkg,
        insurance: insurance
          ? {
              commodityId: insurance.commodityId,
              commodityDescription: insurance.commodityDescription,
              beneficiary: insurance.beneficiary,
              condition: insurance.condition,
              nationality: insurance.nationality,
            }
          : null,
        providerRef: current.providerRef,
        createdByUserId: userId,
      },
    );
    if (begun.kind !== 'started') return this.priorOutcome(begun);
    const { shipment, token } = begun;

    // OUTSIDE any transaction: the PURCHASING row is already committed.
    let label: PurchasedLabel;
    try {
      label = await provider.purchase({
        ...draft,
        reference: shipment.id,
        rateRef: current.providerRef,
      });
    } catch (error) {
      return this.recordFailure(shipment, token, provider.provider, error);
    }

    // T4 verify D2 — money was spent: the provider ids reach the log BEFORE
    // any DB write, so a failing write can still be reconciled by hand.
    this.logger.log(
      `Label purchase ${shipment.id} bought (${provider.provider}): provider shipment ${label.providerShipmentId ?? '-'}, tracking ${label.trackingNumber}`,
    );
    let purchased: ShipmentRecord | null;
    try {
      purchased = await this.store.finishPurchase(
        shipment.id,
        token,
        {
          status: 'PURCHASED',
          providerShipmentId: label.providerShipmentId,
          trackingNumber: label.trackingNumber,
          trackingUrl: label.trackingUrl,
          costCents: label.costCents ?? current.costCents,
          insuranceCostCents: insured
            ? (label.insuranceCostCents ?? current.insuranceCostCents)
            : null,
          policyNumber: insured ? label.policyNumber : null,
          purchasedAt: this.clock(),
        },
        {
          status: 'PURCHASED',
          description: 'Guía generada',
          occurredAt: this.clock(),
          source: 'SYSTEM',
        },
        'SUCCEEDED',
      );
    } catch (error) {
      this.logger.error(
        `Label purchase ${shipment.id} was BOUGHT (${provider.provider}: provider shipment ${label.providerShipmentId ?? '-'}, tracking ${label.trackingNumber}) but recording it failed (${(error as Error)?.name ?? 'error'}); reconcile it with this tracking number`,
      );
      throw error;
    }
    if (!purchased) {
      return this.lateOutcome(shipment.id, provider.provider, {
        status: 'PURCHASED',
        providerShipmentId: label.providerShipmentId,
        trackingNumber: label.trackingNumber,
      });
    }
    await this.storeDocuments(purchased, provider);
    return {
      status: HttpStatus.CREATED,
      body: await this.view(shipment.id, EMBEDDED_EVENTS_CAP),
    };
  }

  // ── POST /shipments/:id/reconcile ─────────────────────────────────────

  async reconcile(
    shipmentId: string,
    userId: string,
    input: ReconcileInput,
  ): Promise<ShipmentView> {
    const shipment = await this.store.findShipment(shipmentId);
    if (!shipment) throw shipmentNotFound();
    if (!isReconcilable(shipment, this.clock())) {
      throw err(
        HttpStatus.CONFLICT,
        'SHIPMENT_NOT_UNKNOWN',
        'Only an uncertain purchase can be reconciled',
        { status: shipment.status },
      );
    }
    const now = this.clock();
    let update: ShipmentUpdate;
    let description: string;
    if (!input.resolution) {
      const provider = this.purchasers.find(
        (p) => p.provider === shipment.provider,
      );
      const found = provider
        ? await provider.findPurchase(this.lookupOf(shipment)).catch(() => ({
            kind: 'unknown' as const,
          }))
        : ({ kind: 'unknown' } as const);
      if (found.kind === 'unknown') {
        throw err(
          HttpStatus.CONFLICT,
          'RECONCILE_RESOLUTION_REQUIRED',
          'The provider cannot tell whether the label was bought; resolve it manually',
          { provider: shipment.provider },
        );
      }
      if (found.kind === 'label_pending') {
        // S5 (L45) — bought and charged, label not ready: nothing to
        // resolve yet (the tracking tick resolves it automatically).
        await this.markLabelPending(shipment, found.workflowStatus);
        throw err(
          HttpStatus.CONFLICT,
          'SHIPMENT_LABEL_PENDING',
          'The provider is still generating the label; it was bought, do not buy it again',
          {
            providerShipmentId: found.providerShipmentId,
            workflowStatus: found.workflowStatus,
          },
        );
      }
      update =
        found.kind === 'purchased'
          ? {
              ...this.purchasedUpdate(found.label, shipment, now),
              reconcileResolution: 'provider_found',
            }
          : {
              status: 'FAILED',
              failureCode: 'RECONCILED_NOT_PURCHASED',
              failureMessage: found.message ?? null,
              reconcileResolution: 'provider_absent',
              providerRef: withProviderPaymentStatus(
                shipment.providerRef,
                found.providerPaymentStatus,
              ),
            };
      description =
        found.kind === 'purchased'
          ? 'Guía confirmada con el proveedor'
          : 'El proveedor confirmó que no se generó la guía';
    } else {
      const reason = this.requireReason(input.reason);
      if (input.resolution === 'purchased') {
        const tracking = input.trackingNumber?.trim() ?? '';
        if (!TRACKING.test(tracking)) {
          throw err(
            HttpStatus.UNPROCESSABLE_ENTITY,
            'TRACKING_NUMBER_REQUIRED',
            'A tracking number (3–64 letters, digits or dashes) is required',
          );
        }
        update = {
          status: 'PURCHASED',
          trackingNumber: tracking,
          providerShipmentId:
            shipment.providerShipmentId ??
            (shipment.provider === 'ENVIOS_PERROS' ? tracking : null),
          purchasedAt: now,
          reconcileResolution: 'purchased',
          reconcileReason: reason,
        };
        description = 'Guía conciliada manualmente';
      } else {
        update = {
          status: 'FAILED',
          failureCode: 'RECONCILED_NOT_PURCHASED',
          reconcileResolution: 'not_purchased',
          reconcileReason: reason,
        };
        description = 'Conciliada: la guía no se generó';
      }
    }
    const resolved = await this.store.resolveShipment(
      shipmentId,
      shipment.status,
      { ...update, reconciledByUserId: userId, reconciledAt: now },
      {
        status: update.status!,
        description,
        occurredAt: now,
        source: 'SYSTEM',
      },
    );
    if (!resolved) {
      const latest = await this.store.findShipment(shipmentId);
      throw err(
        HttpStatus.CONFLICT,
        'SHIPMENT_NOT_UNKNOWN',
        'The shipment changed meanwhile',
        { status: latest?.status ?? null },
      );
    }
    this.logger.log(
      `Shipment ${shipmentId} reconciled as ${update.reconcileResolution} by ${userId}`,
    );
    if (resolved.status === 'PURCHASED') {
      const provider = this.purchasers.find(
        (p) => p.provider === resolved.provider,
      );
      if (provider) await this.storeDocuments(resolved, provider);
    }
    return this.view(shipmentId, null);
  }

  // ── S5 (L45) — automatic resolution of uncertain purchases ────────────

  /**
   * One attempt to settle an uncertain purchase from the provider (the
   * tracking tick calls it for claimed Skydropx shipments, in the shipment's
   * tenant). Never buys. Same semantics as an empty-body reconcile, done by
   * the system:
   *   - label ready → PURCHASED (`provider_found`, real cost, label stored,
   *     slot SUCCEEDED, SYSTEM event «Guía generada por Skydropx»);
   *   - definite failure → FAILED (`provider_absent`, slot FAILED);
   *   - label pending → left as is (markers refreshed);
   *   - unknown / lookup error → left as is.
   * Compare-and-set on the status read here: a shipment reconciled
   * meanwhile is never overwritten (`skipped`).
   */
  async resolvePendingLabel(shipmentId: string): Promise<PendingLabelOutcome> {
    const shipment = await this.store.findShipment(shipmentId);
    const now = this.clock();
    if (
      !shipment ||
      !AUTO_RESOLVABLE.has(shipment.provider) ||
      !shipment.providerShipmentId ||
      !isReconcilable(shipment, now)
    ) {
      return 'skipped';
    }
    const provider = this.purchasers.find(
      (p) => p.provider === shipment.provider,
    );
    if (!provider) return 'skipped';
    // The compare-and-set reference is the status read BEFORE the call.
    const expected = shipment.status;
    let found: Awaited<ReturnType<ShippingLabelPurchaser['findPurchase']>>;
    try {
      found = await provider.findPurchase(this.lookupOf(shipment));
    } catch (error) {
      this.logger.warn(
        `Pending label ${shipmentId}: provider lookup failed (${failureName(error)})`,
      );
      return 'unknown';
    }
    if (found.kind === 'unknown') return 'unknown';
    if (found.kind === 'label_pending') {
      await this.markLabelPending(shipment, found.workflowStatus);
      return 'pending';
    }
    const name = PROVIDER_NAMES[shipment.provider];
    const update: ShipmentUpdate =
      found.kind === 'purchased'
        ? {
            ...this.purchasedUpdate(found.label, shipment, now),
            reconcileResolution: 'provider_found',
            reconciledByUserId: null,
            reconciledAt: now,
          }
        : {
            status: 'FAILED',
            failureCode: 'RECONCILED_NOT_PURCHASED',
            failureMessage: found.message ?? null,
            reconcileResolution: 'provider_absent',
            reconciledByUserId: null,
            reconciledAt: now,
            // FE — `paid` = charged, refund pending (follow-up re-checks).
            providerRef: withProviderPaymentStatus(
              shipment.providerRef,
              found.providerPaymentStatus,
            ),
          };
    const resolved = await this.store.resolveShipment(
      shipmentId,
      expected,
      update,
      {
        status: update.status!,
        description:
          found.kind === 'purchased'
            ? `Guía generada por ${name}`
            : `${name} no generó la guía`,
        occurredAt: now,
        source: 'SYSTEM',
      },
    );
    if (!resolved) return 'skipped';
    this.logger.log(
      `Pending label ${shipmentId} resolved automatically as ${update.status} (${shipment.provider} shipment ${shipment.providerShipmentId}${found.kind === 'purchased' ? `, tracking ${found.label.trackingNumber}` : ''})`,
    );
    if (resolved.status === 'PURCHASED') {
      await this.storeDocuments(resolved, provider);
      return 'purchased';
    }
    return 'failed';
  }

  /**
   * FE (2026-12-02) — refund follow-up of a FAILED Skydropx shipment whose
   * provider still reported `payment_status: paid` (charged, refund
   * pending). The tracking tick calls it for claimed candidates (every ~10
   * min, last 7 days). Never buys, never changes the shipment status nor the
   * idempotency slot: once the provider reports `refunded`, only
   * `providerRef.providerPaymentStatus` flips (compare-and-set on FAILED) and
   * a SYSTEM event «Skydropx reembolsó el cobro» is added. Still paid /
   * anything else → nothing written (asked again later).
   */
  async checkProviderRefund(shipmentId: string): Promise<RefundCheckOutcome> {
    const shipment = await this.store.findShipment(shipmentId);
    if (
      !shipment ||
      shipment.status !== 'FAILED' ||
      !AUTO_RESOLVABLE.has(shipment.provider) ||
      !shipment.providerShipmentId ||
      shipmentProviderPaymentStatus(shipment) !== 'paid'
    ) {
      return 'skipped';
    }
    const provider = this.purchasers.find(
      (p) => p.provider === shipment.provider,
    );
    if (!provider) return 'skipped';
    let found: Awaited<ReturnType<ShippingLabelPurchaser['findPurchase']>>;
    try {
      found = await provider.findPurchase(this.lookupOf(shipment));
    } catch (error) {
      this.logger.warn(
        `Refund check ${shipmentId}: provider lookup failed (${failureName(error)})`,
      );
      return 'unknown';
    }
    if (found.kind !== 'not_purchased') return 'unknown';
    if (found.providerPaymentStatus === 'paid') return 'paid';
    if (found.providerPaymentStatus !== 'refunded') return 'unknown';
    const name = PROVIDER_NAMES[shipment.provider];
    const updated = await this.store.resolveShipment(
      shipmentId,
      'FAILED',
      // No `status`: the store leaves the idempotency slot untouched.
      {
        providerRef: withProviderPaymentStatus(
          shipment.providerRef,
          'refunded',
        ),
      },
      {
        status: 'FAILED',
        description: `${name} reembolsó el cobro`,
        occurredAt: this.clock(),
        source: 'SYSTEM',
      },
    );
    if (!updated) return 'skipped';
    this.logger.log(
      `Refund check ${shipmentId}: ${shipment.provider} shipment ${shipment.providerShipmentId} refunded`,
    );
    return 'refunded';
  }

  // ── reads ─────────────────────────────────────────────────────────────

  async listForSale(saleId: string): Promise<{ shipments: ShipmentView[] }> {
    if (!(await this.store.saleExists(saleId))) throw saleNotFound();
    const rows = await this.store.listShipments(saleId, EMBEDDED_EVENTS_CAP);
    const now = this.clock();
    return {
      shipments: rows.map(({ record, events, pickupOption }) =>
        toShipmentView(record, events, {
          option: pickupOption ?? null,
          now,
        }),
      ),
    };
  }

  async get(shipmentId: string): Promise<ShipmentView> {
    return this.view(shipmentId, null);
  }

  // ── GET /shipments/:id/label · /insurance-policy ──────────────────────

  async label(
    shipmentId: string,
    requested: LabelFormat | null,
  ): Promise<ShipmentFile> {
    const shipment = await this.store.findShipment(shipmentId);
    if (!shipment) throw shipmentNotFound();
    if (!LABEL_STATUSES.has(shipment.status) || !shipment.trackingNumber) {
      throw this.labelNotAvailable();
    }
    const format = requested ?? (shipment.labelFormat as LabelFormat);
    const filename = `guia-${safeNamePart(shipment.trackingNumber)}-${format}.pdf`;
    const primary = format === shipment.labelFormat;
    if (primary && shipment.labelStorageKey) {
      const stored = await this.readStored(shipment.labelStorageKey);
      if (stored) return { bytes: stored, filename };
    }
    const provider = this.purchaserFor(shipment.provider);
    let bytes: Buffer;
    try {
      bytes = await provider.downloadLabel(this.lookupOf(shipment), format);
    } catch (error) {
      if (error instanceof LabelFormatNotSupportedError) {
        throw this.formatNotSupported(shipment.provider, error.supported);
      }
      if (error instanceof ProviderDocumentNotAvailableError) {
        throw this.labelNotAvailable();
      }
      this.logger.warn(
        `Label download of shipment ${shipmentId} failed: ${failureName(error)}`,
      );
      throw err(
        HttpStatus.BAD_GATEWAY,
        'PROVIDER_ERROR',
        'The provider did not return the label; try again',
        { provider: shipment.provider },
      );
    }
    if (primary) {
      const key = this.labelKey(shipment, format);
      if (await this.putPdf(key, bytes)) {
        await this.store.updateShipment(shipmentId, { labelStorageKey: key });
      }
    }
    return { bytes, filename };
  }

  async policy(shipmentId: string): Promise<ShipmentFile> {
    const shipment = await this.store.findShipment(shipmentId);
    if (!shipment) throw shipmentNotFound();
    const notAvailable = () =>
      err(
        HttpStatus.NOT_FOUND,
        'POLICY_NOT_AVAILABLE',
        'No insurance policy for this shipment',
      );
    if (!shipment.policyNumber || !LABEL_STATUSES.has(shipment.status)) {
      throw notAvailable();
    }
    const filename = `poliza-${safeNamePart(shipment.policyNumber)}.pdf`;
    if (shipment.policyStorageKey) {
      const stored = await this.readStored(shipment.policyStorageKey);
      if (stored) return { bytes: stored, filename };
    }
    const provider = this.purchasers.find(
      (p) => p.provider === shipment.provider,
    );
    if (!provider?.downloadPolicy) throw notAvailable();
    let bytes: Buffer;
    try {
      bytes = await provider.downloadPolicy(this.lookupOf(shipment));
    } catch (error) {
      if (error instanceof ProviderDocumentNotAvailableError)
        throw notAvailable();
      throw err(
        HttpStatus.BAD_GATEWAY,
        'PROVIDER_ERROR',
        'The provider did not return the policy; try again',
        { provider: shipment.provider },
      );
    }
    const key = this.policyKey(shipment);
    if (await this.putPdf(key, bytes)) {
      await this.store.updateShipment(shipmentId, { policyStorageKey: key });
    }
    return { bytes, filename };
  }

  // ── helpers ───────────────────────────────────────────────────────────

  private async priorOutcome(
    prior:
      | { kind: 'replay'; shipmentId: string }
      | { kind: 'conflict' }
      | { kind: 'in_flight' },
  ): Promise<PurchaseResult> {
    if (prior.kind === 'conflict') {
      throw err(
        HttpStatus.CONFLICT,
        'IDEMPOTENCY_KEY_CONFLICT',
        'This Idempotency-Key was used with a different request',
      );
    }
    if (prior.kind === 'in_flight') {
      throw err(
        HttpStatus.CONFLICT,
        'IDEMPOTENCY_KEY_IN_FLIGHT',
        'A purchase with this Idempotency-Key is still in progress',
      );
    }
    // Replay: the shipment as it is NOW (it may have been reconciled).
    const body = await this.view(prior.shipmentId, EMBEDDED_EVENTS_CAP);
    const uncertain =
      body.status === 'PURCHASE_UNKNOWN' || body.status === 'PURCHASING';
    return {
      status: uncertain ? HttpStatus.ACCEPTED : HttpStatus.CREATED,
      body,
    };
  }

  private async recordFailure(
    shipment: ShipmentRecord,
    token: string,
    provider: ShippingProviderCode,
    error: unknown,
  ): Promise<PurchaseResult> {
    if (
      error instanceof ProviderPurchaseRejectedError ||
      error instanceof ProductionPurchaseBlockedError
    ) {
      const code =
        error instanceof ProductionPurchaseBlockedError
          ? PRODUCTION_PURCHASE_BLOCKED
          : error.code;
      const message =
        error instanceof ProviderPurchaseRejectedError
          ? (error.details.message ?? null)
          : null;
      // L51 — the provider created the shipment and then failed: it may
      // have charged. Keep its id + payment state on the FAILED shipment
      // (a `paid` one is picked up by the refund follow-up). The slot still
      // settles FAILED: the order may buy again.
      const created =
        error instanceof ProviderShipmentFailedError ? error : null;
      const failed = await this.store.finishPurchase(
        shipment.id,
        token,
        created
          ? {
              status: 'FAILED',
              failureCode: code,
              failureMessage: message,
              providerShipmentId: created.providerShipmentId,
              providerRef: withProviderPaymentStatus(
                shipment.providerRef,
                created.providerPaymentStatus,
              ),
            }
          : { status: 'FAILED', failureCode: code, failureMessage: message },
        null,
        'FAILED',
      );
      if (!failed) {
        await this.lateOutcome(shipment.id, provider, {
          status: 'FAILED',
          providerShipmentId: created?.providerShipmentId ?? null,
          trackingNumber: null,
        });
      }
      this.logger.warn(`Label purchase ${shipment.id} rejected: ${code}`);
      throw error instanceof ProductionPurchaseBlockedError
        ? blockedHttp(error)
        : rejectionHttp(provider, error, shipment.id);
    }
    // Uncertain (or an unexpected failure): it MAY have been bought. Never
    // retried automatically; a manager reconciles it.
    const providerShipmentId =
      error instanceof ProviderPurchaseUnknownError
        ? error.providerShipmentId
        : null;
    // S5 (L45) — bought and charged, label still being generated: stored
    // as PURCHASE_UNKNOWN (blocks any new purchase) with the markers.
    const labelPending = error instanceof ProviderLabelPendingError;
    if (labelPending) {
      this.logger.warn(
        `Label purchase ${shipment.id} BOUGHT, label pending (${provider} shipment ${providerShipmentId ?? '-'}, workflow ${error.workflowStatus ?? '-'}); resolved by the tracking tick`,
      );
    } else {
      this.logger.error(
        `Label purchase ${shipment.id} outcome UNKNOWN (${(error as Error)?.name ?? 'error'})`,
      );
    }
    const unknown = await this.store.finishPurchase(
      shipment.id,
      token,
      labelPending
        ? {
            status: 'PURCHASE_UNKNOWN',
            providerShipmentId,
            providerRef: withLabelPending(
              shipment.providerRef,
              error.workflowStatus,
            ),
          }
        : { status: 'PURCHASE_UNKNOWN', providerShipmentId },
      {
        status: 'PURCHASE_UNKNOWN',
        description: labelPending
          ? `Generando guía en ${PROVIDER_NAMES[provider]} (ya pagada)`
          : 'No se pudo confirmar si la guía se generó',
        occurredAt: this.clock(),
        source: 'SYSTEM',
      },
      'SUCCEEDED',
    );
    if (!unknown) {
      return this.lateOutcome(shipment.id, provider, {
        status: 'PURCHASE_UNKNOWN',
        providerShipmentId,
        trackingNumber: null,
      });
    }
    return {
      status: HttpStatus.ACCEPTED,
      body: await this.view(shipment.id, EMBEDDED_EVENTS_CAP),
    };
  }

  /**
   * T4 verify D2 — the provider answered after the shipment left PURCHASING
   * (a manager reconciled it): the reconcile decision stands. The answer is
   * logged at error level with the provider ids and kept as a SYSTEM event
   * so a person can compare it with the provider panel. The response is the
   * shipment as it is now.
   */
  private async lateOutcome(
    shipmentId: string,
    provider: ShippingProviderCode,
    answer: {
      status: 'PURCHASED' | 'FAILED' | 'PURCHASE_UNKNOWN';
      providerShipmentId: string | null;
      trackingNumber: string | null;
    },
  ): Promise<PurchaseResult> {
    this.logger.error(
      `Label purchase ${shipmentId}: late ${provider} answer ${answer.status} (provider shipment ${answer.providerShipmentId ?? '-'}, tracking ${answer.trackingNumber ?? '-'}) after the shipment was resolved; NOT applied, check the provider panel`,
    );
    const description =
      answer.status === 'PURCHASED'
        ? `Respuesta tardía del proveedor: guía ${answer.trackingNumber} generada (no aplicada; revisar)`
        : answer.status === 'FAILED'
          ? 'Respuesta tardía del proveedor: rechazada (no aplicada)'
          : `Respuesta tardía del proveedor: sin confirmar${answer.providerShipmentId ? ` (envío ${answer.providerShipmentId})` : ''} (no aplicada)`;
    try {
      await this.store.addEvent(shipmentId, {
        status: answer.status,
        description,
        occurredAt: this.clock(),
        source: 'SYSTEM',
      });
    } catch (error) {
      this.logger.error(
        `Late answer event of shipment ${shipmentId} not stored: ${(error as Error)?.name ?? 'error'}`,
      );
    }
    const body = await this.view(shipmentId, EMBEDDED_EVENTS_CAP);
    return {
      status:
        body.status === 'PURCHASED' ? HttpStatus.CREATED : HttpStatus.ACCEPTED,
      body,
    };
  }

  private purchasedUpdate(
    label: PurchasedLabel,
    shipment: ShipmentRecord,
    now: Date,
  ): ShipmentUpdate {
    return {
      status: 'PURCHASED',
      providerShipmentId: label.providerShipmentId,
      trackingNumber: label.trackingNumber,
      trackingUrl: label.trackingUrl,
      costCents: label.costCents,
      insuranceCostCents:
        shipment.declaredValueCents !== null ? label.insuranceCostCents : null,
      policyNumber:
        shipment.declaredValueCents !== null ? label.policyNumber : null,
      purchasedAt: now,
    };
  }

  /** S5 (L45) — refresh the label-pending markers (status unchanged). */
  private async markLabelPending(
    shipment: ShipmentRecord,
    workflowStatus: string | null,
  ): Promise<void> {
    try {
      await this.store.updateShipment(shipment.id, {
        providerRef: withLabelPending(shipment.providerRef, workflowStatus),
      });
    } catch (error) {
      this.logger.warn(
        `Label-pending marker of shipment ${shipment.id} not stored: ${failureName(error)}`,
      );
    }
  }

  private selectedOption(
    facts: PurchaseFacts,
    sale: PurchaseSaleRow,
  ): StoredOption {
    // SAFETY: POS quote JSON columns are written only by
    // `PosOrderShippingService.quote` from `StoredOption[]`.
    const options = (facts.quote?.options ?? []) as StoredOption[];
    const option = options.find(
      (o) => o.optionId === sale.selectedShippingOptionId,
    );
    if (!facts.quote || !option) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'SHIPPING_SELECTION_REQUIRED',
        'The order has no selected carrier option',
      );
    }
    return option;
  }

  private purchaserFor(code: ShippingProviderCode): ShippingLabelPurchaser {
    const provider = this.purchasers.find((p) => p.provider === code);
    if (!provider) {
      throw err(
        HttpStatus.SERVICE_UNAVAILABLE,
        'PROVIDER_NOT_CONNECTED',
        'The shipping provider is not connected',
        { provider: code },
      );
    }
    return provider;
  }

  private assertGuard(provider: ShippingLabelPurchaser): void {
    try {
      provider.assertPurchaseAllowed();
    } catch (error) {
      if (error instanceof ProductionPurchaseBlockedError) {
        // No secrets: provider + environment only.
        this.logger.warn(
          `Label purchase blocked: ${error.provider} ${error.environment ?? 'unknown'} from a non-production process`,
        );
        throw blockedHttp(error);
      }
      throw error;
    }
  }

  /** EP audit — `PurchaseRequestInvalidError` → 422 with its own code. */
  private validateDraft(
    provider: ShippingLabelPurchaser,
    draft: PurchaseDraft,
  ): void {
    try {
      provider.validatePurchase?.(draft);
    } catch (error) {
      if (!(error instanceof PurchaseRequestInvalidError)) throw error;
      throw err(HttpStatus.UNPROCESSABLE_ENTITY, error.code, error.message, {
        ...error.details,
      });
    }
  }

  private cartaPorte(
    provider: ShippingLabelPurchaser,
    facts: PurchaseFacts,
    input: PurchaseInput,
  ): CartaPorte {
    const pick = (
      override: string | null | undefined,
      fallback: string | null | undefined,
    ) => trimmed(override) ?? trimmed(fallback);
    const merged: CartaPorte = {
      satProductCode: pick(
        input.cartaPorte?.satProductCode,
        facts.origin?.defaultSatProductCode,
      ),
      satUnitCode: pick(
        input.cartaPorte?.satUnitCode,
        facts.origin?.defaultSatUnitCode,
      ),
      packageType: pick(
        input.cartaPorte?.packageType,
        facts.origin?.defaultSkydropxPackageType,
      ),
    };
    const missing: CartaPorteField[] = provider.requiredCartaPorte.filter(
      (field) => !merged[field],
    );
    if (missing.length > 0) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'CARTA_PORTE_REQUIRED',
        'The provider needs Carta Porte codes (set the defaults in the shipping settings or send them)',
        { missing },
      );
    }
    return merged;
  }

  private insurance(
    provider: ShippingLabelPurchaser,
    facts: PurchaseFacts,
    option: StoredOption,
    input: PurchaseInput,
  ): PurchaseInsurance {
    const declared = facts.quote!.declaredValueCents;
    if (
      !provider.supportsInsurance ||
      declared === null ||
      option.insuranceCostCents === null
    ) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'INSURANCE_NOT_AVAILABLE',
        'This provider cannot insure the label',
        { provider: provider.provider },
      );
    }
    const body = input.insurance ?? {};
    const description = trimmed(body.commodityDescription);
    const missing = [
      ...(Number.isSafeInteger(body.commodityId) ? [] : ['commodityId']),
      ...(description ? [] : ['commodityDescription']),
      ...(body.beneficiary ? [] : ['beneficiary']),
    ];
    if (missing.length > 0) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'INSURANCE_DETAILS_REQUIRED',
        'The insured order needs the insured good and the beneficiary',
        { missing },
      );
    }
    const beneficiary = body.beneficiary!;
    const rfc =
      beneficiary === 'sender'
        ? trimmed(facts.origin?.rfc)
        : trimmed(facts.customer?.rfc);
    if (!rfc) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'INSURANCE_RFC_REQUIRED',
        'The insurance beneficiary needs a real RFC',
        { beneficiary },
      );
    }
    return {
      declaredValueCents: declared,
      commodityId: body.commodityId!,
      commodityDescription: description!,
      beneficiary,
      condition: body.condition ?? 'new',
      nationality: trimmed(body.nationality),
    };
  }

  private assertPickup(
    provider: ShippingLabelPurchaser,
    option: StoredOption,
    input: PurchaseInput,
  ): void {
    const pickup = option.pickup;
    if (!pickup?.requiredAtPurchase) return;
    if (provider.supportsPickupAtPurchase && input.pickup?.date) return;
    throw err(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'PICKUP_REQUIRED_AT_PURCHASE',
      provider.supportsPickupAtPurchase
        ? 'This service needs the pickup date at purchase'
        : 'This service needs a pickup at purchase, which this provider cannot take in the label call; choose another option',
      {
        earliestDate: pickup.earliestDate,
        latestDate: pickup.latestDate,
        windows: pickup.windows,
        supportedAtPurchase: provider.supportsPickupAtPurchase,
      },
    );
  }

  private destination(facts: PurchaseFacts, email: string): PurchaseParty {
    const address = facts.sale.address;
    const missing: string[] = [];
    if (!trimmed(address?.street)) missing.push('street');
    if (!/^\d{5}$/.test(address?.zipCode?.trim() ?? ''))
      missing.push('zipCode');
    if (!trimmed(address?.state)) missing.push('state');
    if (!trimmed(address?.municipality)) missing.push('municipality');
    if (!trimmed(address?.neighborhood)) missing.push('neighborhood');
    if (missing.length > 0 || !address) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'SHIPPING_ADDRESS_INCOMPLETE',
        'The order address needs street, 5-digit postal code, state, municipality and colonia',
        { missing },
      );
    }
    const customer = facts.customer;
    const name =
      [customer?.firstName, customer?.lastName]
        .filter(Boolean)
        .join(' ')
        .trim() || 'Cliente';
    return {
      company: 'Particular',
      name,
      phone: trimmed(address.carrierPhone) ?? trimmed(customer?.phone) ?? '',
      email,
      street: address.street.trim(),
      exteriorNumber: trimmed(address.exteriorNumber) ?? 'S/N',
      interiorNumber: trimmed(address.interiorNumber),
      neighborhood: address.neighborhood!.trim(),
      municipality: address.municipality!.trim(),
      state: address.state!.trim(),
      postalCode: address.zipCode!.trim(),
      references: trimmed(address.visualReferences),
      rfc: null,
    };
  }

  /**
   * Re-quotes the selected provider only and finds the same carrier +
   * service. The purchase guard already allowed this provider, so the read
   * guard does not apply to this check (it is part of the purchase).
   */
  private async requote(
    provider: ShippingLabelPurchaser,
    option: StoredOption,
    request: Parameters<ShippingLabelPurchaser['quoteAll']>[0],
  ): Promise<ProviderRate> {
    let rates: ProviderRate[];
    try {
      rates = await provider.quoteAll(
        request,
        AbortSignal.timeout(this.options.providerTimeoutMs),
      );
    } catch (error) {
      if (error instanceof ProviderQuoteUnavailableError) {
        throw this.optionUnavailable();
      }
      if (
        error instanceof ShippingProviderError &&
        error.code === 'PROVIDER_AUTH_FAILED'
      ) {
        throw err(
          HttpStatus.SERVICE_UNAVAILABLE,
          'PROVIDER_AUTH_FAILED',
          'The provider refused the credentials',
          { provider: provider.provider },
        );
      }
      throw err(
        HttpStatus.BAD_GATEWAY,
        'PROVIDER_ERROR',
        'The provider did not answer the price check; nothing was bought',
        {
          provider: provider.provider,
          // EP audit — the provider's own text (e.g. a 422 rule) when any.
          ...(error instanceof ShippingProviderError && error.providerMessage
            ? { message: error.providerMessage }
            : {}),
        },
      );
    }
    const match = rates.find(
      (rate) =>
        normalize(rate.carrier) === normalize(option.carrier) &&
        normalize(rate.service) === normalize(option.service),
    );
    if (!match || !Number.isSafeInteger(match.costCents))
      throw this.optionUnavailable();
    return match;
  }

  private async storeDocuments(
    shipment: ShipmentRecord,
    provider: ShippingLabelPurchaser,
  ): Promise<void> {
    const lookup = this.lookupOf(shipment);
    const format = shipment.labelFormat as LabelFormat;
    try {
      const bytes = await provider.downloadLabel(lookup, format);
      const key = this.labelKey(shipment, format);
      if (await this.putPdf(key, bytes)) {
        await this.store.updateShipment(shipment.id, { labelStorageKey: key });
      }
    } catch (error) {
      // Never fails the purchase: labelAvailable stays false.
      this.logger.warn(
        `Label of shipment ${shipment.id} not stored yet: ${failureName(error)}`,
      );
    }
    if (shipment.policyNumber && provider.downloadPolicy) {
      try {
        const bytes = await provider.downloadPolicy(lookup);
        const key = this.policyKey(shipment);
        if (await this.putPdf(key, bytes)) {
          await this.store.updateShipment(shipment.id, {
            policyStorageKey: key,
          });
        }
      } catch (error) {
        this.logger.warn(
          `Policy of shipment ${shipment.id} not stored yet: ${(error as Error)?.name ?? 'error'}`,
        );
      }
    }
  }

  private async putPdf(key: string, bytes: Buffer): Promise<boolean> {
    try {
      await this.files.putPrivate({ key, bytes, mimeType: 'application/pdf' });
      return true;
    } catch (error) {
      this.logger.warn(
        `Storing ${key} failed: ${(error as Error)?.name ?? 'error'}`,
      );
      return false;
    }
  }

  private async readStored(key: string): Promise<Buffer | null> {
    try {
      const object = await this.files.getPrivate(key);
      if (!object) return null;
      const chunks: Buffer[] = [];
      for await (const chunk of object.body) {
        chunks.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array),
        );
      }
      return Buffer.concat(chunks);
    } catch (error) {
      this.logger.warn(
        `Reading ${key} failed: ${(error as Error)?.name ?? 'error'}`,
      );
      return null;
    }
  }

  private labelKey(shipment: ShipmentRecord, format: LabelFormat): string {
    return `pos-shipments/${this.store.tenantId()}/${shipment.id}/label-${format}.pdf`;
  }

  private policyKey(shipment: ShipmentRecord): string {
    return `pos-shipments/${this.store.tenantId()}/${shipment.id}/policy.pdf`;
  }

  private lookupOf(shipment: ShipmentRecord): ShipmentLookup {
    return {
      providerShipmentId: shipment.providerShipmentId,
      trackingNumber: shipment.trackingNumber,
      labelFormat: shipment.labelFormat as LabelFormat,
    };
  }

  private async view(
    shipmentId: string,
    eventsCap: number | null,
  ): Promise<ShipmentView> {
    const row = await this.store.getShipment(shipmentId, eventsCap);
    if (!row) throw shipmentNotFound();
    return toShipmentView(row.record, row.events, {
      option: row.pickupOption ?? null,
      now: this.clock(),
    });
  }

  private requireReason(value: unknown): string {
    const reason = typeof value === 'string' ? value.trim() : '';
    if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'RECONCILE_REASON_REQUIRED',
        `A reason of ${REASON_MIN}–${REASON_MAX} characters is required`,
        { minLength: REASON_MIN, maxLength: REASON_MAX },
      );
    }
    return reason;
  }

  private contactEmailRequired(party: 'sender' | 'recipient') {
    return err(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'CONTACT_EMAIL_REQUIRED',
      'Set the store contact email in the shipping settings',
      { party },
    );
  }

  private formatNotSupported(
    provider: ShippingProviderCode,
    supported: readonly LabelFormat[],
  ) {
    return err(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'LABEL_FORMAT_NOT_SUPPORTED',
      'The provider cannot produce the label in this format',
      { provider, supported: [...supported] },
    );
  }

  private labelNotAvailable() {
    return err(
      HttpStatus.NOT_FOUND,
      'LABEL_NOT_AVAILABLE',
      'No label for this shipment',
    );
  }

  private optionUnavailable() {
    return err(
      HttpStatus.CONFLICT,
      'SHIPPING_OPTION_UNAVAILABLE',
      'The provider no longer offers this service; quote again',
    );
  }
}
