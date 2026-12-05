/**
 * audit-fixes D3 (PRODUCTOS-12, ROLES-21) — «Que no los vean; solo
 * inventario o gerencia.» Every /products response omits the purchase cost
 * and the margins derived from it unless the caller holds read:ProductCost.
 */
import {
  INestApplication,
  type CanActivate,
  type ExecutionContext,
  type Type,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import type { Server } from 'http';
import request from 'supertest';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import type {
  AppAbility,
  AppActions,
  AppSubjects,
} from '../auth/authorization/domain/permission';
import { redactProductCost } from './product-cost-visibility';

const UUID = 'b5e2b8fd-bdfd-471f-b687-ec340d578885';
const VARIANT = 'c6f3c9fe-cefe-482a-8798-fd451e689996';

const margin = { amountCents: 50, amountDecimal: 0.5, percent: 33 };
const createdAt = new Date('2026-12-05T10:00:00.000Z');

/** Shape of buildFullResponse (product + variants + price lists). */
function fullProduct() {
  return {
    id: UUID,
    name: 'Croquetas',
    purchaseCost: {
      mode: 'NET',
      netCents: 100,
      grossCents: 116,
      netDecimal: 1,
      grossDecimal: 1.16,
    },
    createdAt,
    priceLists: [
      {
        id: 'pl-1',
        priceCents: 174,
        margin,
        tierPrices: [{ id: 't-1', minQuantity: 5, priceCents: 160, margin }],
      },
    ],
    variants: [
      {
        id: VARIANT,
        name: 'Chico',
        purchaseNetCostCents: 90,
        purchaseNetCostDecimal: 0.9,
        variantPrices: [
          {
            id: 'vp-1',
            priceCents: 150,
            margin,
            tierPrices: [
              { id: 'vt-1', minQuantity: 3, priceCents: 140, margin },
            ],
          },
        ],
      },
    ],
  };
}

/** Shape of findAll rows (flat persistence columns). */
function listRow() {
  return {
    id: UUID,
    name: 'Croquetas',
    purchaseCostMode: 'NET',
    purchaseNetCostCents: 100,
    purchaseGrossCostCents: 116,
    quantity: 4,
  };
}

const COST_KEYS = [
  'purchaseCost',
  'purchaseCostMode',
  'purchaseNetCostCents',
  'purchaseGrossCostCents',
  'purchaseNetCostDecimal',
  'purchaseGrossCostDecimal',
  'margin',
];

function collectKeys(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => collectKeys(v, out));
  else if (value && typeof value === 'object' && !(value instanceof Date)) {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      collectKeys(v, out);
    }
  }
  return out;
}

describe('redactProductCost', () => {
  it('drops every cost and margin key at any depth, keeping the rest', () => {
    const redacted = redactProductCost(fullProduct());
    const keys = collectKeys(redacted);
    for (const key of COST_KEYS) expect(keys).not.toContain(key);
    expect(redacted).toEqual({
      id: UUID,
      name: 'Croquetas',
      createdAt,
      priceLists: [
        {
          id: 'pl-1',
          priceCents: 174,
          tierPrices: [{ id: 't-1', minQuantity: 5, priceCents: 160 }],
        },
      ],
      variants: [
        {
          id: VARIANT,
          name: 'Chico',
          variantPrices: [
            {
              id: 'vp-1',
              priceCents: 150,
              tierPrices: [{ id: 'vt-1', minQuantity: 3, priceCents: 140 }],
            },
          ],
        },
      ],
    });
  });

  it('keeps Dates, primitives, null and undefined untouched', () => {
    expect(redactProductCost(createdAt)).toBe(createdAt);
    expect(redactProductCost(null)).toBeNull();
    expect(redactProductCost(undefined)).toBeUndefined();
    expect(redactProductCost(7)).toBe(7);
    expect(redactProductCost([listRow()])).toEqual([
      { id: UUID, name: 'Croquetas', quantity: 4 },
    ]);
  });

  it('does not mutate the input', () => {
    const input = fullProduct();
    redactProductCost(input);
    expect(input).toEqual(fullProduct());
  });
});

type ProductBody = {
  name?: string;
  purchaseCost?: { netCents: number };
  purchaseNetCostCents?: number;
  purchaseNetCostDecimal?: number;
  priceLists?: Array<{ margin?: unknown }>;
};

type Grant = [AppActions, AppSubjects];
const TOKENS: Record<string, Grant[]> = {
  'super-admin': [['manage', 'all']],
  manager: [
    ['read', 'Product'],
    ['update', 'Product'],
    ['create', 'Product'],
    ['read', 'ProductCost'],
  ],
  // Can edit (and therefore SET) the cost, but cannot read it back (D3).
  editor: [
    ['read', 'Product'],
    ['update', 'Product'],
    ['create', 'Product'],
  ],
  seller: [['read', 'Product']],
  // manage:Product is a different subject: it does not imply ProductCost.
  'product-manage': [['manage', 'Product']],
};

/** Stands in for JwtAuthGuard + PermissionsGuard: attaches request.ability. */
class TestAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      headers: { authorization?: string };
      ability?: AppAbility;
    }>();
    const token = (req.headers.authorization ?? '').replace('Bearer ', '');
    const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
    for (const [action, subject] of TOKENS[token] ?? []) can(action, subject);
    req.ability = build();
    return true;
  }
}

class AllowGuard implements CanActivate {
  canActivate(): boolean {
    return true;
  }
}

describe('ProductsController — D3 cost visibility', () => {
  let app: INestApplication;
  let service: Record<string, jest.Mock>;

  beforeEach(async () => {
    service = {
      findAll: jest.fn().mockResolvedValue([listRow()]),
      findOne: jest.fn().mockResolvedValue(fullProduct()),
      create: jest.fn().mockResolvedValue(fullProduct()),
      update: jest.fn().mockResolvedValue(fullProduct()),
      getVariants: jest.fn().mockResolvedValue(fullProduct().variants),
      updateVariant: jest.fn().mockResolvedValue(fullProduct().variants[0]),
      getVariantPrices: jest
        .fn()
        .mockResolvedValue(fullProduct().variants[0].variantPrices),
      getPriceLists: jest.fn().mockResolvedValue(fullProduct().priceLists),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [ProductsController],
      providers: [{ provide: ProductsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(TestAuthGuard as Type<CanActivate>)
      .overrideGuard(TenantContextGuard)
      .useClass(AllowGuard as Type<CanActivate>)
      .overrideGuard(PermissionsGuard)
      .useClass(AllowGuard as Type<CanActivate>)
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const server = () => app.getHttpServer() as Server;
  const as = (token: string) => `Bearer ${token}`;

  const READS: Array<[string, string]> = [
    ['GET /products', '/products'],
    ['GET /products/:id', `/products/${UUID}`],
    ['GET /products/:id/variants', `/products/${UUID}/variants`],
    [
      'GET /products/:id/variants/:variantId/prices',
      `/products/${UUID}/variants/${VARIANT}/prices`,
    ],
    ['GET /products/:id/price-lists', `/products/${UUID}/price-lists`],
  ];

  describe.each(READS)('%s', (_label, url) => {
    it.each(['seller', 'editor', 'product-manage'])(
      'omits cost and margins for %s (no read:ProductCost)',
      async (token) => {
        const res = await request(server())
          .get(url)
          .set('Authorization', as(token))
          .expect(200);
        const keys = collectKeys(res.body);
        for (const key of COST_KEYS) expect(keys).not.toContain(key);
        expect(keys).toContain('id');
      },
    );

    it.each(['manager', 'super-admin'])(
      'keeps cost and margins for %s',
      async (token) => {
        const res = await request(server())
          .get(url)
          .set('Authorization', as(token))
          .expect(200);
        const keys = collectKeys(res.body);
        expect(COST_KEYS.some((key) => keys.has(key))).toBe(true);
      },
    );
  });

  it('PATCH /products/:id still writes the cost but hides it from an editor without read:ProductCost', async () => {
    const res = await request(server())
      .patch(`/products/${UUID}`)
      .set('Authorization', as('editor'))
      .send({ purchaseCost: { mode: 'NET', valueCents: 120 } })
      .expect(200);
    expect(service.update).toHaveBeenCalledWith(
      UUID,
      expect.objectContaining({
        purchaseCost: { mode: 'NET', valueCents: 120 },
      }),
    );
    const body = res.body as ProductBody;
    expect(body.purchaseCost).toBeUndefined();
    expect(body.priceLists?.[0].margin).toBeUndefined();
  });

  it('PATCH /products/:id returns the cost to the manager', async () => {
    const res = await request(server())
      .patch(`/products/${UUID}`)
      .set('Authorization', as('manager'))
      .send({ purchaseCost: { mode: 'NET', valueCents: 120 } })
      .expect(200);
    const body = res.body as ProductBody;
    expect(body.purchaseCost?.netCents).toBe(100);
    expect(body.priceLists?.[0].margin).toEqual(margin);
  });

  it('PATCH /products/:id/variants/:variantId hides the variant cost from an editor', async () => {
    const res = await request(server())
      .patch(`/products/${UUID}/variants/${VARIANT}`)
      .set('Authorization', as('editor'))
      .send({ purchaseNetCostCents: 95 })
      .expect(200);
    const body = res.body as ProductBody;
    expect(body.purchaseNetCostCents).toBeUndefined();
    expect(body.purchaseNetCostDecimal).toBeUndefined();
    expect(body.name).toBe('Chico');
  });
});
