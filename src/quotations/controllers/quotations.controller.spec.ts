/**
 * QuotationsController — HTTP Layer Tests.
 *
 * WU2 covers the suite-style assertions for the WU2 routes (openDraft,
 * findAll, findOne, assignCustomer, setPriceList).
 * WU3 adds the items/promotions/expiry/cancel routes. Each test mocks
 * the service and asserts the controller passes args through correctly.
 */
import { QuotationsController } from './quotations.controller';
import type { QuotationsService } from '../application/quotations.service';
import type { PdfGenerationService } from '../../pdf-generation/pdf-generation.service';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { HEADERS_METADATA } from '@nestjs/common/constants';

function makeMockService() {
  return {
    openDraft: jest.fn(),
    assignCustomer: jest.fn(),
    assignSeller: jest.fn(),
    setPriceList: jest.fn(),
    addItem: jest.fn(),
    updateItemQuantity: jest.fn(),
    removeItem: jest.fn(),
    overrideItemPrice: jest.fn(),
    applyManualPromotion: jest.fn(),
    removeManualPromotion: jest.fn(),
    vetoPromotion: jest.fn(),
    optInPromotion: jest.fn(),
    setExpiry: jest.fn(),
    setTaxRate: jest.fn(),
    cancel: jest.fn(),
    send: jest.fn(),
    findOne: jest.fn(),
    findAll: jest.fn(),
  };
}

function makeMockPdfService() {
  return {
    renderQuotationPdf: jest.fn(),
  };
}

function makeMockUser(userId: string): AuthenticatedUser {
  return {
    userId,
    email: `${userId}@test.com`,
    tenantId: null,
    tenantSlug: null,
    isSuperAdmin: false,
  };
}

describe('QuotationsController', () => {
  let service: ReturnType<typeof makeMockService>;
  let controller: QuotationsController;

  beforeEach(() => {
    service = makeMockService();
    // SAFETY: this mock is a complete controller-facing stand-in — it provides
    // every `QuotationsService` method that the controller routes exercised by
    // this suite delegate to (`openDraft`, `findAll`, `findOne`, `assignCustomer`,
    // `assignSeller`, `setPriceList`, the item/promotion/expiry/cancel routes and
    // `send`), each as a `jest.fn()` so assertions can inspect the calls. The mock
    // intentionally omits service methods and constructor dependencies the tests
    // never reach, so these narrow casts are safe at the construction boundary.
    const pdfService = makeMockPdfService();
    controller = new QuotationsController(
      service as unknown as QuotationsService,
      pdfService as unknown as PdfGenerationService,
    );
  });

  describe('POST /quotations/drafts', () => {
    it('passes (userId, dto) through to service.openDraft', async () => {
      const mockDraft = {
        id: 'q-1',
        sellerUserId: 'user-1',
        status: 'DRAFT',
        customerId: null,
        globalPriceListId: null,
      };
      service.openDraft.mockResolvedValue(mockDraft);
      const user = makeMockUser('user-1');

      const result = await controller.openDraft({}, user);

      expect(service.openDraft).toHaveBeenCalledWith('user-1', {});
      expect(result).toEqual(mockDraft);
    });

    it('forwards create-quotation dto fields', async () => {
      service.openDraft.mockResolvedValue({});
      const user = makeMockUser('user-1');
      const dto = { customerId: 'cust-1', globalPriceListId: 'gpl-1' };

      await controller.openDraft(dto, user);

      expect(service.openDraft).toHaveBeenCalledWith('user-1', dto);
    });
  });

  describe('GET /quotations', () => {
    it('passes the query down to service.findAll', async () => {
      service.findAll.mockResolvedValue({
        data: [],
        pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
      });
      const query = {
        page: 1,
        limit: 20,
        status: 'DRAFT',
        customerId: 'cust-1',
      };

      await controller.list(query as never);

      expect(service.findAll).toHaveBeenCalledWith(query);
    });
  });

  describe('GET /quotations/:id', () => {
    it('passes the id down to service.findOne', async () => {
      const detail = { id: 'q-1', status: 'DRAFT' };
      service.findOne.mockResolvedValue(detail);

      const result = await controller.detail('q-1');

      expect(service.findOne).toHaveBeenCalledWith('q-1');
      expect(result).toEqual(detail);
    });
  });

  describe('PUT /quotations/drafts/:id/customer', () => {
    it('passes (id, dto) to service.assignCustomer', async () => {
      service.assignCustomer.mockResolvedValue({ id: 'q-1' });
      const dto = { customerId: 'cust-1' };

      const result = await controller.assignCustomer('q-1', dto);

      expect(service.assignCustomer).toHaveBeenCalledWith('q-1', dto);
      expect(result).toEqual({ id: 'q-1' });
    });
  });

  describe('PUT /quotations/drafts/:id/seller', () => {
    it('passes (id, dto) to service.assignSeller', async () => {
      service.assignSeller.mockResolvedValue({
        id: 'q-1',
        sellerUserId: 'seller-2',
        seller: { id: 'seller-2', name: 'Pedro Pérez' },
      });
      const dto = { sellerUserId: 'seller-2' };

      const result = await controller.assignSeller('q-1', dto);

      expect(service.assignSeller).toHaveBeenCalledWith('q-1', dto);
      expect(result).toEqual({
        id: 'q-1',
        sellerUserId: 'seller-2',
        seller: { id: 'seller-2', name: 'Pedro Pérez' },
      });
    });

    it('lets service errors propagate (no swallowing)', async () => {
      // The DomainExceptionFilter maps QuotationNotFoundError /
      // QuotationSellerNotFoundError → 404 and QuotationNotDraftError
      // → 409. The controller is a thin pass-through.
      service.assignSeller.mockRejectedValue(new Error('boom'));

      await expect(
        controller.assignSeller('q-1', { sellerUserId: 'seller-2' }),
      ).rejects.toThrow('boom');
    });
  });

  describe('PUT /quotations/drafts/:id/price-list', () => {
    it('passes (id, dto) to service.setPriceList', async () => {
      service.setPriceList.mockResolvedValue({ id: 'q-1' });
      const dto = { globalPriceListId: 'gpl-mayoreo' };

      const result = await controller.setPriceList('q-1', dto);

      expect(service.setPriceList).toHaveBeenCalledWith('q-1', dto);
      expect(result).toEqual({ id: 'q-1' });
    });
  });

  describe('Item endpoints (T037)', () => {
    it('POST /quotations/drafts/:id/items delegates to addItem', async () => {
      service.addItem.mockResolvedValue({ id: 'q-1', items: [] });
      const dto = { productId: 'prod-1', quantity: 2 };

      const result = await controller.addItem('q-1', dto);

      expect(service.addItem).toHaveBeenCalledWith('q-1', dto);
      expect(result).toEqual({ id: 'q-1', items: [] });
    });

    it('PATCH /quotations/drafts/:id/items/:itemId/quantity delegates to updateItemQuantity', async () => {
      service.updateItemQuantity.mockResolvedValue({ id: 'q-1' });
      const dto = { quantity: 5 };

      const result = await controller.updateItemQuantity('q-1', 'item-1', dto);

      expect(service.updateItemQuantity).toHaveBeenCalledWith(
        'q-1',
        'item-1',
        dto,
      );
      expect(result).toEqual({ id: 'q-1' });
    });

    it('DELETE /quotations/drafts/:id/items/:itemId delegates to removeItem', async () => {
      service.removeItem.mockResolvedValue({ id: 'q-1' });

      const result = await controller.removeItem('q-1', 'item-1');

      expect(service.removeItem).toHaveBeenCalledWith('q-1', 'item-1');
      expect(result).toEqual({ id: 'q-1' });
    });

    it('PATCH /quotations/drafts/:id/items/:itemId/price delegates to overrideItemPrice', async () => {
      service.overrideItemPrice.mockResolvedValue({ id: 'q-1' });
      // audit D17 — the approval pair rides along with the acting user.
      const dto = {
        unitPriceCents: 2000,
        reason: 'Cliente mayorista',
        approval: { approverUserId: 'mgr-1', pin: '1234' },
      };

      const result = await controller.overrideItemPrice('q-1', 'item-1', dto, {
        userId: 'user-1',
      } as never);

      expect(service.overrideItemPrice).toHaveBeenCalledWith(
        'q-1',
        'item-1',
        dto,
        'user-1',
      );
      expect(result).toEqual({ id: 'q-1' });
    });
  });

  describe('Manual promotion endpoints (T037)', () => {
    it('PUT /quotations/drafts/:id/manual-promotions/:promoId delegates to applyManualPromotion', async () => {
      service.applyManualPromotion.mockResolvedValue({ id: 'q-1' });

      const result = await controller.applyManualPromotion('q-1', 'promo-1');

      expect(service.applyManualPromotion).toHaveBeenCalledWith(
        'q-1',
        'promo-1',
      );
      expect(result).toEqual({ id: 'q-1' });
    });

    it('DELETE /quotations/drafts/:id/manual-promotions/:promoId delegates to removeManualPromotion', async () => {
      service.removeManualPromotion.mockResolvedValue({ id: 'q-1' });

      const result = await controller.removeManualPromotion('q-1', 'promo-1');

      expect(service.removeManualPromotion).toHaveBeenCalledWith(
        'q-1',
        'promo-1',
      );
      expect(result).toEqual({ id: 'q-1' });
    });
  });

  describe('Auto promotion veto / opt-in endpoints (T037)', () => {
    it('POST /quotations/drafts/:id/promotions/:promoId/veto delegates to vetoPromotion', async () => {
      service.vetoPromotion.mockResolvedValue({ id: 'q-1' });

      const result = await controller.vetoPromotion('q-1', 'promo-1');

      expect(service.vetoPromotion).toHaveBeenCalledWith('q-1', 'promo-1');
      expect(result).toEqual({ id: 'q-1' });
    });

    it('DELETE /quotations/drafts/:id/promotions/:promoId/veto delegates to optInPromotion', async () => {
      service.optInPromotion.mockResolvedValue({ id: 'q-1' });

      const result = await controller.optInPromotion('q-1', 'promo-1');

      expect(service.optInPromotion).toHaveBeenCalledWith('q-1', 'promo-1');
      expect(result).toEqual({ id: 'q-1' });
    });
  });

  describe('Expiry + cancel endpoints (T037)', () => {
    it('PATCH /quotations/drafts/:id/expiry delegates to setExpiry', async () => {
      service.setExpiry.mockResolvedValue({ id: 'q-1' });
      const dto = { expiresAt: '2026-12-31T00:00:00Z' };

      const result = await controller.setExpiry('q-1', dto);

      expect(service.setExpiry).toHaveBeenCalledWith('q-1', dto);
      expect(result).toEqual({ id: 'q-1' });
    });

    it('POST /quotations/drafts/:id/cancel delegates to cancel', async () => {
      service.cancel.mockResolvedValue({ id: 'q-1', status: 'CANCELLED' });
      const dto = { cancelReason: 'CUSTOMER_REQUEST' as const };

      const result = await controller.cancel('q-1', dto);

      expect(service.cancel).toHaveBeenCalledWith('q-1', dto);
      expect(result).toEqual({ id: 'q-1', status: 'CANCELLED' });
    });
  });

  // ── WU3 — T3.2: setTaxRate deprecation ─────────────────────────────

  describe('PATCH /quotations/drafts/:id/tax-rate (WU3 / T3.2)', () => {
    type SetTaxRateMock = jest.MockedFunction<
      (id: string, taxRate: number) => Promise<{ id: string }>
    >;

    function setTaxRateMock(): SetTaxRateMock {
      const candidate: unknown = Reflect.get(service as object, 'setTaxRate');
      if (typeof candidate !== 'function' || !('mock' in candidate)) {
        throw new Error('Expected setTaxRate to be a Jest mock');
      }
      return candidate as SetTaxRateMock;
    }

    it('adds exactly the Deprecation: true header without Sunset', () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        QuotationsController.prototype,
        'setTaxRate',
      );
      const handler: unknown = descriptor?.value;
      if (typeof handler !== 'function') {
        throw new Error('Expected setTaxRate handler');
      }

      const headers: unknown = Reflect.getMetadata(HEADERS_METADATA, handler);
      expect(headers).toEqual([{ name: 'Deprecation', value: 'true' }]);
    });

    it('delegates to service.setTaxRate with (id, dto.taxRate)', async () => {
      const mock = setTaxRateMock();
      mock.mockResolvedValue({ id: 'q-1' });
      const dto = { taxRate: 0.16 };

      const result = await controller.setTaxRate('q-1', dto);

      expect(mock).toHaveBeenCalledWith('q-1', dto.taxRate);
      expect(result).toEqual({ id: 'q-1' });
    });

    it('lets service errors propagate', async () => {
      const mock = setTaxRateMock();
      mock.mockRejectedValue(new Error('boom'));

      await expect(
        controller.setTaxRate('q-1', { taxRate: 0.16 }),
      ).rejects.toThrow('boom');
    });
  });

  // ── WU4 — send endpoint (T052) ─────────────────────────────────────

  describe('POST /quotations/drafts/:id/send (WU4 / T052)', () => {
    it('defaults to sendEmail=true when no query param is provided', async () => {
      service.send.mockResolvedValue({
        id: 'q-1',
        status: 'SENT',
        effectiveStatus: 'SENT',
        sentTo: 'maria@example.com',
      });

      const result = await controller.send('q-1', undefined);

      expect(service.send).toHaveBeenCalledWith('q-1', true);
      expect(result).toEqual({
        id: 'q-1',
        status: 'SENT',
        effectiveStatus: 'SENT',
        sentTo: 'maria@example.com',
      });
    });

    it('passes sendEmail=true through to the service', async () => {
      service.send.mockResolvedValue({
        id: 'q-1',
        status: 'SENT',
        effectiveStatus: 'SENT',
        sentTo: 'maria@example.com',
      });

      await controller.send('q-1', 'true');

      expect(service.send).toHaveBeenCalledWith('q-1', true);
    });

    it('passes sendEmail=false through to the service (finalize without email)', async () => {
      service.send.mockResolvedValue({
        id: 'q-1',
        status: 'SENT',
        effectiveStatus: 'SENT',
        sentTo: null,
      });

      await controller.send('q-1', 'false');

      expect(service.send).toHaveBeenCalledWith('q-1', false);
    });

    it('returns the wire envelope from the service verbatim', async () => {
      const envelope = {
        id: 'q-1',
        status: 'SENT' as const,
        effectiveStatus: 'SENT' as const,
        sentTo: 'maria@example.com',
      };
      service.send.mockResolvedValue(envelope);

      const result = await controller.send('q-1', 'true');

      expect(result).toEqual(envelope);
    });

    it('lets service errors propagate (no swallowing)', async () => {
      // The DomainExceptionFilter maps QuotationNotFoundError → 404,
      // QuotationNotDraftError → 409, QuotationHasNoItemsError →
      // 422, QuotationCustomerHasNoEmailError → 422,
      // ServiceUnavailableException → 502. The controller itself
      // is a thin pass-through.
      service.send.mockRejectedValue(new Error('boom'));

      await expect(controller.send('q-1', 'true')).rejects.toThrow('boom');
    });
  });
});

describe('QuotationsController GET /quotations/:id/pdf format', () => {
  const quotation = { id: 'c55bed88-2aad-4b74-a4bd-2a8c4611e6ef' };

  function setup() {
    const service = makeMockService();
    service.findOne.mockResolvedValue(quotation);
    const pdfService = {
      renderQuotationPdf: jest.fn().mockResolvedValue({
        stream: { pipe: jest.fn() },
        folio: 'COT-c55bed88',
      }),
      resolveFormat: jest.fn((format: string) => format),
    };
    const controller = new QuotationsController(
      service as unknown as QuotationsService,
      pdfService as unknown as PdfGenerationService,
    );
    const res = { set: jest.fn() };
    return { controller, pdfService, res };
  }

  it.each([undefined, ''])(
    'renders the quotation template when format is %p',
    async (format) => {
      const { controller, pdfService, res } = setup();

      await controller.generatePdf(quotation.id, format, res as never);

      expect(pdfService.renderQuotationPdf).toHaveBeenCalledWith(
        quotation,
        'quotation-a4',
      );
      expect(res.set).toHaveBeenCalledWith({
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'inline; filename="cotizacion-COT-c55bed88.pdf"',
      });
    },
  );

  it('keeps rendering format=quotation-a4', async () => {
    const { controller, pdfService, res } = setup();

    await controller.generatePdf(quotation.id, 'quotation-a4', res as never);

    expect(pdfService.renderQuotationPdf).toHaveBeenCalledWith(
      quotation,
      'quotation-a4',
    );
  });

  it.each(['receipt-a4', 'receipt-ticket'])(
    'rejects the non-quotation format %s with 400 INVALID_FORMAT',
    async (format) => {
      const { controller, pdfService, res } = setup();

      await expect(
        controller.generatePdf(quotation.id, format, res as never),
      ).rejects.toMatchObject({
        status: 400,
        message: 'INVALID_FORMAT',
      });
      expect(pdfService.renderQuotationPdf).not.toHaveBeenCalled();
      expect(res.set).not.toHaveBeenCalled();
    },
  );
});
