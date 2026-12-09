/**
 * pos-orders-shipping / T2–T3 — the binding of a POS quote to its draft,
 * shared by the selection / adjustment (T2) and the order charge (T3):
 * expiry (`409 SHIPPING_QUOTE_EXPIRED {expiredAt}`) and staleness against the
 * draft as it is now (`409 SHIPPING_QUOTE_STALE {changed}`), contract §2.3,
 * §3.1, §10.5.
 */
import { HttpStatus } from '@nestjs/common';
import {
  findQuoteStaleness,
  posCreditLines,
  type PosCreditLine,
  type PosQuotePackage,
} from '../../shipping/pos-quotes/domain/pos-quote';
import type { QuoteDestination } from '../../shipping/quotes/domain/shipping-quote-binding';
import { shippingHttpError } from '../../shipping/shipping-http-error';
import type { Sale } from '../domain/sale.entity';

/** The stored quote columns the binding reads. */
export interface PosQuoteBindingRow {
  lines: unknown;
  destination: unknown;
  declaredValueCents: number | null;
  package: unknown;
  expiresAt: Date;
}

/** POS draft prices (net of line and order discounts) → credit lines. */
export function orderCreditLines(sale: Sale): PosCreditLine[] {
  return posCreditLines(
    sale.items.map((item) => ({
      productId: item.productId,
      variantId: item.variantId,
      // bulk-selling / T3 (S8): a by-weight line (grams) is ONE piece for
      // per-piece shipping support; packs and units count as before.
      quantity: (item.quantityScale ?? 1) === 1 ? item.quantity : 1,
      netCents:
        item.subtotalCents -
        (item.isBuyXGetYReward() ? (item.discountAmountCents ?? 0) : 0),
    })),
    sale.appliedOrderPromotion?.discountAmountCents ?? 0,
  );
}

export function assertQuoteNotExpired(
  quote: Pick<PosQuoteBindingRow, 'expiresAt'>,
  now: Date,
): void {
  if (now.getTime() >= quote.expiresAt.getTime()) {
    throw shippingHttpError(
      HttpStatus.CONFLICT,
      'SHIPPING_QUOTE_EXPIRED',
      'The shipping quote expired; quote again',
      { expiredAt: quote.expiresAt.toISOString() },
    );
  }
}

/**
 * Throws `409 SHIPPING_QUOTE_STALE {changed}` when the lines, the destination
 * or (for a BOX package, only while the lines are unchanged) the box no
 * longer match the quote. `currentBox` resolves the box the draft would get
 * now, or null when it cannot be built (missing packaging, nothing fits).
 */
export async function assertQuoteFresh(
  quote: PosQuoteBindingRow,
  current: { lines: PosCreditLine[]; destination: QuoteDestination },
  currentBox: () => Promise<PosQuotePackage | null>,
): Promise<void> {
  // SAFETY: POS quote JSON columns are written only by the POS order store
  // (`PosOrderWriter.insertQuote`) from the shapes they are read back as.
  const stored = {
    lines: quote.lines as PosCreditLine[],
    destination: quote.destination as QuoteDestination,
    declaredValueCents: quote.declaredValueCents,
    package: quote.package as PosQuotePackage,
  };
  const changed = findQuoteStaleness(stored, current);
  // The box follows the lines: re-checked only when the lines did not
  // change (a new box catalog or packaging data). An override is fixed.
  if (!changed.includes('LINES') && stored.package.source === 'BOX') {
    const box = await currentBox();
    if (
      box === null ||
      findQuoteStaleness(stored, { ...current, package: box }).includes(
        'PACKAGE',
      )
    ) {
      changed.push('PACKAGE');
    }
  }
  if (changed.length > 0) {
    throw shippingHttpError(
      HttpStatus.CONFLICT,
      'SHIPPING_QUOTE_STALE',
      'The draft changed since the quote; quote again',
      { changed },
    );
  }
}
