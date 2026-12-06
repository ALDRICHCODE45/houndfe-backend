/**
 * audit-decisions-r2 / T2 (S5) — HTTP contract of the expired-promotions
 * choice on `POST /quotations/:id/convert-to-sale`:
 *   - EXPIRED_PROMOTIONS answers 409 with `{ code, promotions }` at the root;
 *   - the optional body flag `honorExpiredPromotions` (boolean) reaches the
 *     use case; a non-boolean is a 400.
 * The use-case behavior is covered by the PostgreSQL integration spec.
 */
import {
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { DomainExceptionFilter } from '../../shared/filters/domain-exception.filter';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { QuotationSaleConversionService } from '../application/quotation-sale-conversion.service';
import { QuotationExpiredPromotionsError } from '../domain/quotation.errors';
import { QuotationSaleConversionController } from './quotation-sale-conversion.controller';

class AllowGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    context.switchToHttp().getRequest().user = { userId: 'user-1' };
    return true;
  }
}

const QUOTATION_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

describe('POST /quotations/:id/convert-to-sale — expired promotions (HTTP)', () => {
  let app: INestApplication;
  const service = { convertToSale: jest.fn(), createFromSaleDraft: jest.fn() };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [QuotationSaleConversionController],
      providers: [{ provide: QuotationSaleConversionService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(AllowGuard)
      .overrideGuard(TenantContextGuard)
      .useClass(AllowGuard)
      .overrideGuard(PermissionsGuard)
      .useClass(AllowGuard)
      .compile();
    app = moduleRef.createNestApplication();
    // Same global wiring as `main.ts`.
    app.useGlobalPipes(createAppValidationPipe());
    app.useGlobalFilters(new DomainExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    service.convertToSale.mockResolvedValue({ ok: true });
  });

  it('answers 409 { code: EXPIRED_PROMOTIONS, promotions: [{ promotionId, title, expiredAt }] }', async () => {
    const promotions = [
      {
        promotionId: 'promo-1',
        title: 'Buen Fin 10%',
        expiredAt: '2026-11-30T05:59:59.999Z',
      },
    ];
    service.convertToSale.mockRejectedValue(
      new QuotationExpiredPromotionsError(promotions),
    );

    const res = await request(app.getHttpServer())
      .post(`/quotations/${QUOTATION_ID}/convert-to-sale`)
      .set('Idempotency-Key', 'k-1')
      .send({});

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      statusCode: 409,
      code: 'EXPIRED_PROMOTIONS',
      error: 'EXPIRED_PROMOTIONS',
      message: expect.any(String),
      timestamp: expect.any(String),
      promotions,
    });
  });

  it.each([true, false])(
    'forwards honorExpiredPromotions = %s to the use case',
    async (flag) => {
      const res = await request(app.getHttpServer())
        .post(`/quotations/${QUOTATION_ID}/convert-to-sale`)
        .set('Idempotency-Key', 'k-2')
        .send({ honorExpiredPromotions: flag });

      expect(res.status).toBe(201);
      expect(service.convertToSale).toHaveBeenCalledWith(
        QUOTATION_ID,
        'user-1',
        'k-2',
        expect.objectContaining({ honorExpiredPromotions: flag }),
      );
    },
  );

  it('an empty body leaves the flag absent (previous behavior)', async () => {
    const res = await request(app.getHttpServer())
      .post(`/quotations/${QUOTATION_ID}/convert-to-sale`)
      .set('Idempotency-Key', 'k-3')
      .send();

    expect(res.status).toBe(201);
    const input = service.convertToSale.mock.calls[0][3] as Record<
      string,
      unknown
    >;
    expect(input.honorExpiredPromotions).toBeUndefined();
  });

  it('rejects a non-boolean honorExpiredPromotions with 400', async () => {
    const res = await request(app.getHttpServer())
      .post(`/quotations/${QUOTATION_ID}/convert-to-sale`)
      .set('Idempotency-Key', 'k-4')
      .send({ honorExpiredPromotions: 'yes' });

    expect(res.status).toBe(400);
    expect(service.convertToSale).not.toHaveBeenCalled();
  });
});
