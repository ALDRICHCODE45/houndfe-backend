/**
 * audit-fixes COT-16 — `quotations.sentAt`: stamped by `send()`, and by a
 * conversion to sale when the quotation was never sent; carried through
 * every status copy and answered on the wire.
 */
import { Quotation, type QuotationStatus } from './quotation.entity';

const PAST = new Date('2026-11-01T00:00:00.000Z');
const SENT_AT = new Date('2026-12-01T10:00:00.000Z');
const CONVERTED_AT = new Date('2026-12-02T10:00:00.000Z');

const quotation = (
  status: QuotationStatus,
  overrides: Partial<Parameters<typeof Quotation.fromPersistence>[0]> = {},
) =>
  Quotation.fromPersistence({
    id: 'q-1',
    sellerUserId: 'seller-1',
    customerId: null,
    globalPriceListId: null,
    priceListExplicitlySet: false,
    status,
    expiresAt: null,
    cancelReason: null,
    subtotalCents: 1_000,
    discountCents: 0,
    totalCents: 1_000,
    manuallyEnded: false,
    items: [
      {
        id: 'item-1',
        quotationId: 'q-1',
        productId: 'prod-1',
        variantId: null,
        productName: 'Producto',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1_000,
      },
    ],
    vetoedPromotionIds: [],
    optedInManualPromotionIds: [],
    createdAt: PAST,
    updatedAt: PAST,
    ...overrides,
  });

describe('Quotation sentAt (COT-16)', () => {
  it('a draft has no sentAt; send() stamps it and the wire answers it', () => {
    const draft = quotation('DRAFT');
    expect(draft.sentAt).toBeNull();
    expect(draft.toResponse().sentAt).toBeNull();

    const sent = draft.send(SENT_AT);

    expect(sent.sentAt).toEqual(SENT_AT);
    expect(sent.toResponse().sentAt).toEqual(SENT_AT);
  });

  it('a conversion keeps the send instant of a sent quotation', () => {
    const sent = quotation('SENT', { sentAt: SENT_AT });
    const converted = sent.markConvertedToSale('sale-1', CONVERTED_AT);
    expect(converted.sentAt).toEqual(SENT_AT);
  });

  it('a conversion of a never-sent draft stamps sentAt with the conversion instant', () => {
    const converted = quotation('DRAFT').markConvertedToSale(
      'sale-1',
      CONVERTED_AT,
    );
    expect(converted.sentAt).toEqual(CONVERTED_AT);
  });

  it('a cancellation carries sentAt', () => {
    const cancelled = quotation('SENT', { sentAt: SENT_AT }).cancel(
      'CUSTOMER_REQUEST',
    );
    expect(cancelled.sentAt).toEqual(SENT_AT);
  });
});
