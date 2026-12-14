/**
 * linked-customers / T13a (doc 76 §9.7) — `sourceTenantId` passes the global
 * ValidationPipe (whitelist + forbidNonWhitelisted) on the three store
 * credit tenders: POS charge `payments[]`, «Registrar pago» (both shapes)
 * and «Cobrar todo» (apply + preview). Blank / non-string → 400. The
 * method rule (store_credit only) and duplicates are the service's (400).
 */
import 'reflect-metadata';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { ChargeSaleDto } from '../dto/charge-sale.dto';
import { AddSalePaymentDto } from '../dto/add-sale-payment.dto';
import {
  CreateCustomerCollectionDto,
  CustomerCollectionPreviewDto,
} from '../dto/customer-collection.dto';

const SESSION = '11111111-1111-4111-8111-111111111111';
const pipe = createAppValidationPipe();
const run = (metatype: new () => object, value: object) =>
  pipe.transform(value, { type: 'body', metatype });

const part = (sourceTenantId?: unknown) => ({
  method: 'store_credit',
  amountCents: 500,
  ...(sourceTenantId !== undefined ? { sourceTenantId } : {}),
});

describe.each([
  [
    'ChargeSaleDto payments[]',
    ChargeSaleDto,
    (p: object) => ({ payments: [p] }),
  ],
  [
    'AddSalePaymentDto payments[]',
    AddSalePaymentDto,
    (p: object) => ({ payments: [p] }),
  ],
  ['AddSalePaymentDto short form', AddSalePaymentDto, (p: object) => p],
  [
    'CreateCustomerCollectionDto',
    CreateCustomerCollectionDto,
    (p: object) => ({ payments: [p], cashSessionId: SESSION }),
  ],
  [
    'CustomerCollectionPreviewDto',
    CustomerCollectionPreviewDto,
    (p: object) => ({ payments: [p] }),
  ],
] as const)('%s', (_name, metatype, body) => {
  it('accepts a store_credit tender with or without sourceTenantId', async () => {
    await expect(run(metatype, body(part()))).resolves.toBeDefined();
    const out = (await run(metatype, body(part('t-centro')))) as Record<
      string,
      unknown
    >;
    const tender = (
      Array.isArray(out.payments) ? out.payments[0] : out
    ) as Record<string, unknown>;
    expect(tender.sourceTenantId).toBe('t-centro');
  });

  it.each([[''], [42], [null]])(
    'refuses sourceTenantId %p (400)',
    async (bad) => {
      await expect(run(metatype, body(part(bad)))).rejects.toMatchObject({
        status: 400,
      });
    },
  );
});
