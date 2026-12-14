/**
 * move-sale / T4 (FE ask; doc 79 §4, §11) — LINK_EXISTING with an explicit
 * `targetVariantId`, against REAL PostgreSQL with the real guards, the real
 * move, the stock journal and the product-link store:
 *
 *   Centro: «Collar» (variants S, M; SKUs nobody else has, so the automatic
 *     matching of «vincular existentes» pairs nothing) and «Correa» (no
 *     variants); the sale: Collar M ×1 (or Correa ×1), paid in cash, no till
 *     movement.
 *   Norte: «Collar N» (variants Chico, Mediano 5 in stock, Grande), «Otro»
 *     (variant X), an OPEN till of the person.
 *
 * Proves: picking «Mediano» for the M line links the products, pairs C-M ↔
 * N-Mediano (PAIR_VARIANTS audited) and deducts Mediano; a variant of
 * another product, a plain line and a target variant already paired to
 * another variant of the group answer 400 RESOLUTION_INVALID and write
 * nothing; omitted keeps the previous answer (400 VARIANT_NOT_LINKED).
 * T4b: two lines of the same variant with different picks (CONFLICTING),
 * no `update:Product` in the target (NO_PERMISSION) and the same
 * Idempotency-Key with only `targetVariantId` changed (409
 * IDEMPOTENCY_KEY_REUSED) — each writes nothing more.
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
} from '../delivery-zones/test-support/delivery-zone-world';
import type { MoveResult } from './application/sale-move-command.service';
import type { MovePreviewView } from './application/sale-move-preview.service';
import { SaleMovesModule } from './sale-moves.module';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;
const jwt = new JwtService({
  secret: TEST_JWT_SECRET,
  signOptions: { expiresIn: '1h' },
});
const GRANTS = [
  'Sale:read',
  'Sale:move',
  'Product:read',
  'Product:update',
  'Customer:read',
];

describeIfDb(
  'move sale — LINK_EXISTING with an explicit targetVariantId (PostgreSQL, T4)',
  () => {
    const prisma = worldPrisma();
    const world = new ZoneWorld();
    const tenants: string[] = [];
    let app: INestApplication;
    const server = () => app.getHttpServer() as App;
    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

    beforeAll(async () => {
      app = await createZoneTestApp({
        imports: [
          ConfigModule.forRoot({
            isGlobal: true,
            ignoreEnvFile: true,
            load: [
              () => ({
                PROMOTIONS_BUSINESS_TIMEZONE: 'America/Mexico_City',
                JWT_SECRET: TEST_JWT_SECRET,
                JWT_REFRESH_SECRET: 'move-sale-variant-refresh',
                SPACES_BUCKET: 'unused',
                SPACES_ENDPOINT: 'https://unused.invalid',
                SPACES_REGION: 'unused',
                SPACES_ACCESS_KEY_ID: 'unused',
                SPACES_SECRET_ACCESS_KEY: 'unused',
                SPACES_PUBLIC_BASE_URL: 'https://unused.invalid',
                SPACES_UPLOAD_MAX_MB: '5',
              }),
            ],
          }),
          EventEmitterModule.forRoot(),
          SaleMovesModule,
        ],
      });
    });

    afterEach(async () => {
      if (tenants.length) {
        await prisma.productLinkEvent.deleteMany({
          where: {
            OR: [
              { sourceTenantId: { in: tenants } },
              { targetTenantId: { in: tenants } },
            ],
          },
        });
        const pm = await prisma.productLinkMember.findMany({
          where: { tenantId: { in: tenants } },
          select: { groupId: true },
        });
        await prisma.productLinkGroup.deleteMany({
          where: { id: { in: pm.map((m) => m.groupId) } },
        });
      }
      await world.cleanup();
      tenants.length = 0;
    });

    afterAll(async () => {
      await app?.close();
      await disconnectWorldPrisma();
    });

    async function grant(
      userId: string,
      tenantId: string,
      grants: string[] = GRANTS,
    ) {
      const role = await prisma.role.create({
        data: { tenantId, name: `move-variant-${randomUUID()}` },
      });
      for (const g of grants) {
        const [subject, action] = g.split(':');
        const permission = await prisma.permission.upsert({
          where: { subject_action: { subject, action } },
          update: {},
          create: { subject, action, description: `${action} ${subject}` },
        });
        await prisma.rolePermission.create({
          data: { roleId: role.id, permissionId: permission.id },
        });
      }
      await prisma.tenantMembership.create({
        data: { userId, tenantId, roleId: role.id },
      });
    }

    async function seed(
      line: 'COLLAR_M' | 'CORREA' = 'COLLAR_M',
      opts: { secondLine?: boolean; norteGrants?: string[] } = {},
    ) {
      const centro = await world.tenant('Centro');
      const norte = await world.tenant('Norte');
      tenants.push(centro, norte);
      const person = await world.member(centro, 'Ana Mover', GRANTS);
      await grant(person.userId, norte, opts.norteGrants);
      const norteToken = jwt.sign({
        sub: person.userId,
        email: `${person.userId}@dz.test`,
        tenantId: norte,
        tenantSlug: `dz-${norte}`,
        isSuperAdmin: false,
      });
      const tag = randomUUID().slice(0, 6);
      const collarC = await prisma.product.create({
        data: { tenantId: centro, name: 'Collar', hasVariants: true },
      });
      const cS = await prisma.variant.create({
        data: {
          tenantId: centro,
          productId: collarC.id,
          name: 'S',
          sku: `C-S-${tag}`,
          quantity: 3,
        },
      });
      const cM = await prisma.variant.create({
        data: {
          tenantId: centro,
          productId: collarC.id,
          name: 'M',
          sku: `C-M-${tag}`,
          quantity: 3,
        },
      });
      const correa = await prisma.product.create({
        data: { tenantId: centro, name: 'Correa', quantity: 3 },
      });
      const collarN = await prisma.product.create({
        data: { tenantId: norte, name: 'Collar N', hasVariants: true },
      });
      const nChico = await prisma.variant.create({
        data: {
          tenantId: norte,
          productId: collarN.id,
          name: 'Chico',
          sku: `N-CH-${tag}`,
          quantity: 5,
        },
      });
      const nMediano = await prisma.variant.create({
        data: {
          tenantId: norte,
          productId: collarN.id,
          name: 'Mediano',
          sku: `N-ME-${tag}`,
          quantity: 5,
        },
      });
      const nGrande = await prisma.variant.create({
        data: {
          tenantId: norte,
          productId: collarN.id,
          name: 'Grande',
          sku: `N-GR-${tag}`,
          quantity: 5,
        },
      });
      const otro = await prisma.product.create({
        data: { tenantId: norte, name: 'Otro', hasVariants: true },
      });
      const otroX = await prisma.variant.create({
        data: {
          tenantId: norte,
          productId: otro.id,
          name: 'X',
          sku: `N-X-${tag}`,
          quantity: 5,
        },
      });
      const correaN = await prisma.product.create({
        data: { tenantId: norte, name: 'Correa N', quantity: 4 },
      });
      const register = await prisma.cashRegister.create({
        data: { tenantId: norte, name: `Caja ${tag}` },
      });
      const till = await prisma.cashSession.create({
        data: {
          tenantId: norte,
          registerId: register.id,
          cashierUserId: person.userId,
          openingCents: 0,
        },
      });
      const sale = await prisma.sale.create({
        data: {
          tenantId: centro,
          userId: person.userId,
          status: 'CONFIRMED',
          folio: `A-202612-${tag}`,
          subtotalCents: 10000,
          totalCents: 10000,
          paidCents: 10000,
          debtCents: 0,
          paymentStatus: 'PAID',
          confirmedAt: new Date('2026-12-10T17:00:00.000Z'),
        },
      });
      const item = await prisma.saleItem.create({
        data:
          line === 'COLLAR_M'
            ? {
                tenantId: centro,
                saleId: sale.id,
                productId: collarC.id,
                variantId: cM.id,
                productName: 'Collar',
                variantName: 'M',
                quantity: 1,
                unitPriceCents: 10000,
              }
            : {
                tenantId: centro,
                saleId: sale.id,
                productId: correa.id,
                productName: 'Correa',
                quantity: 1,
                unitPriceCents: 10000,
              },
      });
      // T4b — a second line of the same variant (Collar M ×1 again).
      const item2 = opts.secondLine
        ? await prisma.saleItem.create({
            data: {
              tenantId: centro,
              saleId: sale.id,
              productId: collarC.id,
              variantId: cM.id,
              productName: 'Collar',
              variantName: 'M',
              quantity: 1,
              unitPriceCents: 0,
            },
          })
        : null;
      await prisma.stockMovement.create({
        data: {
          tenantId: centro,
          productId: line === 'COLLAR_M' ? collarC.id : correa.id,
          variantId: line === 'COLLAR_M' ? cM.id : null,
          productName: line === 'COLLAR_M' ? 'Collar' : 'Correa',
          variantLabel: line === 'COLLAR_M' ? 'M' : null,
          bucketKind: line === 'COLLAR_M' ? 'VARIANT' : 'PRODUCT_UNTRACKED',
          type: 'SALE',
          delta: -1,
          balanceAfter: 3,
          productBalanceAfter: 3,
          groupType: 'SALE',
          groupId: sale.id,
          actorDisplayName: 'Ana Mover',
        },
      });
      await prisma.salePayment.create({
        data: {
          tenantId: centro,
          saleId: sale.id,
          method: 'CASH',
          amountCents: 10000,
        },
      });
      return {
        centro,
        norte,
        person,
        norteToken,
        collarC,
        cS,
        cM,
        correa,
        collarN,
        nChico,
        nMediano,
        nGrande,
        otro,
        otroX,
        correaN,
        till,
        sale,
        item,
        item2,
      };
    }
    type World = Awaited<ReturnType<typeof seed>>;

    async function move(
      s: World,
      resolution: Record<string, unknown>,
    ): Promise<{ status: number; body: Record<string, unknown> }> {
      const p = await request(server())
        .post(`/sales/${s.sale.id}/move/preview`)
        .set(auth(s.person.token))
        .send({ targetTenantId: s.norte });
      expect([p.status, p.body]).toEqual([200, expect.anything()]);
      const view = p.body as MovePreviewView;
      // The preview keeps its shape (no variant options added).
      expect(view.lines[0].target).toMatchObject({ status: 'NOT_LINKED' });
      const res = await request(server())
        .post(`/sales/${s.sale.id}/move`)
        .set(auth(s.person.token))
        .set('Idempotency-Key', randomUUID())
        .send({
          targetTenantId: s.norte,
          targetCashSessionId: s.till.id,
          reason: 'Se registró en la sucursal equivocada',
          token: view.token,
          productResolutions: [{ lineId: s.item.id, ...resolution }],
        });
      return { status: res.status, body: res.body as Record<string, unknown> };
    }

    /** T4b — the preview token, then POSTs with any key / resolutions. */
    async function previewToken(s: World): Promise<string> {
      const p = await request(server())
        .post(`/sales/${s.sale.id}/move/preview`)
        .set(auth(s.person.token))
        .send({ targetTenantId: s.norte });
      expect([p.status, p.body]).toEqual([200, expect.anything()]);
      return (p.body as MovePreviewView).token;
    }
    async function post(
      s: World,
      token: string,
      key: string,
      productResolutions: Record<string, unknown>[],
    ): Promise<{ status: number; body: Record<string, unknown> }> {
      const res = await request(server())
        .post(`/sales/${s.sale.id}/move`)
        .set(auth(s.person.token))
        .set('Idempotency-Key', key)
        .send({
          targetTenantId: s.norte,
          targetCashSessionId: s.till.id,
          reason: 'Se registró en la sucursal equivocada',
          token,
          productResolutions,
        });
      return { status: res.status, body: res.body as Record<string, unknown> };
    }
    /** No link, pair or link audit row of the origin product. */
    const noLinkWritten = async (s: World) => {
      expect(
        await prisma.productLinkMember.count({
          where: { productId: { in: [s.collarC.id, s.collarN.id] } },
        }),
      ).toBe(0);
      expect(
        await prisma.productVariantLink.count({
          where: { variantId: { in: [s.cM.id, s.nMediano.id, s.nGrande.id] } },
        }),
      ).toBe(0);
      expect(
        await prisma.productLinkEvent.count({
          where: { sourceTenantId: s.centro },
        }),
      ).toBe(0);
    };

    const qty = async (id: string) =>
      (await prisma.variant.findUniqueOrThrow({ where: { id } })).quantity;
    const nothingWritten = async (s: World) => {
      expect(
        (await prisma.sale.findUniqueOrThrow({ where: { id: s.sale.id } }))
          .status,
      ).toBe('CONFIRMED');
      expect(await prisma.sale.count({ where: { tenantId: s.norte } })).toBe(0);
      expect(await qty(s.nMediano.id)).toBe(5);
    };

    it('picking «Mediano» for the M line links the products, pairs C-M ↔ N-Mediano (audited) and deducts Mediano', async () => {
      const s = await seed();
      const res = await move(s, {
        mode: 'LINK_EXISTING',
        targetProductId: s.collarN.id,
        targetVariantId: s.nMediano.id,
      });
      expect([res.status, res.body]).toEqual([201, expect.anything()]);
      const moved = res.body as unknown as MoveResult;

      const items = await prisma.saleItem.findMany({
        where: { tenantId: s.norte, saleId: moved.targetSaleId },
      });
      expect(items.map((i) => [i.productId, i.variantId])).toEqual([
        [s.collarN.id, s.nMediano.id],
      ]);
      expect(await qty(s.nMediano.id)).toBe(4);
      expect([await qty(s.nChico.id), await qty(s.nGrande.id)]).toEqual([5, 5]);
      const rows = await prisma.stockMovement.findMany({
        where: { tenantId: s.norte, type: 'SALE_MOVE_SALE' },
      });
      expect(rows.map((r) => [r.variantId, r.delta])).toEqual([
        [s.nMediano.id, -1],
      ]);

      const pairs = await prisma.productVariantLink.findMany({
        where: { variantId: { in: [s.cM.id, s.nMediano.id] } },
      });
      expect(pairs).toHaveLength(2);
      expect(new Set(pairs.map((p) => p.variantLinkKey)).size).toBe(1);
      expect(
        await prisma.productLinkEvent.count({
          where: {
            sourceTenantId: s.centro,
            targetTenantId: s.norte,
            op: 'PAIR_VARIANTS',
          },
        }),
      ).toBe(1);
    });

    it('omitted → the previous behavior: no automatic pair, 400 VARIANT_NOT_LINKED, nothing written', async () => {
      const s = await seed();
      const res = await move(s, {
        mode: 'LINK_EXISTING',
        targetProductId: s.collarN.id,
      });
      expect([res.status, res.body.code, res.body.reason]).toEqual([
        400,
        'RESOLUTION_INVALID',
        'VARIANT_NOT_LINKED',
      ]);
      await nothingWritten(s);
    });

    it('a variant of another product → 400 RESOLUTION_INVALID (field targetVariantId), the link rolled back', async () => {
      const s = await seed();
      const res = await move(s, {
        mode: 'LINK_EXISTING',
        targetProductId: s.collarN.id,
        targetVariantId: s.otroX.id,
      });
      expect([
        res.status,
        res.body.code,
        res.body.field,
        res.body.reason,
      ]).toEqual([
        400,
        'RESOLUTION_INVALID',
        'targetVariantId',
        'NOT_A_VARIANT_OF_TARGET',
      ]);
      await nothingWritten(s);
      expect(
        await prisma.productLinkMember.count({
          where: { productId: s.collarC.id },
        }),
      ).toBe(0);
    });

    it('a plain line → 400 RESOLUTION_INVALID (field targetVariantId), nothing written', async () => {
      const s = await seed('CORREA');
      const res = await move(s, {
        mode: 'LINK_EXISTING',
        targetProductId: s.correaN.id,
        targetVariantId: s.nMediano.id,
      });
      expect([
        res.status,
        res.body.code,
        res.body.field,
        res.body.reason,
      ]).toEqual([
        400,
        'RESOLUTION_INVALID',
        'targetVariantId',
        'NOT_A_VARIANT_LINE',
      ]);
      await nothingWritten(s);
    });

    it('a target variant already paired to another variant of the group → 400 VARIANT_ALREADY_LINKED_ELSEWHERE, the pairs untouched', async () => {
      const s = await seed();
      // The products are linked and N-Mediano is paired with C-S.
      const group = await prisma.productLinkGroup.create({ data: {} });
      for (const m of [
        { tenantId: s.centro, productId: s.collarC.id },
        { tenantId: s.norte, productId: s.collarN.id },
      ])
        await prisma.productLinkMember.create({
          data: { groupId: group.id, origin: 'COPY', ...m },
        });
      const key = randomUUID();
      for (const v of [
        { tenantId: s.centro, variantId: s.cS.id },
        { tenantId: s.norte, variantId: s.nMediano.id },
      ])
        await prisma.productVariantLink.create({
          data: { groupId: group.id, variantLinkKey: key, ...v },
        });

      const res = await move(s, {
        mode: 'LINK_EXISTING',
        targetProductId: s.collarN.id,
        targetVariantId: s.nMediano.id,
      });
      expect([
        res.status,
        res.body.code,
        res.body.field,
        res.body.reason,
      ]).toEqual([
        400,
        'RESOLUTION_INVALID',
        'targetVariantId',
        'VARIANT_ALREADY_LINKED_ELSEWHERE',
      ]);
      await nothingWritten(s);
      const pairs = await prisma.productVariantLink.findMany({
        where: { groupId: group.id },
      });
      expect(pairs.map((p) => p.variantId).sort()).toEqual(
        [s.cS.id, s.nMediano.id].sort(),
      );
    });

    it("T4b — two lines of the same variant with different targetVariantId → 400 CONFLICTING, nothing written (the first line's link and pair rolled back)", async () => {
      const s = await seed('COLLAR_M', { secondLine: true });
      const token = await previewToken(s);
      const res = await post(s, token, randomUUID(), [
        {
          lineId: s.item.id,
          mode: 'LINK_EXISTING',
          targetProductId: s.collarN.id,
          targetVariantId: s.nMediano.id,
        },
        {
          lineId: s.item2!.id,
          mode: 'LINK_EXISTING',
          targetProductId: s.collarN.id,
          targetVariantId: s.nGrande.id,
        },
      ]);
      expect([
        res.status,
        res.body.code,
        res.body.field,
        res.body.reason,
      ]).toEqual([400, 'RESOLUTION_INVALID', 'targetVariantId', 'CONFLICTING']);
      await nothingWritten(s);
      expect(await qty(s.nGrande.id)).toBe(5);
      await noLinkWritten(s);
      expect(
        await prisma.saleMove.count({ where: { originSaleId: s.sale.id } }),
      ).toBe(0);
    });

    it('T4b — no update:Product in the target → 400 RESOLUTION_INVALID NO_PERMISSION (the link step refuses first), nothing written', async () => {
      const s = await seed('COLLAR_M', {
        norteGrants: GRANTS.filter((g) => g !== 'Product:update'),
      });
      const res = await move(s, {
        mode: 'LINK_EXISTING',
        targetProductId: s.collarN.id,
        targetVariantId: s.nMediano.id,
      });
      // Coded: linking (doc 75 §6.2) and pairing (doc 75 §6.3) need the
      // same update:Product in both branches; the link runs first, so its
      // refusal (field productResolutions) is the one the person sees.
      expect([
        res.status,
        res.body.code,
        res.body.field,
        res.body.reason,
      ]).toEqual([
        400,
        'RESOLUTION_INVALID',
        'productResolutions',
        'NO_PERMISSION',
      ]);
      await nothingWritten(s);
      await noLinkWritten(s);
    });

    it('T4b — the same Idempotency-Key with only targetVariantId changed → 409 IDEMPOTENCY_KEY_REUSED, nothing more written', async () => {
      const s = await seed();
      const token = await previewToken(s);
      const key = randomUUID();
      const pick = (variantId: string) => [
        {
          lineId: s.item.id,
          mode: 'LINK_EXISTING',
          targetProductId: s.collarN.id,
          targetVariantId: variantId,
        },
      ];
      const first = await post(s, token, key, pick(s.nMediano.id));
      expect([first.status, first.body]).toEqual([201, expect.anything()]);
      // The same body again → the same 201 (the replay).
      const again = await post(s, token, key, pick(s.nMediano.id));
      expect([again.status, again.body]).toEqual([201, first.body]);

      const other = await post(s, token, key, pick(s.nGrande.id));
      expect([other.status, other.body.code]).toEqual([
        409,
        'IDEMPOTENCY_KEY_REUSED',
      ]);
      expect(await prisma.sale.count({ where: { tenantId: s.norte } })).toBe(1);
      expect(
        await prisma.saleMove.count({ where: { originSaleId: s.sale.id } }),
      ).toBe(1);
      expect([await qty(s.nMediano.id), await qty(s.nGrande.id)]).toEqual([
        4, 5,
      ]);
      expect(
        await prisma.productVariantLink.count({
          where: { variantId: s.nGrande.id },
        }),
      ).toBe(0);
    });
  },
);
