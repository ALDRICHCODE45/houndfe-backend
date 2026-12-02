/**
 * pos-orders-shipping / T2 (S3, S3b, S10) — asks every connected provider
 * for all its rates, in parallel, each bounded by one timeout.
 *
 * - A provider that is not configured → `PROVIDER_NOT_CONNECTED`.
 * - Production read guard (contract §11.6): a provider whose base URL is not
 *   its staging host is never called from a non-production process unless
 *   SHIPPING_ALLOW_PRODUCTION_READS=true → `PRODUCTION_BLOCKED_IN_NON_PRODUCTION`.
 * - A provider that fails, times out or cannot read the destination is
 *   listed in `unavailable`; the others still answer (contract §2.2).
 * - A provider that answers zero usable options → `NO_RATES` with
 *   `details.rejections` (the refused rates it listed, verbatim, deduplicated,
 *   at most 10; `[]` when it listed none).
 * - Client abort (S3b): the caller signal aborts every provider call and poll
 *   at once and the whole quote rejects with `QuoteAbortedError` (nothing is
 *   stored).
 */
import { Logger } from '@nestjs/common';
import {
  isProductionCallAllowed,
  PRODUCTION_BLOCKED_IN_NON_PRODUCTION,
} from '../../providers/domain/production-guard';
import {
  deriveProviderEnvironment,
  ShippingProviderError,
  type ShippingProviderCode,
} from '../../providers/domain/shipping-provider';
import {
  boundRejections,
  POS_SHIPPING_PROVIDERS,
  ProviderQuoteUnavailableError,
  type ProviderQuoteRequest,
  type ProviderRateRejection,
  type ProviderRate,
  type ShippingLabelProvider,
  type UnavailableProvider,
} from '../domain/shipping-label-provider.port';

export class QuoteAbortedError extends Error {
  override name = 'QuoteAbortedError';

  constructor() {
    super('The shipping quote was aborted by the client');
  }
}

export interface QuoteAllProvidersOptions {
  /** Bound of one provider (creation + polling for Skydropx). */
  timeoutMs: number;
  /** Raw NODE_ENV; absent counts as non-production (guard fails closed). */
  nodeEnv: string | null | undefined;
  /** Raw SHIPPING_ALLOW_PRODUCTION_READS; only `'true'` enables. */
  allowProductionReads: string | null | undefined;
  /** Client abort (S3b). */
  signal?: AbortSignal;
}

export interface QuoteAllProvidersResult {
  rates: Array<{ provider: ShippingProviderCode; rate: ProviderRate }>;
  unavailable: UnavailableProvider[];
}

class ProviderTimeoutError extends Error {}

const logger = new Logger('PosShippingQuote');

async function askProvider(
  provider: ShippingLabelProvider,
  request: ProviderQuoteRequest,
  timeoutMs: number,
  parent: AbortSignal | undefined,
): Promise<ProviderRate[]> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parent?.reason);
  parent?.addEventListener('abort', onParentAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  const bounded = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      // Settle first: an adapter that answers on abort must lose the race.
      reject(new ProviderTimeoutError());
      controller.abort();
    }, timeoutMs);
    parent?.addEventListener('abort', () => reject(new QuoteAbortedError()), {
      once: true,
    });
  });
  try {
    return await Promise.race([
      provider.quoteAll(request, controller.signal),
      bounded,
    ]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onParentAbort);
  }
}

function noRates(
  provider: ShippingProviderCode,
  rejections: readonly ProviderRateRejection[],
): UnavailableProvider {
  return {
    provider,
    reason: 'NO_RATES',
    details: { rejections: boundRejections(rejections) },
  };
}

function unavailableOf(
  provider: ShippingProviderCode,
  error: unknown,
): UnavailableProvider {
  if (error instanceof ProviderQuoteUnavailableError) {
    const details = error.details;
    if ('rejections' in details) return noRates(provider, details.rejections);
    return {
      provider,
      reason: 'NEIGHBORHOOD_NOT_RECOGNIZED',
      neighborhood: details.neighborhood,
      suggestions: details.suggestions,
    };
  }
  if (
    error instanceof ProviderTimeoutError ||
    (error instanceof ShippingProviderError &&
      error.code === 'PROVIDER_TIMEOUT')
  ) {
    return { provider, reason: 'PROVIDER_TIMEOUT' };
  }
  // EP audit — the provider's own text of a refusal (e.g. a 422 rule).
  if (error instanceof ShippingProviderError && error.providerMessage) {
    return {
      provider,
      reason: 'PROVIDER_ERROR',
      details: { status: error.status, message: error.providerMessage },
    };
  }
  return { provider, reason: 'PROVIDER_ERROR' };
}

export async function quoteAllProviders(
  providers: readonly ShippingLabelProvider[],
  request: ProviderQuoteRequest,
  options: QuoteAllProvidersOptions,
): Promise<QuoteAllProvidersResult> {
  if (options.signal?.aborted) throw new QuoteAbortedError();
  const unavailable: UnavailableProvider[] = [];
  const asked: ShippingLabelProvider[] = [];
  for (const code of POS_SHIPPING_PROVIDERS) {
    const provider = providers.find((p) => p.provider === code);
    if (!provider) {
      unavailable.push({ provider: code, reason: 'PROVIDER_NOT_CONNECTED' });
      continue;
    }
    const allowed = isProductionCallAllowed({
      providerEnvironment: deriveProviderEnvironment(code, provider.baseUrl),
      nodeEnv: options.nodeEnv,
      allowFlag: options.allowProductionReads,
    });
    if (!allowed) {
      logger.warn(
        `${code} quote skipped: ${PRODUCTION_BLOCKED_IN_NON_PRODUCTION}`,
      );
      unavailable.push({
        provider: code,
        reason: PRODUCTION_BLOCKED_IN_NON_PRODUCTION,
      });
      continue;
    }
    asked.push(provider);
  }

  const settled = await Promise.allSettled(
    asked.map((provider) =>
      askProvider(provider, request, options.timeoutMs, options.signal),
    ),
  );
  if (options.signal?.aborted) throw new QuoteAbortedError();

  const rates: QuoteAllProvidersResult['rates'] = [];
  settled.forEach((result, index) => {
    const code = asked[index].provider;
    if (result.status === 'fulfilled' && result.value.length > 0) {
      for (const rate of result.value) rates.push({ provider: code, rate });
      return;
    }
    // Answered with zero options: never silent (live 2026-12-01).
    const entry =
      result.status === 'fulfilled'
        ? noRates(code, [])
        : unavailableOf(code, result.reason);
    // Codes only: provider messages may echo addresses.
    logger.warn(`${code} quote unavailable: ${entry.reason}`);
    unavailable.push(entry);
  });
  // Stable order: the POS display order of providers.
  unavailable.sort(
    (a, b) =>
      POS_SHIPPING_PROVIDERS.indexOf(a.provider) -
      POS_SHIPPING_PROVIDERS.indexOf(b.provider),
  );
  return { rates, unavailable };
}
