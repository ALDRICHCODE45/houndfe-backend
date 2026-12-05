/**
 * global-search / T5 (S10) — `quotationFolio` next to `quotationId` on the
 * sale responses (draft + mutations). Present (string or null for a legacy
 * quotation without folio) only when the sale was born from a quotation;
 * absent otherwise.
 */
import { Sale } from './sale.entity';

const at = new Date('2026-12-05T16:00:00.000Z');

function persisted(
  extra: {
    sourceQuotationId?: string | null;
    sourceQuotationFolio?: string | null;
  } = {},
): Sale {
  return Sale.fromPersistence({
    id: 'sale-1',
    userId: 'cashier',
    status: 'DRAFT',
    items: [],
    createdAt: at,
    updatedAt: at,
    ...extra,
  });
}

describe('Sale.toResponse — quotationFolio (S10)', () => {
  it('exposes the quotation folio next to quotationId', () => {
    const response = persisted({
      sourceQuotationId: 'quote-1',
      sourceQuotationFolio: 'C-202612-000045',
    }).toResponse();

    expect(response.quotationId).toBe('quote-1');
    expect(response.quotationFolio).toBe('C-202612-000045');
  });

  it('exposes quotationFolio: null for a legacy quotation without folio', () => {
    const response = persisted({
      sourceQuotationId: 'quote-1',
      sourceQuotationFolio: null,
    }).toResponse();

    expect(response.quotationId).toBe('quote-1');
    expect(response).toHaveProperty('quotationFolio', null);
  });

  it('defaults quotationFolio to null when only the id was hydrated', () => {
    const response = persisted({ sourceQuotationId: 'quote-1' }).toResponse();

    expect(response).toHaveProperty('quotationFolio', null);
  });

  it('omits both keys when the sale was not created from a quotation', () => {
    const response = persisted().toResponse();

    expect(response).not.toHaveProperty('quotationId');
    expect(response).not.toHaveProperty('quotationFolio');
    expect(
      Sale.create({ id: 's', userId: 'u' }).toResponse(),
    ).not.toHaveProperty('quotationFolio');
  });
});
