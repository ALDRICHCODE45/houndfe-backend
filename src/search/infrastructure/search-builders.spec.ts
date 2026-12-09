/**
 * global-search T2 — unit tests of every scope's SQL builder (tenant scoping,
 * bound parameters, population rules) and item mapper. Real-DB behaviour is
 * covered by `search.integration.spec.ts`.
 */
import type { Prisma } from '@prisma/client';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { buildSearchTerm } from '../domain/search-text';
import {
  buildCustomerHitsSql,
  customerScopeRuns,
  toCustomerItem,
  type CustomerMetaRow,
} from './customer-search.reader';
import {
  buildProductExactSql,
  buildProductHitsSql,
  toProductItem,
  type ProductMetaRow,
} from './product-search.reader';
import {
  buildQuotationHitsSql,
  toQuotationItem,
} from './quotation-search.reader';
import {
  buildSaleHitsSql,
  toSaleItem,
  type SaleMetaRow,
} from './sale-search.reader';
import { buildShipmentHitsSql, toShipmentItem } from './shipment-search.reader';
import { toScopeHits } from './search-sql';

const TENANT = 'tenant-1';
const flat = (sql: Prisma.Sql) => sql.sql.replace(/\s+/g, ' ');
const ability = (phone: boolean) =>
  ({
    can: (_action: string, subject: string) =>
      subject === 'CustomerPhone' ? phone : true,
  }) as unknown as AppAbility;

describe('search SQL builders', () => {
  const term = buildSearchTerm("Croqueta o'neil");

  it.each([
    ['products', buildProductHitsSql(TENANT, term, 3)],
    [
      'customers',
      buildCustomerHitsSql(TENANT, term, 3, { canReadPhone: true }),
    ],
    ['sales', buildSaleHitsSql(TENANT, term, 3, 'sales')],
    ['orders', buildSaleHitsSql(TENANT, term, 3, 'orders')],
    ['quotations', buildQuotationHitsSql(TENANT, term, 3)],
    ['shipments', buildShipmentHitsSql(TENANT, term, 3)],
  ])('%s: tenant-scoped, user input bound, capped total', (_scope, sql) => {
    expect(sql.values).toContain(TENANT);
    expect(sql.sql).not.toContain('Croqueta');
    expect(sql.sql).not.toContain("o'neil");
    expect(sql.values).toContain("croqueta o'neil");
    expect(sql.values).toContain(101);
    expect(sql.values[sql.values.length - 1]).toBe(3);
    // every table alias carries the tenant predicate
    const tables = flat(sql).match(/FROM "\w+" \w+|JOIN "\w+" \w+/g) ?? [];
    for (const table of tables) {
      const alias = table.split(' ').pop();
      expect(flat(sql)).toContain(`${alias}."tenantId" = ?`);
    }
  });

  it('products: POS catalog population (sellInPos) + variant branch', () => {
    const sql = flat(buildProductHitsSql(TENANT, term, 3));
    expect(sql).toContain('p."sellInPos" = true');
    expect(sql).toContain('p."hasVariants" = true');
    expect(sql).toContain('UNION ALL');
  });

  it('products: archived products (archivedAt set) are excluded from every branch', () => {
    const hits = flat(buildProductHitsSql(TENANT, term, 3));
    // product branch + variant branch + presentation branch
    expect(hits.match(/\bp\."archivedAt" IS NULL/g)?.length).toBe(3);
    const exact = flat(buildProductExactSql(TENANT, 'SKU-1'));
    expect(exact.match(/\bp\."archivedAt" IS NULL/g)?.length).toBe(3);
  });

  it('products: active presentations of bulk POS products are searched by SKU / barcode (archived excluded)', () => {
    const hits = flat(buildProductHitsSql(TENANT, term, 3));
    expect(hits).toContain('FROM "bulk_presentations" bp');
    expect(hits).toContain('bp."archivedAt" IS NULL');
    expect(hits).toContain('p."soldInBulk" = true');
    expect(hits).toContain("'presentationSku'");
    expect(hits).toContain("'presentationBarcode'");
    const exact = buildProductExactSql(TENANT, ' 012345678905 ');
    const sql = flat(exact);
    expect(sql).toContain('FROM "bulk_presentations" bp');
    expect(sql).toContain('bp."archivedAt" IS NULL');
    expect(sql).toContain('bp."barcode" = ANY(');
    expect(sql).toContain('lower(btrim(bp."sku"))');
    expect(sql).toContain('LIMIT 2');
  });

  it('product exact: barcode twins + lowercased trimmed SKU, max 2', () => {
    const sql = buildProductExactSql(TENANT, ' 012345678905 ');
    expect(sql.values).toContainEqual(['012345678905', '0012345678905']);
    expect(sql.values).toContain('012345678905');
    expect(flat(sql)).toContain('LIMIT 2');
  });

  it('customers: phone digits are searched ONLY with read:CustomerPhone', () => {
    const phone = buildSearchTerm('55 1234 5678');
    const withPerm = buildCustomerHitsSql(TENANT, phone, 3, {
      canReadPhone: true,
    });
    expect(withPerm.values).toContain('5512345678');
    expect(flat(withPerm)).toContain('regexp_replace');
    const without = buildCustomerHitsSql(TENANT, phone, 3, {
      canReadPhone: false,
    });
    expect(without.values).not.toContain('5512345678');
    expect(flat(without)).not.toContain('regexp_replace');
  });

  it('customers scope never returns archived customers (D14 / CLIENTES-01)', () => {
    for (const q of ['José', '5512345678', 'firulais']) {
      const sql = buildCustomerHitsSql(TENANT, buildSearchTerm(q), 3, {
        canReadPhone: true,
      });
      expect(flat(sql)).toMatch(
        /FROM "customers" c .*WHERE c\."tenantId" = \? AND c\."archivedAt" IS NULL/,
      );
    }
  });

  it('customers scope does not run for digit queries without read:CustomerPhone (S8)', () => {
    const phone = buildSearchTerm('5512345678');
    expect(customerScopeRuns(phone, { canReadPhone: false })).toBe(false);
    expect(customerScopeRuns(phone, { canReadPhone: true })).toBe(true);
    expect(
      customerScopeRuns(buildSearchTerm('José'), { canReadPhone: false }),
    ).toBe(true);
  });

  it('customers: pets via nameKey of ACTIVE pets', () => {
    const sql = flat(
      buildCustomerHitsSql(TENANT, buildSearchTerm('Firú'), 3, {
        canReadPhone: false,
      }),
    );
    expect(sql).toContain(`pt."status" = 'ACTIVE'`);
    expect(sql).toContain('pt."nameKey" LIKE');
  });

  it('sales vs orders: deliveryMethod split, DRAFT excluded, tracking only for orders', () => {
    const sales = flat(buildSaleHitsSql(TENANT, term, 3, 'sales'));
    const orders = flat(buildSaleHitsSql(TENANT, term, 3, 'orders'));
    expect(sales).toContain(`s."status" <> 'DRAFT'`);
    expect(sales).toContain('s."deliveryMethod" IS NULL');
    expect(sales).not.toContain('"shipments"');
    expect(orders).toContain('s."deliveryMethod" IS NOT NULL');
    expect(orders).toContain('"shipments" sh');
  });

  it('digit queries rank the folio running number, not year/month', () => {
    const sql = buildSaleHitsSql(TENANT, buildSearchTerm('45'), 3, 'sales');
    expect(sql.values).toContain('%-000045');
    const q = buildQuotationHitsSql(TENANT, buildSearchTerm('0045'), 3);
    expect(q.values).toContain('%-000045');
  });

  it('toScopeHits: empty → total 0', () => {
    expect(toScopeHits([])).toEqual({ hits: [], total: 0 });
    expect(
      toScopeHits([{ id: 'a', subId: null, hitField: 'name', total: 7 }]),
    ).toEqual({
      hits: [{ id: 'a', subId: null, hitField: 'name', matchValue: null }],
      total: 7,
    });
  });
});

describe('search item mappers', () => {
  const product = (over: Partial<ProductMetaRow> = {}): ProductMetaRow => ({
    id: 'p1',
    name: 'Croquetas',
    type: 'PRODUCT',
    sku: 'CRQ',
    barcode: '750',
    sellInPos: true,
    useStock: true,
    quantity: 0,
    hasVariants: false,
    brand: { name: 'Marca' },
    priceLists: [{ priceCents: 1000 }],
    variants: [],
    unit: 'PIEZA',
    soldInBulk: false,
    quantityScale: 1,
    bulkPresentations: [],
    ...over,
  });

  it('product: out of stock → not addable; sku hit → match', () => {
    const item = toProductItem({ id: 'p1', hitField: 'sku' }, product());
    expect(item).toMatchObject({
      id: 'p1',
      title: 'Croquetas',
      subtitle: 'Marca · CRQ',
      match: { field: 'sku', value: 'CRQ' },
      meta: { stock: 0, addable: false, priceCents: 1000, hasVariants: false },
    });
  });

  it('service / untracked: stock null and addable', () => {
    expect(
      toProductItem({ id: 'p1' }, product({ type: 'SERVICE' }))?.meta,
    ).toMatchObject({ stock: null, addable: true, isService: true });
    expect(
      toProductItem({ id: 'p1' }, product({ useStock: false }))?.meta,
    ).toMatchObject({ stock: null, addable: true });
  });

  it('variant parent vs variant row', () => {
    const p = product({
      hasVariants: true,
      variants: [
        {
          id: 'v1',
          name: '1kg',
          sku: 'V1',
          barcode: '111',
          quantity: 2,
          variantPrices: [{ priceCents: 500 }],
        },
        {
          id: 'v2',
          name: '2kg',
          sku: 'V2',
          barcode: null,
          quantity: 0,
          variantPrices: [{ priceCents: 900 }],
        },
      ],
    });
    expect(toProductItem({ id: 'p1' }, p)?.meta).toMatchObject({
      variantId: null,
      hasVariants: true,
      addable: false,
      stock: 2,
      priceCents: 500,
    });
    expect(
      toProductItem({ id: 'p1', subId: 'v1', hitField: 'barcode' }, p),
    ).toMatchObject({
      id: 'v1',
      title: 'Croquetas — 1kg',
      match: { field: 'barcode', value: '111' },
      meta: { variantId: 'v1', stock: 2, addable: true, priceCents: 500 },
    });
    expect(toProductItem({ id: 'p1', subId: 'gone' }, p)).toBeNull();
    expect(toProductItem({ id: 'p1' }, undefined)).toBeNull();
  });

  it('every product / variant row carries kind + bulk flags (scale 1 for integer products)', () => {
    expect(
      toProductItem({ id: 'p1' }, product({ quantity: 7 }))?.meta,
    ).toMatchObject({
      kind: 'PRODUCT',
      presentationId: null,
      presentation: null,
      soldInBulk: false,
      quantityScale: 1,
      displayUnit: null,
      stock: 7,
      stockDisplay: '7',
    });
    expect(
      toProductItem({ id: 'p1' }, product({ useStock: false }))?.meta,
    ).toMatchObject({ stock: null, stockDisplay: null });
    const bulk = product({
      unit: 'KILOGRAMO',
      soldInBulk: true,
      quantityScale: 1000,
      quantity: 2500,
    });
    expect(toProductItem({ id: 'p1' }, bulk)?.meta).toMatchObject({
      kind: 'PRODUCT',
      soldInBulk: true,
      quantityScale: 1000,
      displayUnit: 'kg',
      stockDisplay: '2.500',
    });
  });

  it('presentation row: pack price (fixed or PUBLICO × base), parent stock, addable only when a whole pack fits', () => {
    const bulk = product({
      unit: 'KILOGRAMO',
      soldInBulk: true,
      quantityScale: 1000,
      quantity: 300,
      priceLists: [{ priceCents: 12345 }],
      bulkPresentations: [
        {
          id: 'bp1',
          variantId: null,
          name: 'Bolsa 400 g',
          baseQuantity: 400,
          fixedPriceCents: null,
          sku: 'CROQ-400',
          barcode: '0012345678912',
        },
        {
          id: 'bp2',
          variantId: null,
          name: 'Muestra 200 g',
          baseQuantity: 200,
          fixedPriceCents: 3000,
          sku: null,
          barcode: null,
        },
      ],
    });
    const bag = toProductItem(
      { id: 'p1', subId: 'bp1', hitField: 'presentationBarcode' },
      bulk,
    );
    expect(bag).toEqual({
      id: 'bp1',
      title: 'Croquetas — Bolsa 400 g',
      subtitle: 'Marca · CROQ-400',
      match: { field: 'barcode', value: '0012345678912' },
      meta: {
        kind: 'PRESENTATION',
        productId: 'p1',
        variantId: null,
        presentationId: 'bp1',
        sellInPos: true,
        stock: 300,
        stockDisplay: '0.300',
        addable: false,
        priceCents: 4938,
        sku: 'CROQ-400',
        barcode: '0012345678912',
        brand: 'Marca',
        isService: false,
        hasVariants: false,
        soldInBulk: true,
        quantityScale: 1000,
        displayUnit: 'kg',
        presentation: {
          id: 'bp1',
          name: 'Bolsa 400 g',
          baseQuantity: 400,
          baseQuantityDisplay: '0.400',
          displayUnit: 'kg',
          priceCents: 4938,
          priceSource: 'COMPUTED',
        },
      },
    });
    const sample = toProductItem(
      { id: 'p1', subId: 'bp2', hitField: 'presentationName' },
      bulk,
    );
    expect(sample?.match).toBeUndefined();
    expect(sample?.meta).toMatchObject({
      addable: true,
      priceCents: 3000,
      presentation: { priceSource: 'FIXED', priceCents: 3000 },
    });
    // archived / vanished presentation → no item
    expect(
      toProductItem(
        { id: 'p1', subId: 'gone', hitField: 'presentationSku' },
        bulk,
      ),
    ).toBeNull();
  });

  it('variant presentation: variant stock and variant PUBLICO price (product price when the variant has none)', () => {
    const p = product({
      unit: 'KILOGRAMO',
      soldInBulk: true,
      quantityScale: 1000,
      hasVariants: true,
      priceLists: [{ priceCents: 8000 }],
      variants: [
        {
          id: 'v1',
          name: 'Pollo',
          sku: null,
          barcode: null,
          quantity: 2000,
          variantPrices: [{ priceCents: 10000 }],
        },
        {
          id: 'v2',
          name: 'Res',
          sku: null,
          barcode: null,
          quantity: 0,
          variantPrices: [{ priceCents: 0 }],
        },
      ],
      bulkPresentations: [
        {
          id: 'bp1',
          variantId: 'v1',
          name: 'Bolsa 1 kg',
          baseQuantity: 1000,
          fixedPriceCents: null,
          sku: 'P-1',
          barcode: null,
        },
        {
          id: 'bp2',
          variantId: 'v2',
          name: 'Bolsa 1 kg',
          baseQuantity: 1000,
          fixedPriceCents: null,
          sku: 'R-1',
          barcode: null,
        },
      ],
    });
    expect(
      toProductItem({ id: 'p1', subId: 'bp1', hitField: 'presentationSku' }, p),
    ).toMatchObject({
      title: 'Croquetas — Pollo — Bolsa 1 kg',
      match: { field: 'sku', value: 'P-1' },
      meta: {
        variantId: 'v1',
        stock: 2000,
        addable: true,
        priceCents: 10000,
        hasVariants: false,
      },
    });
    expect(
      toProductItem({ id: 'p1', subId: 'bp2', hitField: 'presentationSku' }, p)
        ?.meta,
    ).toMatchObject({
      variantId: 'v2',
      stock: 0,
      addable: false,
      priceCents: 8000,
    });
  });

  const customer: CustomerMetaRow = {
    id: 'c1',
    firstName: 'José',
    lastName: 'Pérez',
    phoneCountryCode: '52',
    phone: '5512345678',
    email: 'jose@x.com',
    businessName: null,
    pets: [{ name: 'Firulais', nameKey: 'firulais' }],
  };

  it('customer: phone masked without read:CustomerPhone, full with it', () => {
    const term = buildSearchTerm('jose');
    expect(
      toCustomerItem({ id: 'c1' }, customer, undefined, term, ability(false))
        ?.meta.phone,
    ).toBe('55 **** 5678');
    const full = toCustomerItem(
      { id: 'c1', hitField: 'phone' },
      customer,
      { count: 3, lastAt: new Date('2026-12-01T00:00:00.000Z') },
      term,
      ability(true),
    );
    expect(full).toMatchObject({
      title: 'José Pérez',
      subtitle: 'jose@x.com',
      match: { field: 'phone', value: '+525512345678' },
      meta: {
        phone: '+525512345678',
        petNames: ['Firulais'],
        purchasesCount: 3,
        lastPurchaseAt: '2026-12-01T00:00:00.000Z',
      },
    });
  });

  it('customer: pet hit → match pet', () => {
    expect(
      toCustomerItem(
        { id: 'c1', hitField: 'pet', matchValue: 'Firulais' },
        customer,
        undefined,
        buildSearchTerm('firu'),
        ability(false),
      )?.match,
    ).toEqual({ field: 'pet', value: 'Firulais' });
  });

  const sale = (over: Partial<SaleMetaRow> = {}): SaleMetaRow => ({
    id: 's1',
    folio: 'A-202612-000001',
    status: 'CONFIRMED',
    totalCents: 100,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    deliveryMethod: null,
    carrierName: null,
    trackingRef: null,
    customer: null,
    shipments: [],
    ...over,
  });

  it('sale: no customer → Público en General, no order fields', () => {
    const item = toSaleItem({ id: 's1' }, sale());
    expect(item).toEqual({
      id: 's1',
      title: 'A-202612-000001',
      subtitle: 'Público en General',
      meta: {
        saleId: 's1',
        folio: 'A-202612-000001',
        status: 'CONFIRMED',
        totalCents: 100,
        createdAt: '2026-12-01T00:00:00.000Z',
        customerName: 'Público en General',
      },
    });
  });

  it('order: active shipment wins over cancelled; tracking match', () => {
    const item = toSaleItem(
      { id: 's1', hitField: 'trackingNumber', matchValue: 'OLD1' },
      sale({
        deliveryMethod: 'CARRIER',
        shipments: [
          { carrier: 'FedEx', trackingNumber: 'OLD1', status: 'CANCELLED' },
          { carrier: 'DHL', trackingNumber: 'NEW1', status: 'IN_TRANSIT' },
        ],
      }),
    );
    expect(item?.match).toEqual({ field: 'trackingNumber', value: 'OLD1' });
    expect(item?.meta).toMatchObject({
      deliveryMethod: 'CARRIER',
      carrier: 'DHL',
      trackingNumber: 'NEW1',
      shipmentStatus: 'IN_TRANSIT',
    });
  });

  it('quotation and shipment items', () => {
    expect(
      toQuotationItem({
        id: 'q1',
        folio: 'C-202612-000001',
        status: 'SENT',
        totalCents: 5,
        createdAt: new Date('2026-12-01T00:00:00.000Z'),
        expiresAt: null,
        customer: { firstName: 'Ana', lastName: null },
      }),
    ).toMatchObject({
      title: 'C-202612-000001',
      subtitle: 'Ana',
      meta: { quotationId: 'q1', customerName: 'Ana', expiresAt: null },
    });
    expect(
      toShipmentItem({
        id: 'sh1',
        saleId: 's1',
        carrier: 'DHL',
        trackingNumber: 'TRK',
        status: 'PURCHASED',
        sale: { folio: 'A-1' },
      }),
    ).toEqual({
      id: 'sh1',
      title: 'TRK',
      subtitle: 'DHL · A-1',
      meta: {
        saleId: 's1',
        shipmentId: 'sh1',
        carrier: 'DHL',
        trackingNumber: 'TRK',
        status: 'PURCHASED',
      },
    });
  });
});
