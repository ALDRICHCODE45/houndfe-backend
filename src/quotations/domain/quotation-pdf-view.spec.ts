/**
 * audit-fixes D16 / D18 — the PDF renderer reads a quotation line as «NET
 * unit price + PER-UNIT discount». A whole-line reward (BUY_X_GET_Y /
 * ADVANCED / capped discount) keeps its unit price full and carries the
 * whole-line saving, so the PDF view splits it into the discounted units
 * and the full-price units — every printed amount stays exact.
 */
import { toQuotationPdfView } from './quotation-pdf-view';
import type { QuotationResponseDto } from '../dto/quotation-response.dto';

const baseItem = {
  id: 'item-1',
  quotationId: 'q-1',
  productId: 'prod-1',
  variantId: null,
  productName: 'Peine',
  variantName: null,
  unitPriceCurrency: 'MXN',
  priceSource: 'PRICE_LIST' as const,
  appliedPriceListId: null,
  customPriceCents: null,
  rewardKind: null,
  rewardDiscountPercent: null,
  rewardUnitCount: null,
  cappedUnits: null,
};

const dto = (items: QuotationResponseDto['items']): QuotationResponseDto =>
  ({ id: 'q-1', items }) as unknown as QuotationResponseDto;

describe('toQuotationPdfView', () => {
  it('keeps plain and per-unit discounted lines untouched', () => {
    const items = [
      {
        ...baseItem,
        quantity: 2,
        unitPriceCents: 5520,
        discountType: 'percentage' as const,
        discountValue: 20,
        discountAmountCents: 1380,
        lineDiscountCents: 2760,
        grossUnitPriceCents: 6900,
        discountTitle: 'Promo 20%',
        promotionId: 'p',
        subtotalCents: 11040,
      },
    ];
    expect(toQuotationPdfView(dto(items)).items).toEqual(items);
  });

  it('splits a capped discount (3 of 5 units at −13.80) into exact printable lines', () => {
    const view = toQuotationPdfView(
      dto([
        {
          ...baseItem,
          quantity: 5,
          unitPriceCents: 6900,
          discountType: 'amount',
          discountValue: 1380,
          discountAmountCents: 4140,
          lineDiscountCents: 4140,
          grossUnitPriceCents: 6900,
          discountTitle: 'Audit Promo Producto 20%',
          promotionId: 'promo-cap',
          subtotalCents: 30360,
          rewardKind: 'CAPPED_DISCOUNT',
          rewardDiscountPercent: 20,
          rewardUnitCount: 3,
          cappedUnits: 2,
        },
      ]),
    );
    expect(
      view.items.map((i) => ({
        quantity: i.quantity,
        unitPriceCents: i.unitPriceCents,
        discountAmountCents: i.discountAmountCents,
        discountTitle: i.discountTitle,
      })),
    ).toEqual([
      {
        quantity: 3,
        unitPriceCents: 5520,
        discountAmountCents: 1380,
        discountTitle: 'Audit Promo Producto 20%',
      },
      {
        quantity: 2,
        unitPriceCents: 6900,
        discountAmountCents: 0,
        discountTitle: null,
      },
    ]);
    // Σ printed (gross − discount) equals the NET line.
    const net = view.items.reduce(
      (sum, i) => sum + i.unitPriceCents * i.quantity,
      0,
    );
    expect(net).toBe(30360);
  });

  it('a reward covering every unit prints one line (free units at $0.00)', () => {
    const view = toQuotationPdfView(
      dto([
        {
          ...baseItem,
          quantity: 1,
          unitPriceCents: 6900,
          discountType: 'amount',
          discountValue: 6900,
          discountAmountCents: 6900,
          lineDiscountCents: 6900,
          grossUnitPriceCents: 6900,
          discountTitle: '2x1',
          promotionId: 'promo-2x1',
          subtotalCents: 0,
          rewardKind: 'BUY_X_GET_Y',
          rewardDiscountPercent: 100,
          rewardUnitCount: 1,
        },
      ]),
    );
    expect(view.items).toHaveLength(1);
    expect(view.items[0]).toMatchObject({
      quantity: 1,
      unitPriceCents: 0,
      discountAmountCents: 6900,
    });
  });
});
