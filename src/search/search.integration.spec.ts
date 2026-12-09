/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- supertest bodies are untyped JSON */
/**
 * global-search T2 — `GET /search` against REAL PostgreSQL through the real
 * JWT → tenant → CASL chain and the production validation pipe:
 *
 * - accent/case-insensitive hits («croqueta» → «Croquetas», «jose perez»);
 * - `exact`: SKU (spaces, case), barcode incl. UPC-A ↔ EAN-13, variant
 *   barcode, full sale `A-` and quotation `C-` folio, digits-only folio when
 *   unique, tracking number;
 * - pet match, orders tracking match, DRAFT sales excluded;
 * - S8 phone rule with / without `read:CustomerPhone`;
 * - tenant isolation, scopes omitted without permission, `totalCapped`.
 */
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../delivery-zones/test-support/delivery-zone-world';
import { SearchService } from './application/search.service';
import { CustomerSearchReader } from './infrastructure/customer-search.reader';
import { ProductSearchReader } from './infrastructure/product-search.reader';
import { QuotationSearchReader } from './infrastructure/quotation-search.reader';
import { SaleSearchReader } from './infrastructure/sale-search.reader';
import { ShipmentSearchReader } from './infrastructure/shipment-search.reader';
import { SearchController } from './presentation/search.controller';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

const ALL = [
  'Product:read',
  'Customer:read',
  'Sale:read',
  'Quotation:read',
  'Shipment:read',
];

describeIfDb('GET /search (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const createdPriceListIds: string[] = [];
  let app: INestApplication;
  const server = () => app.getHttpServer() as App;

  let tenantA: string;
  let full: SeededMember;
  let noPhone: SeededMember;
  let productsOnly: SeededMember;
  let memberB: SeededMember;
  let cappedMember: SeededMember;
  let folioMember: SeededMember;

  const ids = {
    croquetas: randomUUID(),
    arena: randomUUID(),
    arena10: randomUUID(),
    arena5: randomUUID(),
    service: randomUUID(),
    jose: randomUUID(),
    ana: randomUUID(),
    sale45: randomUUID(),
    order46: randomUUID(),
    draft: randomUUID(),
    quote77: randomUUID(),
    shipment: randomUUID(),
    productB: randomUUID(),
    sale88: randomUUID(),
  };

  beforeAll(async () => {
    app = await createZoneTestApp({
      controllers: [SearchController],
      providers: [
        SearchService,
        ProductSearchReader,
        CustomerSearchReader,
        SaleSearchReader,
        QuotationSearchReader,
        ShipmentSearchReader,
      ],
    });

    let publicListId: string;
    const existing = await prisma.globalPriceList.findFirst({
      where: { isDefault: true },
    });
    if (existing) {
      publicListId = existing.id;
    } else {
      const created = await prisma.globalPriceList.create({
        data: { name: `PUBLICO-gs-${randomUUID()}`, isDefault: true },
      });
      createdPriceListIds.push(created.id);
      publicListId = created.id;
    }

    // ── Tenant A ──
    tenantA = await world.tenant('Search A');
    full = await world.member(tenantA, 'Gerente A', [
      ...ALL,
      'CustomerPhone:read',
    ]);
    noPhone = await world.member(tenantA, 'Cajero A', ALL);
    productsOnly = await world.member(tenantA, 'Bodega A', ['Product:read']);

    await prisma.product.create({
      data: {
        id: ids.croquetas,
        tenantId: tenantA,
        name: 'Croquetas Premium Adulto',
        sku: 'CRQ-001',
        barcode: '0012345678905',
        quantity: 5,
        priceLists: {
          create: {
            tenantId: tenantA,
            globalPriceListId: publicListId,
            priceCents: 25000,
          },
        },
      },
    });
    await prisma.product.create({
      data: {
        id: ids.arena,
        tenantId: tenantA,
        name: 'Arena Sanitaria',
        hasVariants: true,
      },
    });
    const arenaList = await prisma.priceList.create({
      data: {
        tenantId: tenantA,
        productId: ids.arena,
        globalPriceListId: publicListId,
        priceCents: 0,
      },
    });
    await prisma.variant.create({
      data: {
        id: ids.arena10,
        tenantId: tenantA,
        productId: ids.arena,
        name: '10kg',
        sku: 'ARN-10',
        barcode: '7501234567890',
        quantity: 0,
        variantPrices: {
          create: {
            tenantId: tenantA,
            priceListId: arenaList.id,
            priceCents: 30000,
          },
        },
      },
    });
    await prisma.variant.create({
      data: {
        id: ids.arena5,
        tenantId: tenantA,
        productId: ids.arena,
        name: '5kg',
        sku: 'ARN-5',
        quantity: 3,
        variantPrices: {
          create: {
            tenantId: tenantA,
            priceListId: arenaList.id,
            priceCents: 18000,
          },
        },
      },
    });
    await prisma.product.create({
      data: {
        id: ids.service,
        tenantId: tenantA,
        name: 'Baño y corte',
        type: 'SERVICE',
        useStock: false,
      },
    });

    await prisma.customer.create({
      data: {
        id: ids.jose,
        tenantId: tenantA,
        firstName: 'José',
        lastName: 'Pérez',
        phoneCountryCode: '52',
        phone: '5512345678',
        email: 'jose@example.com',
        pets: {
          create: {
            tenantId: tenantA,
            name: 'Firulais',
            nameKey: 'firulais',
            species: 'DOG',
            createdVia: 'POS',
          },
        },
      },
    });
    await prisma.customer.create({
      data: {
        id: ids.ana,
        tenantId: tenantA,
        firstName: 'Ana',
        lastName: 'Gómez',
      },
    });

    const confirmedAt = new Date('2026-12-03T18:00:00.000Z');
    await prisma.sale.create({
      data: {
        id: ids.sale45,
        tenantId: tenantA,
        userId: full.userId,
        customerId: ids.jose,
        status: 'CONFIRMED',
        folio: 'A-202612-000045',
        totalCents: 25000,
        confirmedAt: new Date('2026-12-01T18:00:00.000Z'),
      },
    });
    await prisma.sale.create({
      data: {
        id: ids.order46,
        tenantId: tenantA,
        userId: full.userId,
        customerId: ids.jose,
        status: 'CONFIRMED',
        folio: 'A-202612-000046',
        totalCents: 31000,
        confirmedAt,
        deliveryMethod: 'CARRIER',
        fulfillmentMode: 'DELIVERY',
      },
    });
    await prisma.sale.create({
      data: {
        id: ids.draft,
        tenantId: tenantA,
        userId: full.userId,
        customerId: ids.jose,
        status: 'DRAFT',
      },
    });
    await prisma.shipment.create({
      data: {
        id: ids.shipment,
        tenantId: tenantA,
        saleId: ids.order46,
        status: 'IN_TRANSIT',
        provider: 'ENVIOS_PERROS',
        carrier: 'DHL',
        service: 'Económica',
        trackingNumber: 'TRK123456789MX',
        quotedCostCents: 15000,
        labelFormat: 'thermal_4x6',
        cartaPorte: {},
        package: {},
        providerRef: {},
        createdByUserId: full.userId,
      },
    });
    await prisma.quotation.create({
      data: {
        id: ids.quote77,
        tenantId: tenantA,
        sellerUserId: full.userId,
        customerId: ids.jose,
        folio: 'C-202612-000077',
        totalCents: 9900,
      },
    });

    // ── Tenant B (isolation) ──
    const tenantB = await world.tenant('Search B');
    memberB = await world.member(tenantB, 'Gerente B', ALL);
    await prisma.product.create({
      data: {
        id: ids.productB,
        tenantId: tenantB,
        name: 'Croquetas de la sucursal B',
        sku: 'CRQ-001',
      },
    });

    // ── Tenant C (cap) ──
    const tenantC = await world.tenant('Search C');
    cappedMember = await world.member(tenantC, 'Gerente C', ALL);
    await prisma.customer.createMany({
      data: Array.from({ length: 105 }, (_, i) => ({
        tenantId: tenantC,
        firstName: 'Capped',
        lastName: `Cliente ${i}`,
      })),
    });

    // ── Tenant D (digits folio scoped by kind) ── two orders inserted
    // before the only sale with the same running number.
    const tenantD = await world.tenant('Search D');
    folioMember = await world.member(tenantD, 'Gerente D', ALL);
    for (const folio of ['A-202610-000088', 'A-202611-000088']) {
      await prisma.sale.create({
        data: {
          tenantId: tenantD,
          userId: folioMember.userId,
          status: 'CONFIRMED',
          folio,
          totalCents: 100,
          confirmedAt: new Date('2026-11-01T18:00:00.000Z'),
          deliveryMethod: 'CARRIER',
          fulfillmentMode: 'DELIVERY',
        },
      });
    }
    await prisma.sale.create({
      data: {
        id: ids.sale88,
        tenantId: tenantD,
        userId: folioMember.userId,
        status: 'CONFIRMED',
        folio: 'A-202612-000088',
        totalCents: 100,
        confirmedAt: new Date('2026-12-01T18:00:00.000Z'),
      },
    });
  });

  afterAll(async () => {
    await world.cleanup();
    if (createdPriceListIds.length > 0) {
      await prisma.globalPriceList.deleteMany({
        where: { id: { in: createdPriceListIds } },
      });
    }
    await app?.close();
    await disconnectWorldPrisma();
  });

  const search = (member: SeededMember, query: Record<string, string>) =>
    request(server())
      .get('/search')
      .query(query)
      .set('Authorization', `Bearer ${member.token}`);

  const group = (body: any, scope: string) =>
    body.groups.find((g: any) => g.scope === scope);

  it('answers every readable scope in canonical order with the S7 shape', async () => {
    const res = await search(full, { q: 'croqueta' });
    expect(res.status).toBe(200);
    expect(res.body.groups.map((g: any) => g.scope)).toEqual([
      'products',
      'customers',
      'sales',
      'orders',
      'quotations',
      'shipments',
    ]);
    const products = group(res.body, 'products');
    expect(products).toMatchObject({
      total: 1,
      totalCapped: false,
      hasMore: false,
    });
    expect(products.items).toEqual([
      {
        id: ids.croquetas,
        title: 'Croquetas Premium Adulto',
        subtitle: 'CRQ-001',
        meta: {
          kind: 'PRODUCT',
          productId: ids.croquetas,
          variantId: null,
          presentationId: null,
          sellInPos: true,
          stock: 5,
          stockDisplay: '5',
          addable: true,
          priceCents: 25000,
          sku: 'CRQ-001',
          barcode: '0012345678905',
          brand: null,
          isService: false,
          hasVariants: false,
          // bulk-read-gaps — additive bulk flags (scale 1 here).
          soldInBulk: false,
          quantityScale: 1,
          displayUnit: null,
          presentation: null,
        },
      },
    ]);
    expect(res.body.exact).toBeNull();
  });

  it('customers scope hides archived customers (D14) and shows them again once restored', async () => {
    const archivedId = randomUUID();
    await prisma.customer.create({
      data: {
        id: archivedId,
        tenantId: tenantA,
        firstName: 'Zacarías',
        lastName: 'Archivado',
        archivedAt: new Date('2026-12-05T18:00:00.000Z'),
      },
    });
    try {
      const hidden = await search(full, {
        q: 'zacarias archivado',
        scopes: 'customers',
      });
      expect(group(hidden.body, 'customers').items).toEqual([]);
      expect(group(hidden.body, 'customers').total).toBe(0);

      await prisma.customer.update({
        where: { id: archivedId },
        data: { archivedAt: null },
      });
      const shown = await search(full, {
        q: 'zacarias archivado',
        scopes: 'customers',
      });
      expect(group(shown.body, 'customers').items[0].id).toBe(archivedId);
    } finally {
      await prisma.customer.delete({ where: { id: archivedId } });
    }
  });

  it('is accent- and case-insensitive both ways', async () => {
    const accented = await search(full, { q: 'CROQUETÁ', scopes: 'products' });
    expect(group(accented.body, 'products').items[0].id).toBe(ids.croquetas);
    const customer = await search(full, {
      q: 'jose perez',
      scopes: 'customers',
    });
    expect(group(customer.body, 'customers').items[0].id).toBe(ids.jose);
    const service = await search(full, { q: 'bano', scopes: 'products' });
    expect(group(service.body, 'products').items[0].meta).toMatchObject({
      productId: ids.service,
      isService: true,
      stock: null,
      addable: true,
    });
  });

  it('variant parent rows are not addable; variant rows carry their own stock and price', async () => {
    const parent = await search(full, { q: 'arena', scopes: 'products' });
    expect(group(parent.body, 'products').items).toEqual([
      expect.objectContaining({
        id: ids.arena,
        meta: expect.objectContaining({
          variantId: null,
          hasVariants: true,
          addable: false,
          stock: 3,
          priceCents: 18000,
        }),
      }),
    ]);
    const variant = await search(full, { q: 'arena 5kg', scopes: 'products' });
    expect(group(variant.body, 'products').items).toEqual([
      expect.objectContaining({
        id: ids.arena5,
        title: 'Arena Sanitaria — 5kg',
        meta: expect.objectContaining({
          productId: ids.arena,
          variantId: ids.arena5,
          stock: 3,
          addable: true,
          priceCents: 18000,
        }),
      }),
    ]);
  });

  // multi-axis-variants T3 (S8) — no reader change: the variant name of a
  // product with axes is composed from every axis value ("Grande / Rojo",
  // S4), and the variant branch ranks «product name + variant name», so any
  // axis value hits. Rows are written as the products API writes them.
  it('a variant is found by any of its axis values (multi-axis S8)', async () => {
    const tenantE = await world.tenant('Search E');
    const member = await world.member(tenantE, 'Gerente E', ['Product:read']);
    const productId = randomUUID();
    await prisma.product.create({
      data: {
        id: productId,
        tenantId: tenantE,
        name: 'Collar Nylon',
        hasVariants: true,
      },
    });
    const size = await prisma.productAxis.create({
      data: { productId, tenantId: tenantE, name: 'Tamaño', position: 0 },
    });
    const color = await prisma.productAxis.create({
      data: { productId, tenantId: tenantE, name: 'Color', position: 1 },
    });
    const variantIds: Record<string, string> = {};
    for (const [sizeValue, colorValue] of [
      ['Chico', 'Azul'],
      ['Grande', 'Rojo'],
    ]) {
      const id = randomUUID();
      variantIds[colorValue] = id;
      await prisma.variant.create({
        data: {
          id,
          tenantId: tenantE,
          productId,
          name: `${sizeValue} / ${colorValue}`,
          option: 'Tamaño',
          value: sizeValue,
          combinationKey: `${sizeValue.toLowerCase()}\u001f${colorValue.toLowerCase()}`,
          quantity: 2,
          optionValues: {
            create: [
              { tenantId: tenantE, axisId: size.id, value: sizeValue },
              { tenantId: tenantE, axisId: color.id, value: colorValue },
            ],
          },
        },
      });
    }

    for (const q of ['rojo', 'collar rojo', 'grande', 'collar grande rojo']) {
      const res = await search(member, { q, scopes: 'products' });
      expect(res.status).toBe(200);
      expect(group(res.body, 'products').items).toEqual([
        expect.objectContaining({
          id: variantIds.Rojo,
          title: 'Collar Nylon — Grande / Rojo',
          meta: expect.objectContaining({ variantId: variantIds.Rojo }),
        }),
      ]);
    }
  });

  it('exact SKU ignores spaces and case and carries the full item', async () => {
    const res = await search(full, { q: '  crq-001 ' });
    expect(res.body.exact).toEqual({
      scope: 'products',
      item: expect.objectContaining({
        id: ids.croquetas,
        match: { field: 'sku', value: 'CRQ-001' },
        meta: expect.objectContaining({
          productId: ids.croquetas,
          addable: true,
        }),
      }),
    });
  });

  it('exact barcode: UPC-A (12) finds the stored EAN-13 with one leading zero', async () => {
    const res = await search(full, { q: '012345678905' });
    expect(res.body.exact?.scope).toBe('products');
    expect(res.body.exact.item).toMatchObject({
      id: ids.croquetas,
      match: { field: 'barcode', value: '0012345678905' },
    });
    // Never arbitrary stripping: two leading zeros less is no exact hit.
    const stripped = await search(full, { q: '12345678905' });
    expect(stripped.body.exact).toBeNull();
  });

  it('exact variant barcode → the variant row (out of stock → not addable)', async () => {
    const res = await search(full, { q: '7501234567890' });
    expect(res.body.exact).toEqual({
      scope: 'products',
      item: expect.objectContaining({
        id: ids.arena10,
        meta: expect.objectContaining({
          productId: ids.arena,
          variantId: ids.arena10,
          stock: 0,
          addable: false,
          priceCents: 30000,
        }),
      }),
    });
  });

  it('exact full folio: sale A- and quotation C-', async () => {
    const sale = await search(full, { q: 'a-202612-000045' });
    expect(sale.body.exact).toEqual({
      scope: 'sales',
      item: {
        id: ids.sale45,
        title: 'A-202612-000045',
        subtitle: 'José Pérez',
        meta: {
          saleId: ids.sale45,
          folio: 'A-202612-000045',
          status: 'CONFIRMED',
          totalCents: 25000,
          createdAt: expect.any(String),
          customerName: 'José Pérez',
        },
      },
    });
    const quote = await search(full, { q: 'C-202612-000077' });
    expect(quote.body.exact).toEqual({
      scope: 'quotations',
      item: expect.objectContaining({
        id: ids.quote77,
        title: 'C-202612-000077',
        meta: expect.objectContaining({
          quotationId: ids.quote77,
          status: 'DRAFT',
          totalCents: 9900,
          expiresAt: null,
          customerName: 'José Pérez',
        }),
      }),
    });
  });

  it('digits-only folio is exact only when unique', async () => {
    const unique = await search(full, { q: '77' });
    expect(unique.body.exact?.item.id).toBe(ids.quote77);
    const order = await search(full, { q: '0046' });
    expect(order.body.exact).toMatchObject({
      scope: 'orders',
      item: { id: ids.order46 },
    });
  });

  it('digits-only folio exact is filtered by the requested kind before the uniqueness check', async () => {
    const sales = await search(folioMember, { q: '88', scopes: 'sales' });
    expect(sales.body.exact).toMatchObject({
      scope: 'sales',
      item: { id: ids.sale88 },
    });
    // Two orders share the number → ambiguous in `orders` and in «Todo».
    const orders = await search(folioMember, { q: '88', scopes: 'orders' });
    expect(orders.body.exact).toBeNull();
    const all = await search(folioMember, { q: '88' });
    expect(all.body.exact).toBeNull();
  });

  it('SKU exact is index-backed: expression index on (tenantId, lower(btrim(sku)))', async () => {
    const rows = await prisma.$queryRaw<
      { tablename: string; indexname: string; indexdef: string }[]
    >`
      SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE tablename IN ('products', 'variants')
        AND indexname IN (
          'products_tenantId_sku_idx', 'variants_tenantId_sku_idx',
          'products_tenantId_sku_lower_idx', 'variants_tenantId_sku_lower_idx'
        )
      ORDER BY indexname`;
    expect(rows.map((r) => r.indexname)).toEqual([
      'products_tenantId_sku_lower_idx',
      'variants_tenantId_sku_lower_idx',
    ]);
    // The index expression is exactly the predicate of the SKU exact lookup
    // (`lower(btrim(p."sku")) = $q`), so PostgreSQL can serve it from the
    // index once the planner prefers it (plan choice on near-empty test
    // tables is not asserted: stats make it flip to the plain tenant index).
    expect(rows.map((r) => r.indexdef)).toEqual([
      expect.stringMatching(
        /^CREATE INDEX "products_tenantId_sku_lower_idx" ON public\.products USING btree \("tenantId", lower\(btrim\(sku\)\)\)$/,
      ),
      expect.stringMatching(
        /^CREATE INDEX "variants_tenantId_sku_lower_idx" ON public\.variants USING btree \("tenantId", lower\(btrim\(sku\)\)\)$/,
      ),
    ]);
  });

  it('exact tracking number → shipment; orders match by tracking number', async () => {
    const res = await search(full, { q: 'trk123456789mx' });
    expect(res.body.exact).toEqual({
      scope: 'shipments',
      item: {
        id: ids.shipment,
        title: 'TRK123456789MX',
        subtitle: 'DHL · A-202612-000046',
        meta: {
          saleId: ids.order46,
          shipmentId: ids.shipment,
          carrier: 'DHL',
          trackingNumber: 'TRK123456789MX',
          status: 'IN_TRANSIT',
        },
      },
    });
    const partial = await search(full, { q: 'TRK1234', scopes: 'orders' });
    expect(group(partial.body, 'orders').items).toEqual([
      {
        id: ids.order46,
        title: 'A-202612-000046',
        subtitle: 'José Pérez',
        match: { field: 'trackingNumber', value: 'TRK123456789MX' },
        meta: expect.objectContaining({
          saleId: ids.order46,
          deliveryMethod: 'CARRIER',
          carrier: 'DHL',
          trackingNumber: 'TRK123456789MX',
          shipmentStatus: 'IN_TRANSIT',
        }),
      },
    ]);
  });

  it('sales vs orders split by delivery method, by customer name; DRAFT excluded', async () => {
    const res = await search(full, { q: 'Pérez', scopes: 'sales,orders' });
    expect(group(res.body, 'sales').items.map((i: any) => i.id)).toEqual([
      ids.sale45,
    ]);
    expect(group(res.body, 'orders').items.map((i: any) => i.id)).toEqual([
      ids.order46,
    ]);
  });

  it('pet name match, purchases from confirmed sales', async () => {
    const res = await search(full, { q: 'firu', scopes: 'customers' });
    expect(group(res.body, 'customers').items).toEqual([
      {
        id: ids.jose,
        title: 'José Pérez',
        subtitle: 'jose@example.com',
        match: { field: 'pet', value: 'Firulais' },
        meta: {
          customerId: ids.jose,
          phone: '+525512345678',
          petNames: ['Firulais'],
          purchasesCount: 2,
          lastPurchaseAt: '2026-12-03T18:00:00.000Z',
        },
      },
    ]);
  });

  it('S8 phone: full + digits match with read:CustomerPhone; masked and no digits match without', async () => {
    const withPerm = await search(full, {
      q: '55 1234 5678',
      scopes: 'customers',
    });
    expect(group(withPerm.body, 'customers').items).toEqual([
      expect.objectContaining({
        id: ids.jose,
        match: { field: 'phone', value: '+525512345678' },
        meta: expect.objectContaining({ phone: '+525512345678' }),
      }),
    ]);

    const digits = await search(noPhone, {
      q: '5512345678',
      scopes: 'customers',
    });
    expect(group(digits.body, 'customers')).toEqual({
      scope: 'customers',
      total: 0,
      totalCapped: false,
      hasMore: false,
      items: [],
    });
    const byName = await search(noPhone, { q: 'José', scopes: 'customers' });
    expect(group(byName.body, 'customers').items[0].meta.phone).toBe(
      '55 **** 5678',
    );
  });

  it('tenant isolation: another sucursal never sees these rows', async () => {
    const a = await search(full, { q: 'croquetas', scopes: 'products' });
    expect(group(a.body, 'products').items.map((i: any) => i.id)).toEqual([
      ids.croquetas,
    ]);
    const b = await search(memberB, { q: 'croquetas' });
    expect(group(b.body, 'products').items.map((i: any) => i.id)).toEqual([
      ids.productB,
    ]);
    expect(group(b.body, 'customers').total).toBe(0);
    const bExact = await search(memberB, { q: 'A-202612-000045' });
    expect(bExact.body.exact).toBeNull();
    const bSku = await search(memberB, { q: 'crq-001' });
    expect(bSku.body.exact?.item.id).toBe(ids.productB);
  });

  it('scopes without read permission are omitted (groups and exact)', async () => {
    const res = await search(productsOnly, { q: 'A-202612-000045' });
    expect(res.status).toBe(200);
    expect(res.body.groups.map((g: any) => g.scope)).toEqual(['products']);
    expect(res.body.exact).toBeNull();
    const asked = await search(productsOnly, {
      q: 'jose',
      scopes: 'customers',
    });
    expect(asked.body).toEqual({ groups: [], exact: null });
  });

  it('total is capped at 100 with totalCapped; hasMore when more than the page', async () => {
    const res = await search(cappedMember, {
      q: 'capped',
      scopes: 'customers',
      limit: '10',
    });
    expect(group(res.body, 'customers')).toMatchObject({
      total: 100,
      totalCapped: true,
      hasMore: true,
    });
    expect(group(res.body, 'customers').items).toHaveLength(10);
  });

  // bulk-read-gaps (FE report 1-2) — presentation SKU / barcode hits and the
  // bulk flags on every product row.
  it('bulk: presentation barcode (UPC-A ↔ EAN-13) and SKU hit a PRESENTATION row; archived never; rows carry bulk flags', async () => {
    const tenantG = await world.tenant('Search granel');
    const member = await world.member(tenantG, 'Gerente G', ['Product:read']);
    const list = await prisma.globalPriceList.findFirstOrThrow({
      where: { isDefault: true },
    });
    const productId = randomUUID();
    await prisma.product.create({
      data: {
        id: productId,
        tenantId: tenantG,
        name: 'Croqueta granel',
        unit: 'KILOGRAMO',
        soldInBulk: true,
        quantityScale: 1000,
        quantity: 5000,
        priceLists: {
          create: {
            tenantId: tenantG,
            globalPriceListId: list.id,
            priceCents: 10000,
          },
        },
      },
    });
    const bag = await prisma.bulkPresentation.create({
      data: {
        tenantId: tenantG,
        productId,
        name: 'Bolsa 400 g',
        baseQuantity: 400,
        sku: 'CROQ-400',
        barcode: '0012345678912',
      },
    });
    await prisma.bulkPresentation.create({
      data: {
        tenantId: tenantG,
        productId,
        name: 'Costal viejo',
        baseQuantity: 1000,
        fixedPriceCents: 9000,
        sku: 'CROQ-OLD',
        barcode: '7509999999994',
        archivedAt: new Date(),
      },
    });

    const scan = await search(member, { q: '012345678912' });
    expect(scan.status).toBe(200);
    expect(scan.body.exact).toEqual({
      scope: 'products',
      item: {
        id: bag.id,
        title: 'Croqueta granel — Bolsa 400 g',
        subtitle: 'CROQ-400',
        match: { field: 'barcode', value: '0012345678912' },
        meta: expect.objectContaining({
          kind: 'PRESENTATION',
          productId,
          variantId: null,
          presentationId: bag.id,
          stock: 5000,
          stockDisplay: '5.000',
          addable: true,
          priceCents: 4000,
          sku: 'CROQ-400',
          barcode: '0012345678912',
          soldInBulk: true,
          quantityScale: 1000,
          displayUnit: 'kg',
          presentation: {
            id: bag.id,
            name: 'Bolsa 400 g',
            baseQuantity: 400,
            baseQuantityDisplay: '0.400',
            displayUnit: 'kg',
            priceCents: 4000,
            priceSource: 'COMPUTED',
          },
        }),
      },
    });

    const bySku = await search(member, { q: 'croq-400', scopes: 'products' });
    expect(bySku.body.exact?.item.meta.presentationId).toBe(bag.id);
    expect(group(bySku.body, 'products').items).toEqual([
      expect.objectContaining({
        id: bag.id,
        match: { field: 'sku', value: 'CROQ-400' },
      }),
    ]);

    // Archived presentations are never offered (exact or ranked).
    const archived = await search(member, { q: '7509999999994' });
    expect(archived.body.exact).toBeNull();
    expect(group(archived.body, 'products').items).toEqual([]);
    const archivedSku = await search(member, { q: 'croq-old' });
    expect(group(archivedSku.body, 'products').items).toEqual([]);

    // The product row carries the bulk flags (no extra GET before adding).
    const byName = await search(member, { q: 'croqueta', scopes: 'products' });
    expect(group(byName.body, 'products').items).toEqual([
      expect.objectContaining({
        id: productId,
        meta: expect.objectContaining({
          kind: 'PRODUCT',
          presentationId: null,
          presentation: null,
          soldInBulk: true,
          quantityScale: 1000,
          displayUnit: 'kg',
          stock: 5000,
          stockDisplay: '5.000',
          priceCents: 10000,
        }),
      }),
    ]);
  });

  it('integer products and variants carry scale-1 bulk flags', async () => {
    const res = await search(full, { q: 'arena 5kg', scopes: 'products' });
    expect(group(res.body, 'products').items[0].meta).toMatchObject({
      kind: 'VARIANT',
      presentationId: null,
      presentation: null,
      soldInBulk: false,
      quantityScale: 1,
      displayUnit: null,
      stockDisplay: '3',
    });
    const service = await search(full, { q: 'baño', scopes: 'products' });
    expect(group(service.body, 'products').items[0].meta).toMatchObject({
      kind: 'PRODUCT',
      stock: null,
      stockDisplay: null,
      soldInBulk: false,
    });
  });

  it('validates scopes and limit', async () => {
    expect((await search(full, { q: 'x', scopes: 'nope' })).status).toBe(400);
    expect((await search(full, { q: 'x', limit: '11' })).status).toBe(400);
    expect((await request(server()).get('/search?q=x')).status).toBe(401);
  });
});
