import { HttpException } from '@nestjs/common';
import { Sale } from '../domain/sale.entity';
import { PrismaOrderChargeGuard } from './pos-order-charge.guard';

const NOW = new Date('2026-12-01T12:00:00.000Z');

function sale(
  deliveryMethod: 'CARRIER' | 'OWN_ROUTE' | 'STORE_PICKUP',
  customerId: string | null = 'customer-1',
) {
  return Sale.fromPersistence({
    id: 'sale-1',
    userId: 'user-1',
    customerId,
    status: 'DRAFT',
    deliveryMethod,
    createdAt: NOW,
    updatedAt: NOW,
    shippingAddressSnapshot: {
      street: 'Calle 1',
      exteriorNumber: null,
      interiorNumber: null,
      zipCode: '44630',
      neighborhood: 'Providencia 1a Secc',
      municipality: 'Guadalajara',
      city: null,
      state: 'Jalisco',
      visualReferences: null,
      carrierPhone: null,
      label: null,
      latitude: null,
      longitude: null,
    },
    items: [
      {
        id: 'item-1',
        saleId: 'sale-1',
        productId: 'prod-1',
        variantId: null,
        productName: 'P',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      },
    ],
  });
}

const QUOTE = {
  lines: [
    {
      productId: 'prod-1',
      variantId: null,
      quantity: 1,
      finalPriceCents: 1000,
    },
  ],
  destination: {
    zipCode: '44630',
    state: 'Jalisco',
    municipality: 'Guadalajara',
    neighborhood: 'Providencia 1a Secc',
  },
  declaredValueCents: null,
  package: {
    source: 'BOX',
    boxId: 'box-1',
    lengthCm: 40,
    widthCm: 30,
    heightCm: 30,
    weightGrams: 1200,
  },
  expiresAt: new Date('2026-12-01T12:30:00.000Z'),
};

function guard(
  row: Record<string, unknown> | null,
  quote: Record<string, unknown> | null = QUOTE,
) {
  const client = {
    sale: { findFirst: jest.fn().mockResolvedValue(row) },
    shippingQuote: { findFirst: jest.fn().mockResolvedValue(quote) },
  };
  const tenantPrisma = {
    getTenantId: () => 'tenant-1',
    getClient: () => client,
  };
  const packaging = { resolvePackageItems: jest.fn().mockResolvedValue([]) };
  const boxes = { listActiveBoxes: jest.fn().mockResolvedValue([]) };
  return new PrismaOrderChargeGuard(
    tenantPrisma as never,
    packaging as never,
    boxes as never,
  );
}

async function codeOf(promise: Promise<unknown>) {
  const error = (await promise.catch((e: unknown) => e)) as HttpException;
  return {
    status: error.getStatus(),
    body: error.getResponse() as Record<string, unknown>,
  };
}

const SELECTED = {
  shippingQuoteRecordId: 'quote-row',
  selectedShippingOptionId: 'opt_1',
  shippingChargeCents: 3000,
};

describe('PrismaOrderChargeGuard (contract §3.1)', () => {
  it('STORE_PICKUP: PICKUP, no shipping, no quote read', async () => {
    const g = guard(null);
    await expect(g.prepare(sale('STORE_PICKUP'), NOW)).resolves.toEqual({
      deliveryMethod: 'STORE_PICKUP',
      fulfillmentMode: 'PICKUP',
      shippingChargeCents: 0,
      shippingQuoteRecordId: null,
      quote: null,
    });
  });

  it('a customer is required for every method (L11 D4)', async () => {
    const res = await codeOf(
      guard(null).prepare(sale('STORE_PICKUP', null), NOW),
    );
    expect(res).toMatchObject({
      status: 422,
      body: { code: 'CUSTOMER_REQUIRED_FOR_ORDER' },
    });
  });

  it('CARRIER without a selection → 422 SHIPPING_SELECTION_REQUIRED', async () => {
    const res = await codeOf(
      guard({ ...SELECTED, selectedShippingOptionId: null }).prepare(
        sale('CARRIER'),
        NOW,
      ),
    );
    expect(res).toMatchObject({
      status: 422,
      body: { code: 'SHIPPING_SELECTION_REQUIRED' },
    });
  });

  it('expired quote → 409 SHIPPING_QUOTE_EXPIRED {expiredAt}', async () => {
    const res = await codeOf(
      guard(SELECTED, { ...QUOTE, expiresAt: NOW }).prepare(
        sale('CARRIER'),
        NOW,
      ),
    );
    expect(res).toMatchObject({
      status: 409,
      body: {
        code: 'SHIPPING_QUOTE_EXPIRED',
        details: { expiredAt: NOW.toISOString() },
      },
    });
  });

  it('a BOX quote whose box can no longer be built is stale (PACKAGE)', async () => {
    const g = guard(SELECTED);
    const prepared = await g.prepare(sale('OWN_ROUTE'), NOW);
    expect(prepared).toMatchObject({
      fulfillmentMode: 'DELIVERY',
      shippingChargeCents: 3000,
      shippingQuoteRecordId: 'quote-row',
    });

    const res = await codeOf(g.assertFresh(prepared, sale('OWN_ROUTE')));
    expect(res).toMatchObject({
      status: 409,
      body: { code: 'SHIPPING_QUOTE_STALE', details: { changed: ['PACKAGE'] } },
    });
  });
});
