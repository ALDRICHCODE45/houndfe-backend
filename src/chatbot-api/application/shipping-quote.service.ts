/**
 * shipping-zones / T3 (S5-S9) — bot shipping quote.
 *
 * 1. Validate the lines (one per product/variant, products and variants of
 *    this sucursal) and resolve the customer by phone and the destination
 *    (saved address of that customer XOR loose fields).
 * 2. Zone of the destination postal code (T1). Unknown or inactive → PENDING
 *    and DENIED → no quote: nothing is priced, stored or charged. The bot
 *    opens the DELIVERY_ZONE intake itself (it alone has the conversation
 *    reference and the last customer message time).
 * 3. Reprice the cart with the SAME bot pricing the sale uses
 *    (`ChatbotApiService.evaluateCart`); the bot never sends prices.
 * 4. FREE / SURCHARGE: own delivery at the zone price and days, no carrier and
 *    no packaging. CARRIER_ONLY: one package (T2), the sucursal origin, every
 *    configured carrier, cheapest wins.
 * 5. Credit (S7), ETA (S9) and a persisted quote with an opaque id (S8).
 *
 * shipping-support-policy / T1 (contract §3, §4.1, §6.1) — the credit is the
 * support of the tenant's ACTIVE policy (`computeShippingSupport`); the row
 * stores the policy id/version and breakdown.
 *
 * shipping-support-policy / T4 (S5; contract §9.2, §10.3, §11.1 Q8) — the
 * chatbot accepts the new keys (main 6212304): `review` and `support` are
 * ALWAYS present (null when not applicable, PENDING / DENIED included);
 * `freeShippingRemainingCents` is the only optional key
 * (`botSupportFields`, docs/chatbot-handoff/shipping-support-fields.md).
 *
 * shipping-support-policy / T5 (S6; contract §10.1, §10.3) — `SHIPPING_CHARGE`:
 *   - a priced quote whose merchandise total or computed support crosses the
 *     active policy's `botEscalation` limits answers the review variant
 *     (zoneStatus kept, no quote, money 0, `option: null`, `review`,
 *     `support: null`); PENDING / DENIED never escalate; null limits never
 *     escalate;
 *   - while an APPROVED review for the same pins (phone, lines, destination,
 *     merchandise total) is inside its `applyBefore`, the quote is a fresh
 *     signed quote at the approved customer charge instead (`review: null`);
 *   - `assessShippingCharge` (bot intake) and `signApprovedShippingCharge`
 *     (staff approval) reuse the same pricing.
 *
 * T5 verify: the reuse is bounded by the approval — only while the current
 * cost is ≤ the approved cost (the approved charge kept, capped at the
 * cost, so the support never exceeds the approved one); a dearer cost falls
 * back to the normal rules (review again when a limit is crossed). A saved
 * address pins with its place read now (`shippingChargePinsOf`), so editing
 * it under the same id voids the approval. Staff-approved quotes snapshot
 * `supportBreakdown.override = "SHIPPING_CHARGE_REVIEW"` with the computed
 * policy result kept for the support report. A shipment that costs 0 never
 * escalates.
 */
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DELIVERY_ZONE_REPOSITORY,
  type IDeliveryZoneRepository,
} from '../../delivery-zones/domain/delivery-zone.repository';
import {
  businessToday,
  sumExpiredLotQuantity,
} from '../../inventory/domain/fefo-allocator';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { ProductPackagingService } from '../../shipping/packaging/application/product-packaging.service';
import { ShippingSettingsService } from '../../shipping/packaging/application/shipping-settings.service';
import { buildOrderPackage } from '../../shipping/packaging/domain/order-package';
import { quoteCheapest } from '../../shipping/quotes/domain/carrier-quote.engine';
import {
  SHIPPING_CARRIERS,
  type ShippingCarrier,
} from '../../shipping/quotes/domain/shipping-carrier.port';
import {
  resolveQuoteEta,
  type QuoteEta,
} from '../../shipping/quotes/domain/shipping-eta';
import {
  computeQuoteExpiry,
  generateQuoteToken,
  hashQuoteToken,
  normalizeLines,
  type QuoteLine,
} from '../../shipping/quotes/domain/shipping-quote-binding';
import { ShippingQuoteError } from '../../shipping/quotes/domain/shipping-quote.errors';
import {
  SHIPPING_QUOTE_REPOSITORY,
  type IShippingQuoteRepository,
  type QuoteBoxSnapshot,
  type QuoteCarrierOption,
  type QuoteDestinationSnapshot,
  type QuoteZoneSnapshot,
} from '../../shipping/quotes/domain/shipping-quote.repository';
import {
  SHIPPING_QUOTES_CONFIG,
  type ShippingQuotesConfig,
} from '../../shipping/quotes/shipping-quotes.config';
import { ShippingSupportPolicyService } from '../../shipping/support/application/shipping-support-policy.service';
import {
  computeShippingSupport,
  overriddenSupportSnapshot,
  supportCharge,
  supportInputFromCreditLines,
  supportSnapshot,
} from '../../shipping/support/domain/shipping-support';
import {
  botSupportFields,
  type BotSupport,
} from '../../shipping/support/domain/bot-support';
import {
  approvedShippingCharge,
  botEscalationReason,
  reuseApprovedCharge,
  SHIPPING_CHARGE_APPROVAL_WINDOW_MS,
  SHIPPING_CHARGE_TYPE,
  shippingChargePinsHash,
  type ShippingChargeDestination,
  type ShippingChargePinDestination,
  type ShippingChargeReasonCode,
  type StoredShippingChargeApproval,
} from '../../shipping/support/domain/shipping-charge-review';
import type {
  ShippingSupportPolicy,
  SupportResult,
} from '../../shipping/support/domain/shipping-support';
import { BULK_SCALE, parseKg } from '../../products/domain/bulk-quantity';
import { ChatbotApiService, sellableQuantity } from './chatbot-api.service';

export interface ShippingQuoteInput {
  phoneCountryCode: string;
  phone: string;
  items: Array<{
    productId: string;
    variantId?: string | null;
    quantity: number;
  }>;
  destination: {
    shippingAddressId?: string;
    zipCode?: string;
    state?: string;
    municipality?: string;
    neighborhood?: string;
  };
}

export type ShippingZoneStatus =
  | 'FREE'
  | 'SURCHARGE'
  | 'CARRIER_ONLY'
  | 'DENIED'
  | 'PENDING';

export interface ShippingQuoteResponse {
  quoteId: string | null;
  expiresAt: string | null;
  zoneStatus: ShippingZoneStatus;
  option: { carrier: string; service: string; etaDays: number | null } | null;
  eta: QuoteEta;
  costCents: number;
  creditCents: number;
  customerChargeCents: number;
  currency: 'MXN';
  /** SHIPPING_CHARGE escalation review (shipping-support-policy T5). */
  review: ShippingChargeReview | null;
  support: BotSupport | null;
  /** Upsell; omitted (never null) when not applicable. */
  freeShippingRemainingCents?: number;
}

export interface ShippingChargeReview {
  type: typeof SHIPPING_CHARGE_TYPE;
  reasonCode: ShippingChargeReasonCode;
}

/** What the bot intake stores for the staff (contract §10.2). */
export interface ShippingChargeAssessment {
  reasonCode: ShippingChargeReasonCode;
  zoneType: 'FREE' | 'SURCHARGE' | 'CARRIER_ONLY';
  merchandiseTotalCents: number;
  costCents: number;
  computedSupportCents: number;
  supportPolicyVersion: number;
}

/** A staff-approved quote, signed (contract §10.1 resolution APPROVED). */
export interface SignedShippingChargeQuote {
  quoteId: string;
  expiresAt: string;
  zoneStatus: 'FREE' | 'SURCHARGE' | 'CARRIER_ONLY';
  option: { carrier: string; service: string; etaDays: number | null } | null;
  eta: QuoteEta;
  costCents: number;
  creditCents: number;
  customerChargeCents: number;
  currency: 'MXN';
  support: BotSupport | null;
}

/** The staff approval: a customer charge, or a support amount. */
export type ShippingChargeApproval =
  | { customerChargeCents: number }
  | { supportCents: number };

interface PricedQuote {
  tenantId: string;
  input: ShippingQuoteInput;
  lines: QuoteLine[];
  customerId: string | null;
  destination: QuoteDestinationSnapshot;
  zone: { type: 'FREE' | 'SURCHARGE' | 'CARRIER_ONLY' };
  zoneSnapshot: QuoteZoneSnapshot;
  pricing: Awaited<ReturnType<ChatbotApiService['evaluateCart']>>;
  policy: ShippingSupportPolicy;
  merchandiseTotalCents: number;
  costCents: number;
  option: QuoteCarrierOption | null;
  box: QuoteBoxSnapshot | null;
  eta: QuoteEta;
  now: Date;
  support: SupportResult;
}

type Assessment =
  | { kind: 'NO_ZONE'; zoneStatus: 'DENIED' | 'PENDING' }
  | { kind: 'PRICED'; priced: PricedQuote };

interface ResolvedProduct {
  id: string;
  useStock: boolean;
  hasVariants: boolean;
  quantity: number;
  /** bulk-selling / T3: 1000 = stock in grams, bot quantity in kg / l. */
  quantityScale: number;
}

/**
 * bulk-selling / T3 (S8) — the quote keeps the lines as the bot sent them
 * (kg / l for a bulk product, matched later against the checkout lines);
 * packaging and stock work in base units (grams / millilitres). The pricing
 * call has already refused a fraction for a product that is not bulk.
 */
function baseLines(
  lines: QuoteLine[],
  products: Map<string, ResolvedProduct>,
): QuoteLine[] {
  return lines.map((line) =>
    products.get(line.productId)?.quantityScale === BULK_SCALE
      ? { ...line, quantity: parseKg(String(line.quantity)) }
      : line,
  );
}

@Injectable()
export class ShippingQuoteService {
  constructor(
    private readonly chatbotApi: ChatbotApiService,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly configService: ConfigService,
    @Inject(DELIVERY_ZONE_REPOSITORY)
    private readonly zones: IDeliveryZoneRepository,
    private readonly packaging: ProductPackagingService,
    private readonly shippingSettings: ShippingSettingsService,
    @Inject(SHIPPING_CARRIERS)
    private readonly carriers: ShippingCarrier[],
    @Inject(SHIPPING_QUOTE_REPOSITORY)
    private readonly quotes: IShippingQuoteRepository,
    @Inject(SHIPPING_QUOTES_CONFIG)
    private readonly config: ShippingQuotesConfig,
    private readonly supportPolicies: ShippingSupportPolicyService,
  ) {}

  async quote(input: ShippingQuoteInput): Promise<ShippingQuoteResponse> {
    const assessment = await this.assess(input);
    if (assessment.kind === 'NO_ZONE') return noQuote(assessment.zoneStatus);
    const { priced } = assessment;

    const approved = await this.reusableApproval(priced);
    if (approved !== null) {
      const signed = await this.sign(priced, approved, { override: true });
      return { ...signed, review: null };
    }

    const reasonCode = escalationOf(priced);
    if (reasonCode !== null) return reviewQuote(priced.zone.type, reasonCode);

    const signed = await this.sign(
      priced,
      supportCharge(priced.costCents, priced.support),
    );
    return {
      ...signed,
      review: null,
      ...botSupportFields(priced.policy, priced.support),
    };
  }

  /**
   * Bot `SHIPPING_CHARGE` intake (contract §10.2): the pins must still need a
   * review. DENIED → `DELIVERY_ZONE_DENIED`; PENDING, limits not crossed or
   * a live approval → `SHIPPING_CHARGE_REVIEW_NOT_REQUIRED` (quote
   * normally); another merchandise total → `EXPECTED_TOTAL_MISMATCH`.
   */
  async assessShippingCharge(
    input: ShippingQuoteInput,
    expectedTotalCents: number,
  ): Promise<ShippingChargeAssessment> {
    const assessment = await this.assess(input);
    if (assessment.kind === 'NO_ZONE') {
      if (assessment.zoneStatus === 'DENIED') throw zoneDenied();
      throw reviewNotRequired();
    }
    const { priced } = assessment;
    assertExpectedTotal(priced, expectedTotalCents);
    const reasonCode = escalationOf(priced);
    // A live approval that is still reusable (cost ≤ approved cost) answers
    // the quote; a dearer cost needs a new review.
    if (reasonCode === null || (await this.reusableApproval(priced)) !== null) {
      throw reviewNotRequired();
    }
    return {
      reasonCode,
      zoneType: priced.zone.type,
      merchandiseTotalCents: priced.merchandiseTotalCents,
      costCents: priced.costCents,
      computedSupportCents: priced.support.supportCents,
      supportPolicyVersion: priced.policy.version,
    };
  }

  /**
   * Staff approval (contract §10.1): re-price the pins now (CARRIER_ONLY: the
   * cheapest carrier at this instant), check the approved amount against the
   * current cost (`SHIPPING_CHARGE_OUT_OF_RANGE {costCents}`) and sign a
   * real bot quote bound to the phone and pins.
   */
  async signApprovedShippingCharge(
    input: ShippingQuoteInput,
    expectedTotalCents: number,
    approval: ShippingChargeApproval,
  ): Promise<{
    quote: SignedShippingChargeQuote;
    approvedChargeCents: number;
    /** The cost the approval was priced on (bounds its reuse). */
    approvedCostCents: number;
    /** The support the store absorbs at that cost. */
    approvedSupportCents: number;
  }> {
    const assessment = await this.assess(input);
    if (assessment.kind === 'NO_ZONE') {
      throw new ShippingQuoteError(
        assessment.zoneStatus === 'DENIED'
          ? 'DELIVERY_ZONE_DENIED'
          : 'DELIVERY_ZONE_PENDING',
        'The destination zone no longer allows this shipment',
      );
    }
    const { priced } = assessment;
    assertExpectedTotal(priced, expectedTotalCents);
    const amount =
      'customerChargeCents' in approval
        ? approval.customerChargeCents
        : approval.supportCents;
    if (
      !Number.isSafeInteger(amount) ||
      amount < 0 ||
      amount > priced.costCents
    ) {
      throw new ShippingQuoteError(
        'SHIPPING_CHARGE_OUT_OF_RANGE',
        'The approved amount must be between 0 and the current shipping cost',
        { costCents: priced.costCents },
      );
    }
    const approvedChargeCents =
      'customerChargeCents' in approval
        ? approval.customerChargeCents
        : priced.costCents - approval.supportCents;
    const charge = approvedShippingCharge(
      priced.costCents,
      approvedChargeCents,
    );
    const signed = await this.sign(priced, charge, { override: true });
    if (signed.quoteId === null || signed.expiresAt === null) {
      throw new Error('Signed shipping charge quote without id');
    }
    return {
      approvedChargeCents,
      approvedCostCents: charge.costCents,
      approvedSupportCents: charge.creditCents,
      quote: {
        quoteId: signed.quoteId,
        expiresAt: signed.expiresAt,
        zoneStatus: priced.zone.type,
        option: signed.option,
        eta: signed.eta,
        costCents: signed.costCents,
        creditCents: signed.creditCents,
        customerChargeCents: signed.customerChargeCents,
        currency: 'MXN',
        support: null,
      },
    };
  }

  /**
   * The pins hash of a bot request (intake): lines checked like the quote,
   * customer and destination resolved now (a saved address with its place),
   * no pricing. Same pins as the quote's approval lookup.
   */
  async shippingChargePinsOf(
    input: ShippingQuoteInput,
    expectedTotalCents: number,
  ): Promise<string> {
    const tenantId = this.tenantPrisma.getTenantId();
    const lines = normalizeLines(input.items);
    assertOneLinePerItem(lines);
    const customerId = await this.resolveCustomer(tenantId, input);
    const destination = await this.resolveDestination(
      tenantId,
      customerId,
      input.destination,
    );
    return shippingChargePinsHash({
      phoneCountryCode: input.phoneCountryCode,
      phone: input.phone,
      items: lines,
      destination: pinDestination(destination),
      expectedTotalCents,
    });
  }

  /** Validation, zone, repricing, cost and support; nothing persisted. */
  private async assess(input: ShippingQuoteInput): Promise<Assessment> {
    const tenantId = this.tenantPrisma.getTenantId();
    const lines = normalizeLines(input.items);
    assertOneLinePerItem(lines);
    const products = await this.requireCatalogItems(tenantId, lines);
    const customerId = await this.resolveCustomer(tenantId, input);
    const destination = await this.resolveDestination(
      tenantId,
      customerId,
      input.destination,
    );

    const zone = await this.zones.findByZipCode(destination.zipCode);
    if (!zone || !zone.isActive)
      return { kind: 'NO_ZONE', zoneStatus: 'PENDING' };
    if (zone.type === 'DENIED')
      return { kind: 'NO_ZONE', zoneStatus: 'DENIED' };
    const zoneType = zone.type;

    const pricing = await this.chatbotApi.evaluateCart({
      phoneCountryCode: input.phoneCountryCode,
      phone: input.phone,
      items: lines.map((line) => ({ ...line, unitPriceCents: 0 })),
    });
    const policy = await this.supportPolicies.getActive(tenantId);
    const stockLines = baseLines(lines, products);
    const stockPending = await this.lacksSellableStock(
      tenantId,
      stockLines,
      products,
    );
    const zoneSnapshot: QuoteZoneSnapshot = {
      zoneId: zone.id,
      zipCode: zone.zipCode,
      type: zoneType,
      surchargeCents: zone.surchargeCents,
      etaDays: zone.etaDays,
    };

    let costCents: number;
    let baseEtaDays: number | null;
    let option: QuoteCarrierOption | null = null;
    let box: QuoteBoxSnapshot | null = null;
    let now: Date | null = null;
    if (zoneType === 'CARRIER_ONLY') {
      const carrierQuote = await this.quoteByCarrier(
        tenantId,
        stockLines,
        destination,
      );
      option = carrierQuote.option;
      box = carrierQuote.box;
      now = carrierQuote.chosenAt;
      costCents = carrierQuote.totalCents;
      baseEtaDays = option.etaDays;
    } else {
      costCents = zoneType === 'FREE' ? 0 : (zone.surchargeCents ?? 0);
      baseEtaDays = zone.etaDays;
    }

    const supportInput = supportInputFromCreditLines(pricing.items);
    const support = computeShippingSupport(policy, {
      ...supportInput,
      costCents,
      zoneType: zoneType === 'CARRIER_ONLY' ? 'CARRIER' : zoneType,
    });
    // A carrier quote is stamped with the instant its rate was chosen: the
    // engine kept only rates valid after it, so expiresAt > createdAt holds
    // (the table CHECK) however long the rest of this request takes.
    now ??= new Date();
    return {
      kind: 'PRICED',
      priced: {
        tenantId,
        input,
        lines,
        customerId,
        destination,
        zone: { type: zoneType },
        zoneSnapshot,
        pricing,
        policy,
        merchandiseTotalCents: supportInput.merchandiseTotalCents,
        costCents,
        option,
        box,
        eta: resolveQuoteEta(baseEtaDays, stockPending),
        now,
        support,
      },
    };
  }

  /**
   * Persists the quote with these money fields; the bot response body.
   * `override`: the money is a staff decision (SHIPPING_CHARGE review); the
   * snapshot keeps the computed policy result and is marked as such.
   */
  private async sign(
    priced: PricedQuote,
    charge: {
      costCents: number;
      creditCents: number;
      customerChargeCents: number;
    },
    options: { override?: boolean } = {},
  ): Promise<
    Omit<ShippingQuoteResponse, 'review' | 'support'> & { support: null }
  > {
    const { tenantId, input, lines, pricing, option, now } = priced;
    const expiresAt = computeQuoteExpiry(
      now,
      this.config.ttlMinutes,
      option?.validUntil ?? null,
    );
    const token = generateQuoteToken();
    await this.quotes.create({
      tenantId,
      tokenHash: hashQuoteToken(token),
      customerId: priced.customerId,
      phoneCountryCode: input.phoneCountryCode,
      phone: input.phone,
      lines: lines.map((line) => ({
        ...line,
        finalPriceCents:
          pricing.items.find(
            (item) =>
              item.productId === line.productId &&
              (item.variantId ?? null) === line.variantId,
          )?.finalPriceCents ?? 0,
      })),
      destination: priced.destination,
      zone: priced.zoneSnapshot,
      option,
      box: priced.box,
      etaDays: priced.eta.days,
      etaReason: priced.eta.reason,
      ...charge,
      ...(options.override
        ? overriddenSupportSnapshot(priced.policy, priced.support)
        : supportSnapshot(priced.policy, priced.support)),
      expiresAt,
      createdAt: now,
    });
    return {
      quoteId: token,
      expiresAt: expiresAt.toISOString(),
      zoneStatus: priced.zone.type,
      option: option && {
        carrier: option.carrier,
        service: option.service,
        etaDays: option.etaDays,
      },
      eta: priced.eta,
      ...charge,
      currency: 'MXN',
      support: null,
    };
  }

  /**
   * The approved charge on today's cost when the newest live approval of
   * these pins may be reused (cost ≤ approved cost), else null.
   */
  private async reusableApproval(priced: PricedQuote) {
    const approval = await this.findLiveApproval(priced);
    return approval === null
      ? null
      : reuseApprovedCharge(priced.costCents, approval);
  }

  /** The newest APPROVED review of these pins still inside `applyBefore`. */
  private async findLiveApproval(
    priced: PricedQuote,
  ): Promise<StoredShippingChargeApproval | null> {
    const pinsHash = shippingChargePinsHash({
      phoneCountryCode: priced.input.phoneCountryCode,
      phone: priced.input.phone,
      items: priced.lines,
      destination: pinDestination(priced.destination),
      expectedTotalCents: priced.merchandiseTotalCents,
    });
    const row = await this.tenantPrisma
      .getClient()
      .shippingChargeRequest.findFirst({
        where: {
          tenantId: priced.tenantId,
          pinsHash,
          status: 'RESOLVED',
          outcome: 'APPROVED',
          resolvedAt: {
            gt: new Date(Date.now() - SHIPPING_CHARGE_APPROVAL_WINDOW_MS),
          },
        },
        orderBy: { resolvedAt: 'desc' },
        select: {
          approvedChargeCents: true,
          approvedCostCents: true,
          approvedSupportCents: true,
        },
      });
    if (row?.approvedChargeCents == null) return null;
    return {
      approvedChargeCents: row.approvedChargeCents,
      approvedCostCents: row.approvedCostCents ?? null,
      approvedSupportCents: row.approvedSupportCents ?? null,
    };
  }

  private async quoteByCarrier(
    tenantId: string,
    lines: QuoteLine[],
    destination: QuoteDestinationSnapshot,
  ) {
    const [items, boxes] = await Promise.all([
      this.packaging.resolvePackageItems(tenantId, lines),
      this.shippingSettings.listActiveBoxes(tenantId),
    ]);
    // PACKAGING_DATA_MISSING / NO_SHIPPING_BOX_FITS before the origin check:
    // they name what the store must fix on the products or boxes.
    const orderPackage = buildOrderPackage(items, boxes);
    const origin = await this.tenantPrisma
      .getClient()
      .shippingOrigin.findFirst({ where: { tenantId } });
    if (!origin) {
      throw new ShippingQuoteError(
        'SHIPPING_ORIGIN_NOT_CONFIGURED',
        'The sucursal has no shipping origin; set it before quoting by carrier',
      );
    }
    let chosenAt: Date | null = null;
    const best = await quoteCheapest(
      this.carriers,
      {
        tenantId,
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
          postalCode: destination.zipCode,
          state: destination.state,
          municipality: destination.municipality,
          neighborhood: destination.neighborhood,
        },
        parcel: { weightG: orderPackage.totalWeightG, ...orderPackage.dims },
      },
      {
        timeoutMs: this.config.carrierTimeoutMs,
        now: () => (chosenAt = new Date()),
      },
    );
    return {
      chosenAt: chosenAt ?? new Date(),
      totalCents: best.option.totalCents,
      option: {
        carrier: best.option.carrier,
        service: best.option.service,
        etaDays: best.option.etaDays,
        rateId: best.option.rateId,
        validUntil: best.option.validUntil,
      },
      box: {
        box: orderPackage.box,
        contentWeightG: orderPackage.contentWeightG,
        totalWeightG: orderPackage.totalWeightG,
      },
    };
  }

  private async requireCatalogItems(
    tenantId: string,
    lines: QuoteLine[],
  ): Promise<Map<string, ResolvedProduct>> {
    const client = this.tenantPrisma.getClient();
    const productIds = [...new Set(lines.map((line) => line.productId))];
    const variantIds = lines.flatMap((line) =>
      line.variantId ? [line.variantId] : [],
    );
    const [products, variants] = await Promise.all([
      client.product.findMany({
        where: { tenantId, id: { in: productIds } },
        select: {
          id: true,
          useStock: true,
          hasVariants: true,
          quantity: true,
          quantityScale: true,
        },
      }),
      client.variant.findMany({
        where: { tenantId, id: { in: variantIds } },
        select: { id: true, productId: true },
      }),
    ]);
    const byId = new Map(products.map((product) => [product.id, product]));
    for (const line of lines) {
      if (!byId.has(line.productId)) {
        throw new ShippingQuoteError(
          'PRODUCT_NOT_FOUND',
          `Product ${line.productId} not found`,
        );
      }
      if (
        line.variantId &&
        !variants.some(
          (v) => v.id === line.variantId && v.productId === line.productId,
        )
      ) {
        throw new ShippingQuoteError(
          'VARIANT_NOT_FOUND',
          `Variant ${line.variantId} not found for product ${line.productId}`,
        );
      }
    }
    return byId;
  }

  private async resolveCustomer(
    tenantId: string,
    input: ShippingQuoteInput,
  ): Promise<string | null> {
    const customers = await this.tenantPrisma.getClient().customer.findMany({
      where: {
        tenantId,
        phoneCountryCode: input.phoneCountryCode,
        phone: input.phone,
      },
      take: 2,
      select: { id: true },
    });
    if (customers.length > 1) {
      throw new ShippingQuoteError(
        'CUSTOMER_PHONE_AMBIGUOUS',
        'More than one customer has this phone',
      );
    }
    return customers[0]?.id ?? null;
  }

  private async resolveDestination(
    tenantId: string,
    customerId: string | null,
    destination: ShippingQuoteInput['destination'],
  ): Promise<QuoteDestinationSnapshot> {
    const loose = [
      destination.zipCode,
      destination.state,
      destination.municipality,
      destination.neighborhood,
    ];
    if (destination.shippingAddressId !== undefined) {
      if (loose.some((value) => value !== undefined))
        throw invalidDestination();
      const address = customerId
        ? await this.tenantPrisma.getClient().customerAddress.findFirst({
            where: {
              id: destination.shippingAddressId,
              customerId,
              tenantId,
            },
          })
        : null;
      if (!address) {
        throw new ShippingQuoteError(
          'SHIPPING_ADDRESS_NOT_FOUND',
          'Shipping address not found for this customer',
        );
      }
      const zipCode = address.zipCode?.trim() ?? '';
      if (!/^\d{5}$/.test(zipCode)) {
        throw new ShippingQuoteError(
          'SHIPPING_ADDRESS_INCOMPLETE',
          'The saved address has no valid 5-digit postal code',
        );
      }
      return {
        source: 'ADDRESS',
        shippingAddressId: address.id,
        zipCode,
        state: address.state?.trim() || null,
        municipality: address.municipality?.trim() || null,
        neighborhood: address.neighborhood?.trim() || null,
      };
    }
    if (loose.some((value) => value === undefined)) throw invalidDestination();
    return {
      source: 'INPUT',
      shippingAddressId: null,
      zipCode: destination.zipCode!,
      state: destination.state!.trim(),
      municipality: destination.municipality!.trim(),
      neighborhood: destination.neighborhood!.trim(),
    };
  }

  /**
   * S9 — the chatbot catalog / sale rule: a stocked product sells its
   * quantity minus units in expired lots (lots exist only on non-variant
   * products); a variant sells its own quantity; untracked products never
   * lack stock. A line lacks stock when it asks for more than that.
   */
  private async lacksSellableStock(
    tenantId: string,
    lines: QuoteLine[],
    products: Map<string, ResolvedProduct>,
  ): Promise<boolean> {
    const client = this.tenantPrisma.getClient();
    const stocked = lines.filter(
      (line) => products.get(line.productId)!.useStock,
    );
    const variantIds = stocked.flatMap((line) =>
      line.variantId ? [line.variantId] : [],
    );
    const lotProductIds = stocked
      .filter(
        (line) => !line.variantId && !products.get(line.productId)!.hasVariants,
      )
      .map((line) => line.productId);
    const [variants, lots] = await Promise.all([
      client.variant.findMany({
        where: { tenantId, id: { in: variantIds } },
        select: { id: true, quantity: true },
      }),
      client.lot.findMany({
        where: {
          tenantId,
          productId: { in: lotProductIds },
          quantity: { gt: 0 },
        },
        select: { productId: true, quantity: true, expirationDate: true },
      }),
    ]);
    const today = businessToday(
      new Date(),
      this.configService.get<string>('PROMOTIONS_BUSINESS_TIMEZONE') ??
        'America/Mexico_City',
    );
    return stocked.some((line) => {
      const product = products.get(line.productId)!;
      if (line.variantId) {
        const variant = variants.find((v) => v.id === line.variantId);
        return (variant?.quantity ?? 0) < line.quantity;
      }
      const expired = sumExpiredLotQuantity(
        lots.filter((lot) => lot.productId === line.productId),
        today,
      );
      return sellableQuantity(product.quantity, expired) < line.quantity;
    });
  }
}

function assertOneLinePerItem(lines: QuoteLine[]): void {
  const keys = new Set(
    lines.map((line) => `${line.productId}::${line.variantId ?? ''}`),
  );
  if (keys.size !== lines.length) {
    // Same rule and code as pricing/evaluate-cart.
    throw new InvalidArgumentError(
      'Each product/variant must appear in only one cart line',
      'DUPLICATE_CART_LINE',
    );
  }
}

function invalidDestination(): ShippingQuoteError {
  return new ShippingQuoteError(
    'INVALID_SHIPPING_DESTINATION',
    'destination must be either shippingAddressId or zipCode, state, municipality and neighborhood',
  );
}

/** The quote request destination as the bot sent it (the pin form). */
export function requestDestination(
  destination: ShippingQuoteInput['destination'],
): ShippingChargeDestination {
  if (destination.shippingAddressId !== undefined) {
    return { shippingAddressId: destination.shippingAddressId };
  }
  return {
    zipCode: destination.zipCode ?? '',
    state: destination.state ?? '',
    municipality: destination.municipality ?? '',
    neighborhood: destination.neighborhood ?? '',
  };
}

/** The resolved destination as pinned (a saved address with its place). */
function pinDestination(
  destination: QuoteDestinationSnapshot,
): ShippingChargePinDestination {
  return destination.shippingAddressId !== null
    ? {
        shippingAddressId: destination.shippingAddressId,
        zipCode: destination.zipCode,
        state: destination.state,
        municipality: destination.municipality,
        neighborhood: destination.neighborhood,
      }
    : {
        zipCode: destination.zipCode,
        state: destination.state ?? '',
        municipality: destination.municipality ?? '',
        neighborhood: destination.neighborhood ?? '',
      };
}

/** §10.3 limits on a priced quote; a shipment costing 0 never escalates. */
function escalationOf(priced: PricedQuote): ShippingChargeReasonCode | null {
  return botEscalationReason(
    priced.policy.botEscalation,
    priced.merchandiseTotalCents,
    priced.support.supportCents,
    priced.costCents,
  );
}

function assertExpectedTotal(
  priced: PricedQuote,
  expectedTotalCents: number,
): void {
  if (priced.merchandiseTotalCents !== expectedTotalCents) {
    throw new ShippingQuoteError(
      'EXPECTED_TOTAL_MISMATCH',
      'The cart total changed; quote again',
      { currentTotalCents: priced.merchandiseTotalCents },
    );
  }
}

function zoneDenied(): ShippingQuoteError {
  return new ShippingQuoteError(
    'DELIVERY_ZONE_DENIED',
    'The destination zone does not allow delivery',
  );
}

function reviewNotRequired(): ShippingQuoteError {
  return new ShippingQuoteError(
    'SHIPPING_CHARGE_REVIEW_NOT_REQUIRED',
    'These pins do not need a shipping charge review; quote normally',
  );
}

/** §10.3: zoneStatus kept, no quote, money 0, option null (as PENDING). */
function reviewQuote(
  zoneStatus: 'FREE' | 'SURCHARGE' | 'CARRIER_ONLY',
  reasonCode: ShippingChargeReasonCode,
): ShippingQuoteResponse {
  return {
    quoteId: null,
    expiresAt: null,
    zoneStatus,
    option: null,
    eta: { days: null, reason: null },
    costCents: 0,
    creditCents: 0,
    customerChargeCents: 0,
    currency: 'MXN',
    review: { type: SHIPPING_CHARGE_TYPE, reasonCode },
    support: null,
  };
}

function noQuote(zoneStatus: 'DENIED' | 'PENDING'): ShippingQuoteResponse {
  return {
    quoteId: null,
    expiresAt: null,
    zoneStatus,
    option: null,
    eta: { days: null, reason: null },
    costCents: 0,
    creditCents: 0,
    customerChargeCents: 0,
    currency: 'MXN',
    review: null,
    support: null,
  };
}
