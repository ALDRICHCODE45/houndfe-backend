import { createMongoAbility } from '@casl/ability';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { CustomerSearchReader } from '../infrastructure/customer-search.reader';
import type { ProductSearchReader } from '../infrastructure/product-search.reader';
import type { QuotationSearchReader } from '../infrastructure/quotation-search.reader';
import type { SaleSearchReader } from '../infrastructure/sale-search.reader';
import type { ShipmentSearchReader } from '../infrastructure/shipment-search.reader';
import { SearchService } from './search.service';

const abilityWith = (subjects: string[]): AppAbility =>
  createMongoAbility(
    subjects.map((subject) => ({ action: 'read', subject })),
  ) as unknown as AppAbility;

const item = (id: string, meta: object = {}) => ({ id, title: id, meta });

function world() {
  const empty = { hits: [], total: 0 };
  const products = {
    hits: jest.fn().mockResolvedValue(empty),
    items: jest.fn((hits: Array<{ id: string }>) =>
      Promise.resolve(hits.map((h) => item(h.id))),
    ),
    exact: jest.fn().mockResolvedValue(null),
  };
  const customers = {
    hits: jest.fn().mockResolvedValue(empty),
    items: jest.fn().mockResolvedValue([]),
  };
  const sales = {
    hits: jest.fn().mockResolvedValue(empty),
    items: jest.fn((hits: Array<{ id: string }>) =>
      Promise.resolve(
        hits.map((h) =>
          item(h.id, { status: 'CONFIRMED', deliveryMethod: 'CARRIER' }),
        ),
      ),
    ),
    byFolio: jest.fn().mockResolvedValue([]),
    byFolioSuffix: jest.fn().mockResolvedValue([]),
  };
  const quotations = {
    hits: jest.fn().mockResolvedValue(empty),
    items: jest.fn((hits: Array<{ id: string }>) =>
      Promise.resolve(hits.map((h) => item(h.id))),
    ),
    byFolio: jest.fn().mockResolvedValue([]),
    byFolioSuffix: jest.fn().mockResolvedValue([]),
  };
  const shipments = {
    hits: jest.fn().mockResolvedValue(empty),
    items: jest.fn((hits: Array<{ id: string }>) =>
      Promise.resolve(hits.map((h) => item(h.id))),
    ),
    byTracking: jest.fn().mockResolvedValue([]),
  };
  const tenantPrisma = { getTenantId: () => 't1' };
  const service = new SearchService(
    tenantPrisma as unknown as TenantPrismaService,
    products as unknown as ProductSearchReader,
    customers as unknown as CustomerSearchReader,
    sales as unknown as SaleSearchReader,
    quotations as unknown as QuotationSearchReader,
    shipments as unknown as ShipmentSearchReader,
  );
  return { service, products, customers, sales, quotations, shipments };
}

const ALL = ['Product', 'Customer', 'Sale', 'Quotation', 'Shipment'];

describe('SearchService', () => {
  it('blank query → zero groups for readable scopes, no SQL', async () => {
    const w = world();
    const res = await w.service.search({ q: '   ' }, abilityWith(['Product']));
    expect(res).toEqual({
      groups: [
        {
          scope: 'products',
          total: 0,
          totalCapped: false,
          hasMore: false,
          items: [],
        },
      ],
      exact: null,
    });
    expect(w.products.hits).not.toHaveBeenCalled();
  });

  it('only readable scopes are queried; limit clamped', async () => {
    const w = world();
    await w.service.search(
      { q: 'x', limit: 50 },
      abilityWith(['Product', 'Customer']),
    );
    expect(w.products.hits).toHaveBeenCalledWith('t1', expect.anything(), 10);
    expect(w.customers.hits).toHaveBeenCalledWith('t1', expect.anything(), 10, {
      canReadPhone: false,
    });
    expect(w.sales.hits).not.toHaveBeenCalled();
    expect(w.shipments.byTracking).not.toHaveBeenCalled();
  });

  it('passes read:CustomerPhone to the customers scope', async () => {
    const w = world();
    await w.service.search(
      { q: 'x', scopes: ['customers'] },
      abilityWith(['Customer', 'CustomerPhone']),
    );
    expect(w.customers.hits).toHaveBeenCalledWith('t1', expect.anything(), 3, {
      canReadPhone: true,
    });
  });

  it('exact: product SKU/barcode wins over everything', async () => {
    const w = world();
    w.products.exact.mockResolvedValue({ id: 'p1', hitField: 'barcode' });
    w.shipments.byTracking.mockResolvedValue([{ id: 'sh1', saleId: 's1' }]);
    const res = await w.service.search({ q: '750123' }, abilityWith(ALL));
    expect(res.exact).toEqual({ scope: 'products', item: item('p1') });
  });

  it('exact: full A- folio → the sale in its scope (orders), only if readable', async () => {
    const w = world();
    w.sales.byFolio.mockResolvedValue([
      { id: 's1', deliveryMethod: 'CARRIER' },
    ]);
    const res = await w.service.search(
      { q: 'a-202612-45' },
      abilityWith(['Sale']),
    );
    expect(w.sales.byFolio).toHaveBeenCalledWith(['A-202612-000045']);
    expect(res.exact?.scope).toBe('orders');

    const onlySales = await w.service.search(
      { q: 'A-202612-000045', scopes: ['sales'] },
      abilityWith(['Sale']),
    );
    expect(onlySales.exact).toBeNull();
  });

  it('exact: digits-only folio only when unique across sales and quotations', async () => {
    const w = world();
    w.sales.byFolioSuffix.mockResolvedValue([
      { id: 's1', deliveryMethod: null },
    ]);
    w.quotations.byFolioSuffix.mockResolvedValue([{ id: 'q1' }]);
    const ambiguous = await w.service.search({ q: '45' }, abilityWith(ALL));
    expect(ambiguous.exact).toBeNull();

    const quotesHidden = await w.service.search(
      { q: '45' },
      abilityWith(['Sale']),
    );
    expect(quotesHidden.exact?.scope).toBe('sales');
    expect(w.quotations.byFolioSuffix).toHaveBeenCalledTimes(1);
  });

  it('exact: digits-only folio asks the reader for the requested sale kinds only', async () => {
    const w = world();
    w.sales.byFolioSuffix.mockResolvedValue([
      { id: 's1', deliveryMethod: null },
    ]);
    const res = await w.service.search(
      { q: '88', scopes: ['sales'] },
      abilityWith(['Sale']),
    );
    expect(w.sales.byFolioSuffix).toHaveBeenCalledWith('000088', ['sales']);
    expect(res.exact?.scope).toBe('sales');

    await w.service.search({ q: '88' }, abilityWith(['Sale']));
    expect(w.sales.byFolioSuffix).toHaveBeenLastCalledWith('000088', [
      'sales',
      'orders',
    ]);
  });

  it('exact: tracking → shipments; orders-only callers get the order', async () => {
    const w = world();
    w.shipments.byTracking.mockResolvedValue([{ id: 'sh1', saleId: 's1' }]);
    const res = await w.service.search({ q: 'TRK1' }, abilityWith(ALL));
    expect(res.exact).toEqual({ scope: 'shipments', item: item('sh1') });

    const orders = await w.service.search(
      { q: 'TRK1', scopes: ['orders'] },
      abilityWith(['Sale']),
    );
    expect(orders.exact).toMatchObject({
      scope: 'orders',
      item: { id: 's1', match: { field: 'trackingNumber', value: 'TRK1' } },
    });
  });

  it('exact: none for an unreadable product even if it would match', async () => {
    const w = world();
    w.products.exact.mockResolvedValue({ id: 'p1' });
    const res = await w.service.search({ q: 'CRQ' }, abilityWith(['Customer']));
    expect(w.products.exact).not.toHaveBeenCalled();
    expect(res.exact).toBeNull();
  });
});
