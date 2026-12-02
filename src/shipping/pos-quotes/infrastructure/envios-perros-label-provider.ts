/**
 * pos-orders-shipping / T2 (S3, contract §2.2, §2.3, §10.2) — Envíos Perros
 * behind the POS `ShippingLabelProvider` port (quote only for now).
 *
 * One quote = `GET /v3/locations?zipCode=` (to match the destination colonia
 * as Sepomex spells it; the label needs that exact text) and
 * `POST /v3/rates`, in parallel, both bound to the caller signal.
 *
 * Shapes come from the v3 public docs (enviosperros.readme.io, read
 * 2026-12-01); first live staging call 2026-12-01 (see below). ASSUMPTIONS,
 * isolated here:
 *   A1 `details.shippingTotal` is the shipping price without insurance; when
 *      absent, `total − insuranceTotal` (docs: total = shipping + insurance).
 *   A2 `details.insuranceTotal` prices the insurance for `contentValue`;
 *      contentValue is sent only inside the documented 20–300000 MXN range;
 *      when it was not sent, every option's insurance is null (an
 *      `insuranceTotal` the provider returns anyway is not a quote for a
 *      declared value the POS can select).
 *   A3 `deliveryCommitment` is free text ("2 a 5 días hábiles"); the ETA is
 *      its largest integer (the conservative end), null without digits.
 *   A4 Rates are not reserved (docs: «consultarlo con frecuencia»): no
 *      validity is set; the purchase re-checks the price (T4).
 *   A5 `extendedZoneCost` not included in `total` is charged by the carrier
 *      apart (informative only); it is not added here.
 *   A6 Parcel in whole cm rounded up and kg with gram precision (as the
 *      Skydropx adapter), `type: "Box"`.
 *
 * Live staging (2026-12-01): `/v3/rates` may answer 200 with EVERY entry
 * `available:false, details:null` and a Spanish `comment` (unverified
 * account, shipment limit, weight over the carrier maximum). Zero usable
 * options → `NO_RATES` with those rejections; some usable → only those, the
 * refused ones ignored. `/v3/locations` may repeat identical rows
 * (suggestions are deduplicated).
 */
import { parseMxnToCents } from '../../quotes/infrastructure/skydropx/skydropx-rates';
import {
  EnviosPerrosError,
  type EnviosPerrosLocation,
} from '../../providers/infrastructure/envios-perros/envios-perros.client';
import {
  boundRejections,
  ProviderQuoteUnavailableError,
  type ProviderQuoteRequest,
  type ProviderRate,
  type ProviderRateRejection,
  type ShippingLabelProvider,
} from '../domain/shipping-label-provider.port';

/** What this adapter needs from `EnviosPerrosClient`; tests fake it. */
export interface EnviosPerrosQuoteClient {
  locations(
    zipCode: string,
    signal?: AbortSignal,
  ): Promise<EnviosPerrosLocation[]>;
  rates(body: unknown, signal?: AbortSignal): Promise<unknown>;
}

const CONTENT_VALUE_MIN_CENTS = 20 * 100;
const CONTENT_VALUE_MAX_CENTS = 300_000 * 100;
const PICKUP_AT_PURCHASE_SERVICE = 'económica con recolección';

const normalize = (value: string | null | undefined): string =>
  (value ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/** Accent- and case-insensitive, exact otherwise; no fuzzy auto-pick. */
export function matchNeighborhood(
  locations: readonly EnviosPerrosLocation[],
  neighborhood: string | null,
): string | null {
  const wanted = normalize(neighborhood);
  if (wanted === '') return null;
  return (
    locations.find((location) => normalize(location.neighborhood) === wanted)
      ?.neighborhood ?? null
  );
}

/** A2 — `contentValue` is sent only inside 20–300000 MXN. */
export function isInsurableDeclaredValue(
  declared: number | null,
): declared is number {
  return (
    declared !== null &&
    declared >= CONTENT_VALUE_MIN_CENTS &&
    declared <= CONTENT_VALUE_MAX_CENTS
  );
}

export function toEnviosPerrosRateRequest(request: ProviderQuoteRequest) {
  const cm = (value: number) => Math.max(1, Math.ceil(value));
  const declared = request.declaredValueCents;
  const insurable = isInsurableDeclaredValue(declared);
  return {
    package: {
      type: 'Box',
      depth: cm(request.parcel.lengthCm),
      width: cm(request.parcel.widthCm),
      height: cm(request.parcel.heightCm),
      weight: Math.max(1, Math.ceil(request.parcel.weightG)) / 1000,
      ...(insurable ? { contentValue: declared / 100 } : {}),
    },
    originZipCode: request.origin.postalCode,
    destinationZipCode: request.destination.postalCode,
  };
}

/** A3 — the largest whole number in the commitment text. */
export function parseDeliveryDays(text: unknown): number | null {
  if (typeof text !== 'string') return null;
  const numbers = (text.match(/\d+/g) ?? []).map(Number);
  return numbers.length > 0 ? Math.max(...numbers) : null;
}

const label = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

const cents = (value: unknown): number | null =>
  value === null || value === undefined ? null : parseMxnToCents(value);

function mapRate(
  raw: unknown,
  neighborhood: string,
  insured: boolean,
): ProviderRate | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const quote = raw as Record<string, unknown>;
  if (quote.available !== true) return null;
  const details = quote.details;
  if (typeof details !== 'object' || details === null) return null;
  const d = details as Record<string, unknown>;
  const courier = label(d.courier);
  const service = label(d.service);
  if (!courier || !service) return null;
  if (
    d.currency !== undefined &&
    d.currency !== null &&
    (typeof d.currency !== 'string' || d.currency.toUpperCase() !== 'MXN')
  ) {
    return null;
  }
  const insurance = cents(d.insuranceTotal);
  let cost = cents(d.shippingTotal);
  if (cost === null) {
    const total = cents(d.total);
    cost = total === null ? null : total - (insurance ?? 0);
  }
  if (cost === null || cost < 0) return null;
  return {
    carrier: courier,
    service,
    etaDays: parseDeliveryDays(d.deliveryCommitment),
    costCents: cost,
    insuranceCostCents: insured ? insurance : null,
    validUntil: null,
    pickupAvailable: d.pickup === true,
    pickupRequiredAtPurchase:
      normalize(service) === normalize(PICKUP_AT_PURCHASE_SERVICE),
    providerRef: { courier, service, neighborhood },
  };
}

const verbatim = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

/**
 * What the provider listed but did not price as an option (`available:false`
 * or no usable details): `summary` + `comment` verbatim, deduplicated, at
 * most 10. Rows carrying neither text are skipped.
 */
export function enviosPerrosRejections(
  body: unknown,
  neighborhood: string,
): ProviderRateRejection[] {
  if (!Array.isArray(body)) return [];
  const rejected = (body as unknown[]).flatMap((raw) => {
    if (typeof raw !== 'object' || raw === null) return [];
    if (mapRate(raw, neighborhood, false)) return [];
    const row = raw as Record<string, unknown>;
    const service = verbatim(row.summary);
    const message = verbatim(row.comment);
    return service === null && message === null ? [] : [{ service, message }];
  });
  return boundRejections(rejected);
}

/**
 * Available, priced MXN rates only; anything malformed is dropped.
 * Unavailable entries (`available !== true`) are never options.
 * `insured` false (no `contentValue` sent) nulls every insurance price.
 */
export function mapEnviosPerrosRates(
  body: unknown,
  neighborhood: string,
  insured = true,
): ProviderRate[] {
  if (!Array.isArray(body)) {
    throw new EnviosPerrosError(
      'Envíos Perros rates answer is not a list',
      200,
    );
  }
  return (body as unknown[]).flatMap((raw) => {
    const rate = mapRate(raw, neighborhood, insured);
    return rate ? [rate] : [];
  });
}

export class EnviosPerrosLabelProvider implements ShippingLabelProvider {
  readonly provider = 'ENVIOS_PERROS' as const;

  constructor(
    private readonly client: EnviosPerrosQuoteClient,
    readonly baseUrl: string,
  ) {}

  async quoteAll(
    request: ProviderQuoteRequest,
    signal: AbortSignal,
  ): Promise<ProviderRate[]> {
    const [locations, body] = await Promise.all([
      this.client.locations(request.destination.postalCode, signal),
      this.client.rates(toEnviosPerrosRateRequest(request), signal),
    ]);
    const matched = matchNeighborhood(
      locations,
      request.destination.neighborhood,
    );
    if (!matched) {
      throw new ProviderQuoteUnavailableError('NEIGHBORHOOD_NOT_RECOGNIZED', {
        neighborhood: request.destination.neighborhood,
        suggestions: [...new Set(locations.map((l) => l.neighborhood))],
      });
    }
    const rates = mapEnviosPerrosRates(
      body,
      matched,
      isInsurableDeclaredValue(request.declaredValueCents),
    );
    if (rates.length === 0) {
      // Live 2026-12-01: HTTP 200 with every rate `available:false`
      // (unverified account, shipment limit, weight) — never silent.
      throw new ProviderQuoteUnavailableError('NO_RATES', {
        rejections: enviosPerrosRejections(body, matched),
      });
    }
    return rates;
  }
}
