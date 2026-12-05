/**
 * audit-fixes D16 / D18 — the quotation as the PDF renderer reads it.
 *
 * `PdfGenerationService.buildQuotationProps` reads every line as «NET unit
 * price + PER-UNIT discount» (`gross = unitPriceCents + discountAmountCents`,
 * `line discount = discountAmountCents × quantity`). A whole-line reward
 * line (BUY_X_GET_Y / ADVANCED / CAPPED_DISCOUNT — `rewardKind` set) keeps
 * its unit price FULL and carries the WHOLE-line saving instead, which that
 * reading would misprint. The reward is always `discountValue` (per-unit
 * saving) × `rewardUnitCount` units, so the line splits exactly into:
 *   - the discounted units: NET unit `gross − discountValue`, per-unit
 *     discount `discountValue`, the promotion title;
 *   - the remaining units at full price, no discount.
 * Totals are untouched (they already include rewards and the ORDER
 * promotion), and Σ printed lines still equals «Subtotal».
 */
import type {
  QuotationItemResponseDto,
  QuotationResponseDto,
} from '../dto/quotation-response.dto';

function splitRewardLine(
  item: QuotationItemResponseDto,
): QuotationItemResponseDto[] {
  const perUnit = item.discountValue ?? 0;
  const units = item.rewardUnitCount ?? 0;
  const gross = item.unitPriceCents;
  if (
    perUnit <= 0 ||
    units <= 0 ||
    units > item.quantity ||
    perUnit * units !== item.discountAmountCents ||
    perUnit > gross
  ) {
    // Defensive (inconsistent legacy data): print the whole line at full
    // price with the whole saving spread per unit only when exact.
    if (item.discountAmountCents % item.quantity === 0) {
      const share = item.discountAmountCents / item.quantity;
      return [
        {
          ...item,
          unitPriceCents: gross - share,
          discountAmountCents: share,
        },
      ];
    }
    return [item];
  }
  const discounted: QuotationItemResponseDto = {
    ...item,
    quantity: units,
    unitPriceCents: gross - perUnit,
    discountAmountCents: perUnit,
    lineDiscountCents: perUnit * units,
    subtotalCents: (gross - perUnit) * units,
  };
  const rest = item.quantity - units;
  if (rest === 0) return [discounted];
  return [
    discounted,
    {
      ...item,
      quantity: rest,
      unitPriceCents: gross,
      discountType: null,
      discountValue: null,
      discountAmountCents: 0,
      lineDiscountCents: 0,
      discountTitle: null,
      subtotalCents: gross * rest,
    },
  ];
}

export function toQuotationPdfView(
  quotation: QuotationResponseDto,
): QuotationResponseDto {
  // No reward line → the very same DTO (nothing to adapt).
  if (!quotation.items?.some((item) => item.rewardKind)) return quotation;
  return {
    ...quotation,
    items: quotation.items.flatMap((item) =>
      item.rewardKind ? splitRewardLine(item) : [item],
    ),
  };
}
