/**
 * audit-fixes-backend / CLIENTES-15 — the «Comprobante de cobro» ticket and A4
 * download with different names (the second no longer overwrites the first)
 * and carry the customer's name.
 */
import type { PdfGenerationService } from '../pdf-generation/pdf-generation.service';
import type { CollectionReadService } from './collection-read.service';
import {
  buildCollectionReceiptPdfFilename,
  CollectionReceiptPdfController,
} from './collection-receipt-pdf.controller';
import type { CollectionReceiptDto } from './dto/customer-collection.dto';

const ID = 'a0dcf33c-0000-4000-8000-000000000001';

function receipt(
  customer: { id: string; name: string } | null,
): CollectionReceiptDto {
  return {
    collection: { collectionId: ID, customer },
    branchName: 'Centro',
    cashierName: null,
  } as unknown as CollectionReceiptDto;
}

describe('buildCollectionReceiptPdfFilename (CLIENTES-15)', () => {
  it('ticket and A4 of the same collection get different names', () => {
    const r = receipt({ id: 'c', name: 'Ana López' });
    const ticket = buildCollectionReceiptPdfFilename(r, 'ticket');
    const a4 = buildCollectionReceiptPdfFilename(r, 'a4');
    expect(ticket).toBe(
      'Comprobante de cobro - Ana López - a0dcf33c - ticket.pdf',
    );
    expect(a4).toBe('Comprobante de cobro - Ana López - a0dcf33c - A4.pdf');
    expect(ticket).not.toBe(a4);
  });

  it('deleted customer (null) or unusable name → no name part', () => {
    expect(buildCollectionReceiptPdfFilename(receipt(null), 'ticket')).toBe(
      'Comprobante de cobro - a0dcf33c - ticket.pdf',
    );
    expect(
      buildCollectionReceiptPdfFilename(
        receipt({ id: 'c', name: ' ​ ' }),
        'a4',
      ),
    ).toBe('Comprobante de cobro - a0dcf33c - A4.pdf');
  });

  it('sanitizes the customer name (no quotes or separators)', () => {
    expect(
      buildCollectionReceiptPdfFilename(
        receipt({ id: 'c', name: 'a"b/c\r\n' }),
        'ticket',
      ),
    ).toBe('Comprobante de cobro - a-b-c - a0dcf33c - ticket.pdf');
  });
});

describe('CollectionReceiptPdfController (CLIENTES-15)', () => {
  it('sends the PDF with a per-format, customer-named attachment', async () => {
    const pdf = Buffer.from('%PDF-1.3');
    const collections = {
      getReceipt: jest
        .fn()
        .mockResolvedValue(receipt({ id: 'c', name: 'Ana López' })),
    };
    const pdfService = {
      renderCollectionReceiptPdf: jest.fn().mockResolvedValue(pdf),
    };
    const controller = new CollectionReceiptPdfController(
      collections as unknown as CollectionReadService,
      pdfService as unknown as PdfGenerationService,
    );
    const res = { set: jest.fn(), send: jest.fn() };
    await controller.receiptPdf(ID, 'a4', res as never);

    expect(res.set).toHaveBeenCalledWith({
      'Content-Type': 'application/pdf',
      'Content-Disposition':
        'attachment; filename="Comprobante de cobro - Ana Lopez - a0dcf33c - A4.pdf"; ' +
        "filename*=UTF-8''Comprobante%20de%20cobro%20-%20Ana%20L%C3%B3pez%20-%20a0dcf33c%20-%20A4.pdf",
      'Cache-Control': 'no-store',
    });
    expect(res.send).toHaveBeenCalledWith(pdf);
  });
});
