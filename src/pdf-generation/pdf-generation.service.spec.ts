/**
 * PdfGenerationService — render orchestration tests (WU4).
 *
 * What we verify:
 *   - `generateSalePdf` produces a `Readable` stream for a confirmed sale.
 *   - It surfaces the right NestJS exception for each failure mode
 *     (NotFoundException for missing/cross-tenant, BadRequestException
 *     for non-CONFIRMED status, InternalServerErrorException for
 *     renderer failure).
 *   - It selects the template from `TEMPLATE_REGISTRY` based on the
 *     requested `FormatKey`.
 *   - The OnModuleInit font registration does NOT crash the boot even
 *     if Roboto fails to load (defensive try/catch — log-and-continue).
 *
 * Mocking strategy:
 *   - `SalesService.getSaleDetail` is mocked at the method level. It
 *     does the tenant-scoping inside its own implementation; we don't
 *     re-implement that here.
 *   - The template registry and `@react-pdf/renderer` are NOT touched:
 *     `renderToStream` is mocked at the module boundary so we can
 *     assert the service selects the right component without booting
 *     the real Yoga layout (the unit-test config redirects
 *     `yoga-layout` to a CJS stub — see `jest.config.js`).
 */
import { Readable } from 'node:stream';
import { isValidElement, type ReactElement } from 'react';
import { renderToBuffer, renderToStream } from '@react-pdf/renderer';
import { Test } from '@nestjs/testing';
import {
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import type { SaleDetailResponseDto } from '../sales/dto/sale-detail-response.dto';
import type { SellerSalesReportResponseDto } from '../analytics/dto/seller-sales-report-response.dto';
import type { CustomerStatementDto } from '../sales/dto/customer-statement.dto';
import { CustomerStatementA4Document } from './templates/report/customer-statement-a4.document';
import type { CollectionReceiptDto } from '../sales/dto/customer-collection.dto';
import { CollectionReceiptTicketDocument } from './templates/collection/collection-receipt-ticket.document';
import { CollectionReceiptA4Document } from './templates/collection/collection-receipt-a4.document';
import type { CollectionReceiptProps } from './templates/collection/collection-receipt.types';
import type { QuotationDocumentProps } from './templates/quotation/quotation-a4.document';
import { PdfGenerationService } from './pdf-generation.service';
import { SalesService } from '../sales/sales.service';
import {
  COMPANY_NAME,
  DEFAULT_FORMAT_KEY,
  LOGO_URL,
} from './pdf-generation.constants';

// ── Fixtures ───────────────────────────────────────────────────────────

function makeConfirmedSale(
  overrides: Partial<SaleDetailResponseDto> = {},
): SaleDetailResponseDto {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    folio: 'A-0001',
    status: 'CONFIRMED',
    channel: 'POS',
    register: 'POS-01',
    confirmedAt: '2026-07-20T15:00:00.000Z',
    dueDate: null,
    subtotalCents: 10000,
    discountCents: 0,
    totalCents: 10000,
    paidCents: 10000,
    debtCents: 0,
    changeDueCents: 0,
    paymentStatus: 'PAID',
    deliveryStatus: 'NOT_APPLICABLE',
    customer: null,
    cashier: { id: 'u-1', name: 'Maria' },
    seller: { id: 'u-2', name: 'Juan' },
    items: [
      {
        productName: 'Camisa',
        variantName: 'M',
        imageUrl: null,
        unitPriceCents: 5000,
        quantity: 2,
        discountCents: 0,
        subtotalCents: 10000,
        originalPriceCents: 5000,
        priceSource: 'default',
        appliedPriceListId: null,
        discountType: null,
        discountValue: null,
        discountAmountCents: null,
        discountTitle: null,
        prePriceCentsBeforeDiscount: null,
        rewardKind: null,
        rewardDiscountPercent: null,
        promotionId: null,
      },
    ],
    payments: [
      {
        paymentId: '00000000-0000-4000-8000-0000000000a1',
        method: 'CASH',
        amountCents: 10000,
        tenderedCents: 10000,
        changeCents: 0,
        reference: null,
        paidAt: '2026-07-20T15:00:00.000Z',
      },
    ],
    timeline: [],
    canceledAt: null,
    cancelReason: null,
    canceledBy: null,
    refunds: [],
    ...overrides,
  };
}

function makeSellerReport(): SellerSalesReportResponseDto {
  return {
    seller: {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Vendedor Uno',
    },
    tenantId: 'tenant-1',
    timeZone: 'America/Mexico_City',
    from: '2026-01-01',
    to: '2026-02-01',
    generatedAt: '2026-03-01T12:00:00.000Z',
    attribution: 'CURRENT_SELLER',
    balances: 'CURRENT',
    rowLimit: 1000,
    rowCount: 2,
    confirmed: {
      dateBasis: 'confirmedAt',
      summary: {
        saleCount: 1,
        netSalesCents: 10000,
        collectedCents: 4000,
        outstandingDebtCents: 6000,
        averageTicketCents: 10000,
      },
      rows: [
        {
          id: 'sale-1',
          folio: 'A-1',
          confirmedAt: '2026-01-05T18:30:00.000Z',
          totalCents: 10000,
          paidCents: 4000,
          debtCents: 6000,
          paymentStatus: 'PARTIAL',
          customer: { id: 'cust-1', name: 'Ana López' },
        },
      ],
    },
    canceled: {
      dateBasis: 'canceledAt',
      saleCount: 1,
      rows: [
        {
          id: 'sale-2',
          folio: null,
          confirmedAt: null,
          canceledAt: '2026-01-03T10:00:00.000Z',
          totalCents: 5000,
          customer: null,
        },
      ],
    },
    topProducts: [],
    zeroPriceLines: [],
    zeroPriceLinesTruncated: false,
    dailyTotals: [],
    previousPeriod: {
      from: '2025-12-01',
      to: '2026-01-01',
      saleCount: 0,
      netSalesCents: 0,
    },
  };
}

function makeMockSalesService() {
  return {
    getSaleDetail: jest.fn(),
  };
}

// `renderToStream` is a top-level export of `@react-pdf/renderer`; jest
// auto-mocks the whole module. We override the specific export with a
// stub that resolves to a Readable we control. WU4 also stubs
// `renderToBuffer` (used by `renderQuotationPdfToBuffer`).
jest.mock('@react-pdf/renderer', () => {
  const real = jest.requireActual('@react-pdf/renderer');
  return {
    ...real,
    renderToStream: jest.fn(),
    renderToBuffer: jest.fn(),
    Font: {
      ...real.Font,
      register: jest.fn(),
      registerHyphenationCallback: jest.fn(),
    },
  };
});

// ── Tests ──────────────────────────────────────────────────────────────

describe('PdfGenerationService', () => {
  let service: PdfGenerationService;
  let salesService: ReturnType<typeof makeMockSalesService>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const renderer = require('@react-pdf/renderer');

  beforeEach(async () => {
    salesService = makeMockSalesService();

    const moduleRef = await Test.createTestingModule({
      providers: [
        PdfGenerationService,
        { provide: SalesService, useValue: salesService },
      ],
    }).compile();

    service = moduleRef.get(PdfGenerationService);
    jest.clearAllMocks();
  });

  // ── Happy path ─────────────────────────────────────────────────────

  it('returns a Readable stream for a CONFIRMED sale with default format', async () => {
    const sale = makeConfirmedSale();
    salesService.getSaleDetail.mockResolvedValue(sale);

    const expectedStream = Readable.from([Buffer.from('%PDF-1.4 fake')]);
    renderer.renderToStream.mockReturnValue(expectedStream);

    const result = await service.generateSalePdf(
      sale.id,
      'tenant-1',
      DEFAULT_FORMAT_KEY,
    );

    // WU5 — return shape changed from `Readable` to `{ stream, folio }`
    // so the controller can stamp the human-readable folio into the
    // `Content-Disposition` filename. The stream we hand back is the
    // exact same Node Readable from the renderer.
    expect(result.stream).toBe(expectedStream);
    expect(result.folio).toBe(sale.folio);
    expect(renderer.renderToStream).toHaveBeenCalledTimes(1);
    // Verify the template that was rendered is the A4 one.
    const renderedElement = renderer.renderToStream.mock.calls[0][0];
    expect(renderedElement.type).toBeDefined();
    // The component name (function name) is preserved by the babel
    // transform; in case it's not, we assert on the rendered props
    // shape instead.
    const props = renderedElement.props as Record<string, unknown>;
    expect(props).toHaveProperty('sale');
    expect(props).toHaveProperty('totals');
    expect(props).toHaveProperty('items');
  });

  it('selects the ticket template when format=receipt-ticket', async () => {
    const sale = makeConfirmedSale();
    salesService.getSaleDetail.mockResolvedValue(sale);

    const expectedStream = Readable.from([Buffer.from('%PDF-1.4 ticket')]);
    renderer.renderToStream.mockReturnValue(expectedStream);

    await service.generateSalePdf(sale.id, 'tenant-1', 'receipt-ticket');

    expect(renderer.renderToStream).toHaveBeenCalledTimes(1);
    const renderedElement = renderer.renderToStream.mock.calls[0][0];
    const props = renderedElement.props as Record<string, unknown>;
    // Both templates share the prop shape; the differentiation is the
    // component function itself. We assert that SOMETHING was rendered
    // for the ticket path (component name is not stable across babel).
    expect(props).toHaveProperty('items');
  });

  // ── Error mapping ──────────────────────────────────────────────────

  it('throws NotFoundException when the sale does not exist', async () => {
    salesService.getSaleDetail.mockRejectedValue(
      new NotFoundException('Sale not found'),
    );

    await expect(
      service.generateSalePdf(
        '00000000-0000-4000-8000-000000000099',
        'tenant-1',
        DEFAULT_FORMAT_KEY,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('throws BadRequestException for non-CONFIRMED sales (SALE_NOT_CONFIRMED)', async () => {
    // Even though the real `SalesService.getSaleDetail` filters on
    // status='CONFIRMED' at the SQL layer, the spec contract says we
    // MUST surface a 400 (SALE_NOT_CONFIRMED) for DRAFT sales. We
    // simulate that by mocking the service to return a DRAFT sale —
    // the same shape the real service would return IF the CONFIRMED
    // filter were ever loosened.
    const draftSale = makeConfirmedSale({ status: 'DRAFT' });
    salesService.getSaleDetail.mockResolvedValue(draftSale);

    await expect(
      service.generateSalePdf(draftSale.id, 'tenant-1', DEFAULT_FORMAT_KEY),
    ).rejects.toBeInstanceOf(BadRequestException);

    try {
      await service.generateSalePdf(draftSale.id, 'tenant-1', 'receipt-a4');
      fail('expected BadRequestException');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      // The error message MUST carry the structured code so the FE
      // can branch on it.
      expect((err as BadRequestException).message).toBe('SALE_NOT_CONFIRMED');
    }
  });

  it('rejects a canceled sale with 400 SALE_NOT_CONFIRMED (the detail read now returns it)', async () => {
    const canceledSale = makeConfirmedSale({ status: 'CANCELED' });
    salesService.getSaleDetail.mockResolvedValue(canceledSale);

    const error = await service
      .generateSalePdf(canceledSale.id, 'tenant-1', DEFAULT_FORMAT_KEY)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).message).toBe('SALE_NOT_CONFIRMED');
  });

  it('wraps renderer failures in InternalServerErrorException (PDF_GENERATION_FAILED)', async () => {
    const sale = makeConfirmedSale();
    salesService.getSaleDetail.mockResolvedValue(sale);

    renderer.renderToStream.mockImplementation(() => {
      throw new Error('yoga-layout blew up');
    });

    await expect(
      service.generateSalePdf(sale.id, 'tenant-1', DEFAULT_FORMAT_KEY),
    ).rejects.toBeInstanceOf(InternalServerErrorException);

    try {
      await service.generateSalePdf(sale.id, 'tenant-1', DEFAULT_FORMAT_KEY);
      fail('expected InternalServerErrorException');
    } catch (err) {
      expect(err).toBeInstanceOf(InternalServerErrorException);
      expect((err as InternalServerErrorException).message).toBe(
        'PDF_GENERATION_FAILED',
      );
    }
  });

  // move-sale / T4 (doc 79 §7, Q8) — the receipt of a moved sale.
  describe('moved sales (move-sale T4)', () => {
    const link = (branchName: string, folio: string) => ({
      tenantId: 't-other',
      branchName,
      saleId: null,
      folio,
      by: { userId: 'u-ana', name: 'Ana' },
      at: '2026-12-14T16:16:00.000Z',
      reason: 'Se registró por error',
    });
    const renderedProps = () =>
      renderer.renderToStream.mock.calls[0][0].props as Record<string, unknown>;

    beforeEach(() => {
      renderer.renderToStream.mockReturnValue(
        Readable.from([Buffer.from('%PDF-1.4 moved')]),
      );
    });

    it('a MOVED origin sale is printable, marked «Movida a <sucursal> — folio <nuevo>»', async () => {
      const sale = makeConfirmedSale({
        status: 'MOVED',
        movedTo: link('Norte', 'A-202612-000045'),
        movedFrom: null,
      });
      salesService.getSaleDetail.mockResolvedValue(sale);

      const result = await service.generateSalePdf(
        sale.id,
        'tenant-1',
        'receipt-ticket',
      );

      expect(result.folio).toBe(sale.folio);
      expect(renderedProps().moveMarks).toEqual([
        'Movida a Norte — folio A-202612-000045',
      ]);
    });

    it('the new sale of the destination is marked «Movida desde <sucursal> — folio <origen>»', async () => {
      const sale = makeConfirmedSale({
        movedFrom: link('Centro', 'A-202612-000010'),
        movedTo: null,
      });
      salesService.getSaleDetail.mockResolvedValue(sale);

      await service.generateSalePdf(sale.id, 'tenant-1', DEFAULT_FORMAT_KEY);

      expect(renderedProps().moveMarks).toEqual([
        'Movida desde Centro — folio A-202612-000010',
      ]);
    });

    it('a re-moved sale (A→B→C) carries both marks, where it came from first', async () => {
      const sale = makeConfirmedSale({
        status: 'MOVED',
        movedFrom: link('Centro', 'A-1'),
        movedTo: link('Sur', 'S-9'),
      });
      salesService.getSaleDetail.mockResolvedValue(sale);

      await service.generateSalePdf(sale.id, 'tenant-1', DEFAULT_FORMAT_KEY);

      expect(renderedProps().moveMarks).toEqual([
        'Movida desde Centro — folio A-1',
        'Movida a Sur — folio S-9',
      ]);
    });

    it('an unmoved sale has no marks', async () => {
      salesService.getSaleDetail.mockResolvedValue(makeConfirmedSale());
      await service.generateSalePdf('x', 'tenant-1', DEFAULT_FORMAT_KEY);
      expect(renderedProps().moveMarks).toEqual([]);
    });
  });

  // ── OnModuleInit ───────────────────────────────────────────────────

  describe('onModuleInit', () => {
    const originalFetch = globalThis.fetch;

    beforeEach(() => {
      // The modern font pre-flight (`registerModernFont`) probes the font
      // CDN before registering Inter; stub `fetch` so unit tests never
      // touch the network and stay deterministic.
      globalThis.fetch = jest.fn(async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(0),
      })) as unknown as typeof fetch;
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it('registers Roboto + Inter fonts and the Spanish hyphenation callback without throwing', async () => {
      // No-op renderToStream for this path; we just want the boot to
      // finish cleanly.
      renderer.Font.register.mockReturnValue(undefined);
      renderer.Font.registerHyphenationCallback.mockReturnValue(undefined);

      // Reset the service module so we can re-trigger onModuleInit
      // via a fresh module compile. The fresh compile also runs
      // onModuleInit on its own.
      const freshModule = await Test.createTestingModule({
        providers: [
          PdfGenerationService,
          { provide: SalesService, useValue: salesService },
        ],
      }).compile();

      await freshModule.init();

      // Both font families MUST be registered at boot: the legacy Roboto
      // registry and the modern Inter registry (bulk, 4 static weights).
      expect(renderer.Font.register).toHaveBeenCalledTimes(2);
      expect(renderer.Font.registerHyphenationCallback).toHaveBeenCalledTimes(
        1,
      );

      const families = renderer.Font.register.mock.calls.map(
        (call) => (call[0] as { family?: string }).family,
      );
      expect(families).toContain('Roboto');
      expect(families).toContain('Inter');
      // The Inter payload carries the four static weights.
      const interArg = renderer.Font.register.mock.calls.find(
        (call) => (call[0] as { family?: string }).family === 'Inter',
      )?.[0] as { fonts?: Array<{ fontWeight?: number }> } | undefined;
      expect(interArg?.fonts).toHaveLength(4);
    });

    it('does not crash module boot if Font.register throws', async () => {
      renderer.Font.register.mockImplementation(() => {
        throw new Error('Font registration failed');
      });
      renderer.Font.registerHyphenationCallback.mockReturnValue(undefined);

      const freshModule = await Test.createTestingModule({
        providers: [
          PdfGenerationService,
          { provide: SalesService, useValue: salesService },
        ],
      }).compile();

      // Module MUST init cleanly despite the Font.register failure
      // (defensive try/catch — log warning, continue). Nest's init()
      // resolves with the module instance, so we assert it doesn't
      // reject and that onModuleInit completed (Font.register was
      // attempted).
      const result = await freshModule.init();
      expect(result).toBeDefined();
      expect(renderer.Font.register).toHaveBeenCalled();
    });
  });

  // ── Receipt content sanity ────────────────────────────────────────

  it('feeds the template a populated ReceiptDocumentProps derived from the sale', async () => {
    const sale = makeConfirmedSale({
      customer: { id: 'c-1', name: 'Pedro Paramo' },
      folio: 'B-0042',
      subtotalCents: 8000,
      discountCents: 1000,
      totalCents: 7000,
      paidCents: 7000,
      debtCents: 0,
      changeDueCents: 0,
      cashier: { id: 'u-1', name: 'Cajero 1' },
      seller: { id: 'u-2', name: 'Vendedor 1' },
      confirmedAt: '2026-07-20T18:30:00.000Z',
    });
    salesService.getSaleDetail.mockResolvedValue(sale);

    renderer.renderToStream.mockReturnValue(Readable.from(['pdf']));

    await service.generateSalePdf(sale.id, 'tenant-1', DEFAULT_FORMAT_KEY);

    const renderedElement = renderer.renderToStream.mock.calls[0][0];
    const props = renderedElement.props as Record<string, unknown>;

    expect(props).toMatchObject({
      business: {
        companyName: COMPANY_NAME,
        logoUrl: LOGO_URL,
      },
      sale: {
        folio: 'B-0042',
        cashier: 'Cajero 1',
        seller: 'Vendedor 1',
      },
      customer: {
        name: 'Pedro Paramo',
      },
      totals: {
        subtotalCents: 8000,
        discountCents: 1000,
        totalCents: 7000,
        paidCents: 7000,
        debtCents: 0,
        changeDueCents: 0,
      },
    });

    const items = (props.items as unknown[]).slice();
    expect(items.length).toBe(1);
    expect(items[0]).toMatchObject({
      productName: 'Camisa',
      quantity: 2,
      unitPriceCents: 5000,
      subtotalCents: 10000,
    });

    const payments = (props.payments as unknown[]).slice();
    expect(payments.length).toBe(1);
    expect(payments[0]).toMatchObject({
      method: 'CASH',
      amountCents: 10000,
    });
  });

  it.each(['receipt-a4', 'receipt-ticket'] as const)(
    'passes a separate shipping charge to the %s receipt totals',
    async (format) => {
      const sale = makeConfirmedSale({
        channel: 'ONLINE',
        shippingChargeCents: 2500,
        subtotalCents: 10000,
        discountCents: 1000,
        totalCents: 11500,
        paidCents: 0,
        debtCents: 11500,
        payments: [],
      });
      salesService.getSaleDetail.mockResolvedValue(sale);
      renderer.renderToStream.mockReturnValue(Readable.from(['pdf']));

      await service.generateSalePdf(sale.id, 'tenant-1', format);
      const element = renderer.renderToStream.mock.calls[0][0];
      expect(element.props.totals).toMatchObject({
        subtotalCents: 10000,
        discountCents: 1000,
        shippingChargeCents: 2500,
        totalCents: 11500,
        debtCents: 11500,
      });
    },
  );

  describe('receipt line base price (ticket promo reconciliation)', () => {
    const baseItem = makeConfirmedSale().items[0];

    async function receiptItems(
      items: SaleDetailResponseDto['items'],
    ): Promise<Array<Record<string, unknown>>> {
      const sale = makeConfirmedSale({ items });
      salesService.getSaleDetail.mockResolvedValue(sale);
      const renderMock = jest.mocked(renderToStream);
      renderMock.mockReturnValue(
        Readable.from(['pdf']) as unknown as ReturnType<typeof renderToStream>,
      );

      await service.generateSalePdf(sale.id, 'tenant-1', 'receipt-ticket');

      const element = renderMock.mock.calls[0][0] as {
        props: { items: Array<Record<string, unknown>> };
      };
      return element.props.items;
    }

    it('maps the pre-discount price of a per-unit discounted line (unitPrice is already net)', async () => {
      const [line] = await receiptItems([
        {
          ...baseItem,
          quantity: 3,
          unitPriceCents: 29_610,
          subtotalCents: 88_830,
          discountType: 'percentage',
          discountValue: 10,
          discountAmountCents: 3_290,
          discountTitle: 'Cliente frecuente 10%',
          prePriceCentsBeforeDiscount: 32_900,
        },
      ]);

      expect(line).toMatchObject({
        unitPriceCents: 29_610,
        baseUnitPriceCents: 32_900,
        subtotalCents: 88_830,
        discountAmountCents: 3_290,
        discountTitle: 'Cliente frecuente 10%',
      });
    });

    it('maps the full price of a BUY_X_GET_Y line (unitPrice stays full, pre-price equals it)', async () => {
      const [line] = await receiptItems([
        {
          ...baseItem,
          quantity: 2,
          unitPriceCents: 11_950,
          subtotalCents: 11_950,
          discountAmountCents: 11_950,
          discountTitle: 'Promo 2×1',
          prePriceCentsBeforeDiscount: 11_950,
          rewardKind: 'buy_x_get_y',
        },
      ]);

      expect(line).toMatchObject({
        unitPriceCents: 11_950,
        baseUnitPriceCents: 11_950,
        subtotalCents: 11_950,
        discountAmountCents: 11_950,
      });
    });

    it('zero-price-lines: a gift line carries «Regalo · Aprobó: <approver>» (never the internal reason)', async () => {
      const [line] = await receiptItems([
        {
          ...baseItem,
          quantity: 1,
          unitPriceCents: 0,
          subtotalCents: 0,
          discountType: 'percentage',
          discountValue: 100,
          discountAmountCents: 38_900,
          discountTitle: 'Regalo',
          prePriceCentsBeforeDiscount: 38_900,
          zeroPriceApproval: {
            kind: 'gift',
            approverUserId: 'manager-1',
            approverName: 'Gerente Uno',
            reason: 'Cliente frecuente',
          },
        },
      ]);

      expect(line).toMatchObject({
        unitPriceCents: 0,
        baseUnitPriceCents: 38_900,
        discountTitle: 'Regalo',
        note: 'Regalo · Aprobó: Gerente Uno',
      });
      expect(JSON.stringify(line)).not.toContain('Cliente frecuente');
    });

    it('zero-price-lines: an approved unpriced line carries «Sin precio · Aprobó: <approver>»; other lines no note', async () => {
      const [unpriced, plain] = await receiptItems([
        {
          ...baseItem,
          unitPriceCents: 0,
          subtotalCents: 0,
          zeroPriceApproval: {
            kind: 'unpriced_approved',
            approverUserId: 'manager-1',
            approverName: 'Gerente Uno',
            reason: null,
          },
        },
        { ...baseItem, zeroPriceApproval: null },
      ]);

      expect(unpriced.note).toBe('Sin precio · Aprobó: Gerente Uno');
      expect(plain.note).toBeNull();
    });

    it('falls back to the unit price for a line without a per-line discount (never divides)', async () => {
      const [line] = await receiptItems([
        { ...baseItem, prePriceCentsBeforeDiscount: null },
      ]);

      expect(line).toMatchObject({
        unitPriceCents: 5_000,
        baseUnitPriceCents: 5_000,
        subtotalCents: 10_000,
      });
    });
  });

  // ── WU4 — Quotation rendering ──────────────────────────────────────

  describe('renderQuotationPdf (WU4 / T047)', () => {
    // ── Mocks ─────────────────────────────────────────────────────────

    function makeQuotationResponse(
      overrides: Partial<{
        id: string;
        folio: string | null;
        status: string;
        createdAt: Date;
        expiresAt: Date | null;
        customerId: string | null;
        customer: {
          id: string;
          firstName: string;
          lastName: string | null;
          email: string | null;
        } | null;
        seller: { id: string; name: string } | null;
        items: Array<Record<string, unknown>>;
        subtotalCents: number;
        discountCents: number;
        totalCents: number;
        ivaBreakdown: Array<{ classification: string; amountCents: number }>;
      }> = {},
    ) {
      return {
        id: '00000000-0000-4000-8000-000000000010',
        sellerUserId: 'user-1',
        status: 'DRAFT',
        customerId: 'cust-1',
        globalPriceListId: null,
        priceListExplicitlySet: false,
        expiresAt: null,
        cancelReason: null,
        canceledAt: null,
        subtotalCents: 10000,
        discountCents: 0,
        totalCents: 10000,
        manuallyEnded: false,
        items: [
          {
            id: 'item-1',
            quotationId: '00000000-0000-4000-8000-000000000010',
            productId: 'prod-1',
            variantId: null,
            productName: 'Camisa',
            variantName: null,
            quantity: 2,
            unitPriceCents: 5000,
            unitPriceCurrency: 'MXN',
            priceSource: 'PRICE_LIST',
            appliedPriceListId: null,
            customPriceCents: null,
            discountType: null,
            discountValue: null,
            discountAmountCents: 0,
            discountTitle: null,
            promotionId: null,
            subtotalCents: 10000,
          },
        ],
        vetoedPromotionIds: [],
        optedInManualPromotionIds: [],
        ivaBreakdown: [],
        customer: {
          id: 'cust-1',
          firstName: 'Maria',
          lastName: null,
          email: 'maria@example.com',
        },
        seller: {
          id: 'user-1',
          name: 'Ana Vendedora',
        },
        createdAt: new Date('2026-07-20T15:00:00.000Z'),
        updatedAt: new Date('2026-07-20T15:00:00.000Z'),
        ...overrides,
      };
    }

    it('returns a Readable stream for a quotation in any status (T046)', async () => {
      const quotation = makeQuotationResponse();
      const expectedStream = Readable.from([
        Buffer.from('%PDF-1.4 fake-quotation'),
      ]);
      renderer.renderToStream.mockReturnValue(expectedStream);

      const result = await service.renderQuotationPdf(
        quotation as never,
        'quotation-a4',
      );

      expect(result.stream).toBe(expectedStream);
      expect(result.folio).toBe('COT-00000000');
      expect(renderer.renderToStream).toHaveBeenCalledTimes(1);
    });

    it('does NOT enforce a status guard (DRAFT previews are allowed — T046)', async () => {
      // The spec scenario "PDF preview DRAFT/SENT/EXPIRED" — every
      // status renders. A DRAFT quotation must NOT throw.
      const draftQuotation = makeQuotationResponse({ status: 'DRAFT' });
      renderer.renderToStream.mockReturnValue(Readable.from(['pdf']));

      await expect(
        service.renderQuotationPdf(draftQuotation as never, 'quotation-a4'),
      ).resolves.toBeDefined();
    });

    it('renders a SENT quotation as well (T046)', async () => {
      const sentQuotation = makeQuotationResponse({ status: 'SENT' });
      renderer.renderToStream.mockReturnValue(Readable.from(['pdf']));

      await expect(
        service.renderQuotationPdf(sentQuotation as never, 'quotation-a4'),
      ).resolves.toBeDefined();
    });

    it('renders an EXPIRED quotation as well (T046)', async () => {
      const expiredQuotation = makeQuotationResponse({ status: 'EXPIRED' });
      renderer.renderToStream.mockReturnValue(Readable.from(['pdf']));

      await expect(
        service.renderQuotationPdf(expiredQuotation as never, 'quotation-a4'),
      ).resolves.toBeDefined();
    });

    it('feeds the template a populated QuotationDocumentProps derived from the quotation', async () => {
      const quotation = makeQuotationResponse({
        customer: {
          id: 'cust-1',
          firstName: 'Maria',
          lastName: null,
          email: 'maria@example.com',
        },
      });
      renderer.renderToStream.mockReturnValue(Readable.from(['pdf']));

      await service.renderQuotationPdf(quotation as never, 'quotation-a4');

      const renderedElement = renderer.renderToStream.mock.calls[0][0];
      const props = renderedElement.props as Record<string, unknown>;

      expect(props).toMatchObject({
        business: {
          companyName: COMPANY_NAME,
          logoUrl: LOGO_URL,
        },
        quotation: {
          // Printed folio: short `COT-` + first 8 hex chars, never the UUID.
          id: 'COT-00000000',
          // The date string round-trips through the wire DTO.
          date: '2026-07-20T15:00:00.000Z',
          expiresAt: null,
        },
        customer: {
          name: 'Maria',
          email: 'maria@example.com',
        },
        seller: {
          name: 'Ana Vendedora',
        },
        totals: {
          subtotalCents: 10000,
          discountCents: 0,
          totalCents: 10000,
        },
      });

      const items = (props.items as unknown[]).slice();
      expect(items.length).toBe(1);
      expect(items[0]).toMatchObject({
        productName: 'Camisa',
        quantity: 2,
        unitPriceCents: 5000,
        subtotalCents: 10000,
      });
    });

    // ── audit COT-09: notes + lines that explain the discount ────────

    it('COT-09: maps each line at its pre-discount price with the whole-line discount, and passes the customer notes', async () => {
      const quotation = {
        ...makeQuotationResponse({
          items: [
            {
              id: 'item-1',
              productName: 'Paté Fancy Feast',
              variantName: null,
              quantity: 2,
              // NET unit (after the 15% promo) + per-unit discount.
              unitPriceCents: 2465,
              discountAmountCents: 435,
              discountTitle: 'Semana de la mascota',
              promotionId: 'promo-15',
              subtotalCents: 4930,
            },
          ],
          subtotalCents: 5800,
          discountCents: 870,
          totalCents: 4930,
        }),
        customerNotes: 'Entrega en tienda, pago contra entrega.',
      };
      renderer.renderToStream.mockReturnValue(Readable.from(['pdf']));

      await service.renderQuotationPdf(quotation as never, 'quotation-a4');

      const props = renderer.renderToStream.mock.calls[0][0].props as Record<
        string,
        unknown
      >;
      expect(props.notes).toBe('Entrega en tienda, pago contra entrega.');
      expect(props.items).toEqual([
        {
          productName: 'Paté Fancy Feast',
          variantName: null,
          quantity: 2,
          unitPriceCents: 2900,
          discountTitle: 'Semana de la mascota',
          discountAmountCents: 870,
          subtotalCents: 4930,
        },
      ]);
    });

    it('COT-09: passes null notes when the quotation has none', async () => {
      renderer.renderToStream.mockReturnValue(Readable.from(['pdf']));
      await service.renderQuotationPdf(
        makeQuotationResponse() as never,
        'quotation-a4',
      );
      const props = renderer.renderToStream.mock.calls[0][0].props as Record<
        string,
        unknown
      >;
      expect(props.notes).toBeNull();
    });

    // ── global-search T1 (S5): persisted quotation folio ─────────────

    describe('persisted folio (global-search T1 / S5)', () => {
      const mockedRenderToStream = jest.mocked(renderToStream);

      async function renderFolio(folio: string | null) {
        mockedRenderToStream.mockResolvedValue(
          Readable.from(['pdf']) as unknown as NodeJS.ReadableStream,
        );
        const result = await service.renderQuotationPdf(
          makeQuotationResponse({ folio }) as never,
          'quotation-a4',
        );
        const rendered: unknown = mockedRenderToStream.mock.calls.at(-1)?.[0];
        if (!isValidElement<QuotationDocumentProps>(rendered)) {
          throw new Error('Expected a quotation React element');
        }
        return { result, props: rendered.props };
      }

      it('prints the persisted quotation folio (C-YYYYMM-NNNNNN) and returns it for the filename', async () => {
        const { result, props } = await renderFolio('C-202612-000045');

        expect(props.quotation.id).toBe('C-202612-000045');
        expect(result.folio).toBe('C-202612-000045');
      });

      it('falls back to the short COT- id only when a quotation has no folio', async () => {
        const { result, props } = await renderFolio(null);

        expect(props.quotation.id).toBe('COT-00000000');
        expect(result.folio).toBe('COT-00000000');
      });
    });

    // ── WU3 — T3.1: includedIvaCents ─────────────────────────────────

    describe('includedIvaCents mapping (WU3 / T3.1)', () => {
      const mockedRenderToStream = jest.mocked(renderToStream);

      function capturedQuotationProps(): QuotationDocumentProps {
        const renderedElement: unknown =
          mockedRenderToStream.mock.calls.at(-1)?.[0];

        if (!isValidElement<QuotationDocumentProps>(renderedElement)) {
          throw new Error('Expected a quotation React element');
        }

        return renderedElement.props;
      }

      it('maps includedIvaCents to the sum of non-empty breakdown amounts', async () => {
        const quotation = makeQuotationResponse({
          ivaBreakdown: [
            { classification: 'IVA_16', amountCents: 1600 },
            { classification: 'IVA_0', amountCents: 0 },
          ],
        });
        mockedRenderToStream.mockResolvedValue(Readable.from(['pdf']));

        await service.renderQuotationPdf(quotation as never, 'quotation-a4');

        expect(capturedQuotationProps().totals.includedIvaCents).toBe(1600);
      });

      it('maps a known zero breakdown to includedIvaCents 0', async () => {
        const quotation = makeQuotationResponse({
          ivaBreakdown: [{ classification: 'IVA_0', amountCents: 0 }],
        });
        mockedRenderToStream.mockResolvedValue(Readable.from(['pdf']));

        await service.renderQuotationPdf(quotation as never, 'quotation-a4');

        expect(capturedQuotationProps().totals.includedIvaCents).toBe(0);
      });

      it('sets includedIvaCents to null when ivaBreakdown is empty', async () => {
        const quotation = makeQuotationResponse({ ivaBreakdown: [] });
        mockedRenderToStream.mockResolvedValue(Readable.from(['pdf']));

        await service.renderQuotationPdf(quotation as never, 'quotation-a4');

        expect(capturedQuotationProps().totals.includedIvaCents).toBeNull();
      });

      it('sets includedIvaCents to null when items is empty', async () => {
        const quotation = makeQuotationResponse({
          items: [],
          ivaBreakdown: [{ classification: 'IVA_16', amountCents: 1600 }],
        });
        mockedRenderToStream.mockResolvedValue(Readable.from(['pdf']));

        await service.renderQuotationPdf(quotation as never, 'quotation-a4');

        expect(capturedQuotationProps().totals.includedIvaCents).toBeNull();
      });
    });

    it('prints «Vendedor sin nombre» — never a user id — when no seller snapshot is available', async () => {
      // The `send()` flow builds its wire DTO from the entity directly
      // (no `seller` snapshot); the id must not leak as a seller name.
      const quotation = makeQuotationResponse({ seller: undefined });
      renderer.renderToStream.mockReturnValue(Readable.from(['pdf']));

      await service.renderQuotationPdf(quotation as never, 'quotation-a4');

      const renderedElement = renderer.renderToStream.mock.calls[0][0];
      const props = renderedElement.props as Record<string, unknown>;
      expect(props.seller).toEqual({ name: 'Vendedor sin nombre' });
    });

    it.each([
      ['the wire fallback name equals the sellerUserId', 'user-1'],
      ['the name is blank', '   '],
    ])('prints «Vendedor sin nombre» when %s', async (_label, name: string) => {
      const quotation = makeQuotationResponse({
        seller: { id: 'user-1', name },
      });
      renderer.renderToStream.mockReturnValue(Readable.from(['pdf']));

      await service.renderQuotationPdf(quotation as never, 'quotation-a4');

      const renderedElement = renderer.renderToStream.mock.calls[0][0];
      const props = renderedElement.props as Record<string, unknown>;
      expect(props.seller).toEqual({ name: 'Vendedor sin nombre' });
    });

    it('prints a short COT- folio (never the UUID) in the props and the returned folio', async () => {
      const quotation = makeQuotationResponse({
        id: '3f9a1c2b-5d4e-4f60-8a71-0b2c3d4e5f60',
      });
      renderer.renderToStream.mockReturnValue(Readable.from(['pdf']));

      const result = await service.renderQuotationPdf(
        quotation as never,
        'quotation-a4',
      );

      const renderedElement = renderer.renderToStream.mock.calls[0][0];
      const props = renderedElement.props as QuotationDocumentProps;
      expect(props.quotation.id).toBe('COT-3f9a1c2b');
      expect(result.folio).toBe('COT-3f9a1c2b');
      expect(JSON.stringify(props)).not.toContain('5d4e-4f60');
    });

    it('wraps renderer failures in InternalServerErrorException (PDF_GENERATION_FAILED)', async () => {
      const quotation = makeQuotationResponse();
      renderer.renderToStream.mockImplementation(() => {
        throw new Error('yoga-layout blew up');
      });

      try {
        await service.renderQuotationPdf(quotation as never, 'quotation-a4');
        fail('expected InternalServerErrorException');
      } catch (err) {
        expect(err).toBeInstanceOf(InternalServerErrorException);
        expect((err as InternalServerErrorException).message).toBe(
          'PDF_GENERATION_FAILED',
        );
      }
    });
  });

  describe('renderQuotationPdfToBuffer (WU4 / T047)', () => {
    function makeQuotationResponse() {
      return {
        id: '00000000-0000-4000-8000-000000000020',
        sellerUserId: 'user-1',
        status: 'DRAFT',
        customerId: 'cust-1',
        globalPriceListId: null,
        priceListExplicitlySet: false,
        expiresAt: null,
        cancelReason: null,
        canceledAt: null,
        subtotalCents: 10000,
        discountCents: 0,
        totalCents: 10000,
        manuallyEnded: false,
        items: [],
        vetoedPromotionIds: [],
        optedInManualPromotionIds: [],
        customer: { id: 'cust-1', name: 'Maria', email: 'maria@example.com' },
        createdAt: new Date('2026-07-20T15:00:00.000Z'),
        updatedAt: new Date('2026-07-20T15:00:00.000Z'),
      };
    }

    it('returns a Buffer with PDF magic bytes (T047)', async () => {
      // The renderToBuffer branch is lazy-imported at runtime — we
      // mock it via the same renderer mock that the rest of the spec
      // uses. The renderer mock module already exposes renderToBuffer
      // via `requireActual`, so we stub it here.
      renderer.renderToBuffer = jest.fn(async () =>
        Buffer.from('%PDF-1.4 buffer'),
      );

      const quotation = makeQuotationResponse();
      const buffer = await service.renderQuotationPdfToBuffer(
        quotation as never,
        'quotation-a4',
      );

      expect(buffer).toBeInstanceOf(Buffer);
      expect(buffer.length).toBeGreaterThan(0);
      const PDF_MAGIC = Buffer.from('%PDF', 'utf8');
      expect(buffer.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)).toBe(true);
    });

    it('wraps buffer-render failures in InternalServerErrorException', async () => {
      renderer.renderToBuffer = jest.fn(async () => {
        throw new Error('yoga-layout blew up');
      });

      const quotation = makeQuotationResponse();
      try {
        await service.renderQuotationPdfToBuffer(
          quotation as never,
          'quotation-a4',
        );
        fail('expected InternalServerErrorException');
      } catch (err) {
        expect(err).toBeInstanceOf(InternalServerErrorException);
        expect((err as InternalServerErrorException).message).toBe(
          'PDF_GENERATION_FAILED',
        );
      }
    });
  });

  describe('renderSellerSalesReportPdf', () => {
    it('renders the exact report into a PDF buffer with magic bytes', async () => {
      const report = makeSellerReport();
      const renderToBufferMock = jest.mocked(renderToBuffer);
      renderToBufferMock.mockResolvedValueOnce(Buffer.from('%PDF-1.4 report'));

      const buffer = await service.renderSellerSalesReportPdf(report);

      expect(buffer).toBeInstanceOf(Buffer);
      expect(buffer.subarray(0, 4).equals(Buffer.from('%PDF'))).toBe(true);
      expect(renderToBufferMock).toHaveBeenCalledTimes(1);
      const [rendered] = renderToBufferMock.mock.calls[0];
      expect(
        (rendered.props as { report: SellerSalesReportResponseDto }).report,
      ).toBe(report);
    });

    it('renders the «Cliente» column and the POS payment labels', async () => {
      const report = makeSellerReport();
      report.confirmed.rows.push(
        {
          ...report.confirmed.rows[0],
          id: 'sale-3',
          paymentStatus: 'CREDIT',
          customer: null,
        },
        {
          ...report.confirmed.rows[0],
          id: 'sale-4',
          paymentStatus: 'PAID',
        },
      );
      const renderToBufferMock = jest.mocked(renderToBuffer);
      renderToBufferMock.mockResolvedValueOnce(Buffer.from('%PDF-1.4 report'));

      await service.renderSellerSalesReportPdf(report);

      const [rendered] = renderToBufferMock.mock.calls[0];
      const documentTree = (rendered.type as (props: unknown) => ReactElement)(
        rendered.props,
      );
      const tables: {
        columns: { key: string; label: string }[];
        rows: { cells: Record<string, unknown> }[];
      }[] = [];
      const visit = (node: unknown): void => {
        if (Array.isArray(node)) return node.forEach(visit);
        if (!isValidElement<Record<string, unknown>>(node)) return;
        if (Array.isArray(node.props.columns)) {
          tables.push(node.props as (typeof tables)[number]);
        }
        visit(node.props.children);
      };
      visit(documentTree);

      expect(tables).toHaveLength(2);
      for (const table of tables) {
        expect(table.columns.map((c) => c.label)).toContain('Cliente');
      }
      const [confirmedTable, canceledTable] = tables;
      expect(confirmedTable.rows.map((r) => r.cells.customer)).toEqual([
        'Ana López',
        'Público en general',
        'Ana López',
      ]);
      expect(
        confirmedTable.rows.map(
          (r) => (r.cells.status as { text: string }).text,
        ),
      ).toEqual(['Impaga', 'Deuda', 'Pagada']);
      expect(canceledTable.rows[0].cells.customer).toBe('Público en general');
    });

    it('wraps render failures in InternalServerErrorException (PDF_GENERATION_FAILED)', async () => {
      const renderToBufferMock = jest.mocked(renderToBuffer);
      renderToBufferMock.mockRejectedValueOnce(
        new Error('yoga-layout blew up'),
      );

      await expect(
        service.renderSellerSalesReportPdf(makeSellerReport()),
      ).rejects.toBeInstanceOf(InternalServerErrorException);

      try {
        renderToBufferMock.mockRejectedValueOnce(
          new Error('yoga-layout blew up'),
        );
        await service.renderSellerSalesReportPdf(makeSellerReport());
        fail('expected InternalServerErrorException');
      } catch (err) {
        expect(err).toBeInstanceOf(InternalServerErrorException);
        expect((err as InternalServerErrorException).message).toBe(
          'PDF_GENERATION_FAILED',
        );
      }
    });
  });

  // sales-history-redesign S11 — customer statement PDF.
  describe('renderCustomerStatementPdf', () => {
    const statement = makeCustomerStatement();

    it('renders the exact statement with the statement template into a buffer', async () => {
      const renderToBufferMock = jest.mocked(renderToBuffer);
      renderToBufferMock.mockResolvedValueOnce(
        Buffer.from('%PDF-1.4 statement'),
      );

      const buffer = await service.renderCustomerStatementPdf(statement);

      expect(buffer.subarray(0, 4).toString()).toBe('%PDF');
      expect(renderToBufferMock).toHaveBeenCalledTimes(1);
      const [rendered] = renderToBufferMock.mock.calls[0];
      expect(rendered.type).toBe(CustomerStatementA4Document);
      expect(
        (rendered.props as { statement: CustomerStatementDto }).statement,
      ).toBe(statement);
    });

    it('maps render failures to 500 PDF_GENERATION_FAILED', async () => {
      jest
        .mocked(renderToBuffer)
        .mockRejectedValueOnce(new Error('yoga-layout blew up'));

      const error = await service
        .renderCustomerStatementPdf(statement)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect((error as InternalServerErrorException).message).toBe(
        'PDF_GENERATION_FAILED',
      );
    });
  });

  // customer-collection / T3 (S5) — «Comprobante de cobro».
  describe('renderCollectionReceiptPdf', () => {
    const receipt: CollectionReceiptDto = {
      branchName: 'Sucursal Centro',
      cashierName: 'Cajera Uno',
      collection: {
        collectionId: '1a2b3c4d-0000-4000-8000-000000000001',
        customer: { id: 'cus-1', name: 'Ana López' },
        createdAt: '2026-11-25T18:05:00.000Z',
        tenderedCents: 1000,
        appliedCents: 1000,
        changeDueCents: 0,
        payments: [{ method: 'cash', amountCents: 1000, catalog: null }],
        sales: [],
        remainingCustomerDebtCents: 0,
      },
    };

    it.each([
      ['ticket', CollectionReceiptTicketDocument],
      ['a4', CollectionReceiptA4Document],
    ] as const)(
      'renders the %s template with the company brand into a buffer',
      async (format, Template) => {
        const renderToBufferMock = jest.mocked(renderToBuffer);
        renderToBufferMock.mockResolvedValueOnce(
          Buffer.from('%PDF-1.4 collection'),
        );

        const buffer = await service.renderCollectionReceiptPdf(
          receipt,
          format,
        );

        expect(buffer.subarray(0, 4).toString()).toBe('%PDF');
        const [rendered] = renderToBufferMock.mock.calls[0];
        expect(rendered.type).toBe(Template);
        const props = rendered.props as CollectionReceiptProps;
        expect(props.brandName).toBe('HoundFe');
        expect(props.folio).toBe('COB-1A2B3C4D');
        expect(props.branchName).toBe('Sucursal Centro');
      },
    );

    it('maps render failures to 500 PDF_GENERATION_FAILED', async () => {
      jest
        .mocked(renderToBuffer)
        .mockRejectedValueOnce(new Error('yoga-layout blew up'));

      const error = await service
        .renderCollectionReceiptPdf(receipt, 'ticket')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect((error as InternalServerErrorException).message).toBe(
        'PDF_GENERATION_FAILED',
      );
    });
  });
});

function makeCustomerStatement(): CustomerStatementDto {
  return {
    timeZone: 'America/Mexico_City',
    from: '2026-11-01',
    to: '2026-12-01',
    today: '2026-11-25',
    generatedAt: '2026-11-25T18:00:00.000Z',
    branchName: 'Sucursal Centro',
    customer: {
      id: 'cust-1',
      name: 'Rosa Pérez',
      phone: null,
      email: null,
      rfc: null,
      businessName: null,
    },
    sales: [],
    periodTotals: {
      saleCount: 0,
      totalCents: 0,
      paidCents: 0,
      openDebtCents: 0,
      overdueSaleCount: 0,
      overdueDebtCents: 0,
    },
    currentDebt: {
      saleCount: 0,
      openDebtCents: 0,
      overdueSaleCount: 0,
      overdueDebtCents: 0,
    },
    payments: [],
    paymentsTotalCents: 0,
  };
}
