/**
 * pos-orders-shipping / T6 (S7; contract §6, §7, §11.1 Q7) — Envíos Perros
 * behind the bot's `ShippingCarrier` port, so the cheapest-quote engine
 * (`quoteCheapest`, «siempre se usa la MÁS BARATA») includes it when the
 * token exists. The bot contract is unchanged: same response shape; only
 * `option.carrier` (`EnviosPerros/<paquetería>`, like `Skydropx/<…>`) and
 * `option.service` values may differ.
 *
 * - One `POST /v3/rates` per quote, bound to the engine signal. No colonia
 *   lookup: the bot only prices (its label is never bought from here), and a
 *   Sepomex spelling mismatch must not hide a cheaper rate.
 * - Same mapping as the POS adapter (`mapEnviosPerrosRates`): only
 *   `available: true`, priced MXN rates; refused ones are skipped. No
 *   declared value (no insurance in the bot charge). `rateId` null (Envíos
 *   Perros rates have no id), `validUntil` null (not reserved: the bot quote
 *   TTL bounds it).
 * - Production read guard (§11.6, `SHIPPING_ALLOW_PRODUCTION_READS`): a
 *   non-production process with a production base URL makes ZERO calls and
 *   rejects, which the engine treats like any failing carrier (skipped).
 */
import {
  assertReadAllowed,
  type ReadGuardOptions,
} from '../../pos-quotes/domain/read-guard';
import {
  mapEnviosPerrosRates,
  toEnviosPerrosRateRequest,
} from '../../pos-quotes/infrastructure/envios-perros-label-provider';
import type {
  CarrierQuoteRequest,
  CarrierRateOption,
  ShippingCarrier,
} from '../domain/shipping-carrier.port';

export const ENVIOS_PERROS_CARRIER_NAME = 'envios_perros';
const PREFIX = 'EnviosPerros/';

/** What the carrier needs from `EnviosPerrosClient`; tests fake it. */
export interface EnviosPerrosRatesClient {
  rates(body: unknown, signal?: AbortSignal): Promise<unknown>;
}

export class EnviosPerrosShippingCarrier implements ShippingCarrier {
  readonly name = ENVIOS_PERROS_CARRIER_NAME;

  constructor(
    private readonly client: EnviosPerrosRatesClient,
    private readonly baseUrl: string,
    private readonly readGuard: ReadGuardOptions,
  ) {}

  async quote(
    request: CarrierQuoteRequest,
    signal: AbortSignal,
  ): Promise<CarrierRateOption[]> {
    assertReadAllowed('ENVIOS_PERROS', this.baseUrl, this.readGuard);
    const body = await this.client.rates(
      toEnviosPerrosRateRequest({ ...request, declaredValueCents: null }),
      signal,
    );
    return mapEnviosPerrosRates(body, '', false).map((rate) => ({
      carrier: `${PREFIX}${rate.carrier}`,
      service: rate.service,
      totalCents: rate.costCents,
      etaDays: rate.etaDays,
      rateId: null,
      validUntil: null,
    }));
  }
}
