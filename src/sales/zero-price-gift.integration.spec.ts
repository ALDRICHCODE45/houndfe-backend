/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/require-await -- supertest bodies are untyped JSON; test doubles are async-shaped */
/**
 * zero-price-lines / T2 (S3, S4, S5) — PostgreSQL through the HTTP chain
 * (real JWT → tenant → CASL, production pipe + DomainExceptionFilter) with
 * the REAL `ProductsService`, the REAL promotion engine, the REAL
 * `PrismaSaleRepository` and the REAL `ManagerApprovalService`
 * (membership + `validate:PriceOverride` + bcrypt PIN with lockout).
 *
 *   - S3: a line nothing prices is charged at $0.00 with a per-line manager
 *     approval (`unpricedLineApprovals[]` on the charge body). Unapproved
 *     lines still answer LINE_PRICE_MISSING (only them); every approval is
 *     an audit row `UNPRICED_LINE_ZERO` plus a line flag.
 *   - S4: «Regalar» — POST/DELETE /sales/drafts/:id/items/:itemId/gift. A
 *     100% manual line discount plus the GIFT flag; survives repricing and
 *     global discounts; audit row `GIFT`.
 *   - S5: a total of $0.00 (gifts or approved unpriced lines) still needs
 *     the zero-total approval.
 */
import type { INestApplication } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { ClsService } from 'nestjs-cls';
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
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import { HashedPin } from '../auth/domain/value-objects/hashed-pin.value-object';
import { StockJournalWriter } from '../inventory/infrastructure/stock-journal.writer';
import { ApprovalPinService } from '../pos-settings/application/approval-pin.service';
import { ManagerApprovalService } from '../pos-settings/application/manager-approval.service';
import { PosSettingsService } from '../pos-settings/application/pos-settings.service';
import { ProductsService } from '../products/products.service';
import { PosEvaluatePromotionsUseCase } from '../promotions/application/pos-evaluate-promotions.use-case';
import { PrismaPromotionRepository } from '../promotions/infrastructure/prisma-promotion.repository';
import { OutboxWriterService } from '../shared/outbox/outbox-writer.service';
import { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { PrismaStockAlertStateRepository } from '../stock-alerts/infrastructure/prisma-stock-alert-state.repository';
import { PrismaSaleRepository } from './infrastructure/prisma-sale.repository';
import { SaleStockService } from './sale-stock.service';
import { SalesController } from './sales.controller';
import { SalesService } from './sales.service';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

const MANAGER_PIN = '2468';
const WRONG_PIN = '1111';

describeIfDb(
  'zero-price-lines T2 — approved $0 lines and gifts (PostgreSQL)',
  () => {
    const prisma = worldPrisma();
    const world = new ZoneWorld();
    const ownedGlobalLists: string[] = [];
    let app: INestApplication;
    let publicListId: string;
    const server = () => app.getHttpServer() as App;

    beforeAll(async () => {
      app = await createZoneTestApp({
        controllers: [SalesController],
        providers: [
          {
            provide: SalesService,
            inject: [TenantPrismaService, PrismaService],
            useFactory: (
              tenantPrisma: TenantPrismaService,
              rootPrisma: PrismaService,
            ) => {
              const journal = new StockJournalWriter(tenantPrisma, {
                get: (_key: string, fallback: string) => fallback,
              } as unknown as ConfigService);
              // SAFETY: only catalog/stock/price reads through `tenantPrisma`.
              const products = new ProductsService(
                undefined as never,
                rootPrisma,
                undefined as never,
                tenantPrisma,
                undefined as never,
                { expiredLotQuantity: () => Promise.resolve(0) } as never,
              );
              const settings = new PosSettingsService(rootPrisma);
              const approvals = new ManagerApprovalService(
                rootPrisma,
                new CaslAbilityFactory(rootPrisma),
                new ApprovalPinService(rootPrisma),
                settings,
              );
              return new SalesService(
                new PrismaSaleRepository(tenantPrisma),
                products,
                { emit: jest.fn() } as never,
                new OutboxWriterService(),
                tenantPrisma,
                { findActiveBySale: async () => [] },
                new PosEvaluatePromotionsUseCase(
                  new PrismaPromotionRepository(tenantPrisma),
                ),
                // SAFETY: built-in methods only — the resolver is never called.
                {} as never,
                {
                  claimForSale: async () => undefined,
                  restoreForSale: async () => undefined,
                } as never,
                undefined,
                new SaleStockService(
                  journal,
                  tenantPrisma,
                  new OutboxWriterService(),
                  new PrismaStockAlertStateRepository(),
                ),
                undefined,
                undefined,
                undefined,
                undefined,
                approvals,
              );
            },
          },
        ],
      });
      const existingDefault = await prisma.globalPriceList.findFirst({
        where: { isDefault: true },
      });
      if (existingDefault) {
        publicListId = existingDefault.id;
      } else {
        const created = await prisma.globalPriceList.create({
          data: { name: `PUBLICO-zpg-${randomUUID()}`, isDefault: true },
        });
        ownedGlobalLists.push(created.id);
        publicListId = created.id;
      }
    });

    afterEach(async () => {
      await world.cleanup();
    });

    afterAll(async () => {
      if (ownedGlobalLists.length > 0) {
        await prisma.globalPriceList.deleteMany({
          where: { id: { in: ownedGlobalLists } },
        });
      }
      await app?.close();
      await disconnectWorldPrisma();
    });

    interface Shop {
      tenantId: string;
      cashier: SeededMember;
      manager: SeededMember;
    }

    async function setPin(userId: string, pin: string): Promise<void> {
      await prisma.userApprovalPin.create({
        data: { userId, pinHash: (await HashedPin.fromPlain(pin)).value },
      });
    }

    async function shop(): Promise<Shop> {
      const tenantId = await world.tenant('Zero price gift');
      const cashier = await world.member(tenantId, 'Cajera ZPG', [
        'Sale:update',
        'Sale:read',
      ]);
      const manager = await world.member(tenantId, 'Gerente ZPG', [
        'Sale:update',
        'PriceOverride:validate',
      ]);
      await setPin(cashier.userId, '1357');
      await setPin(manager.userId, MANAGER_PIN);
      return { tenantId, cashier, manager };
    }

    async function mayoreoList(): Promise<string> {
      const row = await prisma.globalPriceList.create({
        data: { name: `Mayoreo zpg ${randomUUID()}` },
      });
      ownedGlobalLists.push(row.id);
      return row.id;
    }

    async function plainProduct(
      s: Shop,
      publicCents: number,
      name = 'Croquetas',
      lists: Array<{ globalId: string; cents: number }> = [],
    ): Promise<string> {
      const productId = randomUUID();
      await prisma.product.create({
        data: {
          id: productId,
          tenantId: s.tenantId,
          name,
          sellInPos: true,
          useStock: false,
        },
      });
      for (const row of [
        { globalId: publicListId, cents: publicCents },
        ...lists,
      ]) {
        await prisma.priceList.create({
          data: {
            tenantId: s.tenantId,
            productId,
            globalPriceListId: row.globalId,
            priceCents: row.cents,
          },
        });
      }
      return productId;
    }

    /** A variant product nothing prices (PUBLICO rows at 0). */
    async function unpricedProduct(
      s: Shop,
      name = 'Arnés sin precio',
    ): Promise<{ productId: string; variantId: string }> {
      const productId = randomUUID();
      const variantId = randomUUID();
      await prisma.product.create({
        data: {
          id: productId,
          tenantId: s.tenantId,
          name,
          hasVariants: true,
          sellInPos: true,
          useStock: false,
        },
      });
      await prisma.variant.create({
        data: {
          id: variantId,
          tenantId: s.tenantId,
          productId,
          name: 'Mediano',
          quantity: 10,
        },
      });
      const parentRow = await prisma.priceList.create({
        data: {
          tenantId: s.tenantId,
          productId,
          globalPriceListId: publicListId,
          priceCents: 0,
        },
      });
      await prisma.variantPrice.create({
        data: {
          tenantId: s.tenantId,
          variantId,
          priceListId: parentRow.id,
          priceCents: 0,
        },
      });
      return { productId, variantId };
    }

    async function draft(s: Shop): Promise<string> {
      const saleId = randomUUID();
      await prisma.sale.create({
        data: {
          id: saleId,
          tenantId: s.tenantId,
          userId: s.cashier.userId,
          status: 'DRAFT',
        },
      });
      return saleId;
    }

    async function addItem(
      s: Shop,
      saleId: string,
      body: { productId: string; variantId?: string; quantity?: number },
    ): Promise<string> {
      const res = await request(server())
        .post(`/sales/drafts/${saleId}/items`)
        .set('Authorization', `Bearer ${s.cashier.token}`)
        .send({
          productId: body.productId,
          ...(body.variantId ? { variantId: body.variantId } : {}),
          quantity: body.quantity ?? 1,
        });
      expect(res.status).toBe(200);
      return res.body.items.find(
        (i: { productId: string }) => i.productId === body.productId,
      ).id as string;
    }

    const getDraft = (s: Shop, saleId: string) =>
      request(server())
        .get(`/sales/drafts/${saleId}`)
        .set('Authorization', `Bearer ${s.cashier.token}`);

    const charge = (
      s: Shop,
      saleId: string,
      body: object,
      key = randomUUID(),
    ) =>
      request(server())
        .post(`/sales/drafts/${saleId}/charge`)
        .set('Authorization', `Bearer ${s.cashier.token}`)
        .set('idempotency-key', key)
        .send(body);

    const gift = (s: Shop, saleId: string, itemId: string, body: object) =>
      request(server())
        .post(`/sales/drafts/${saleId}/items/${itemId}/gift`)
        .set('Authorization', `Bearer ${s.cashier.token}`)
        .send(body);

    const ungift = (s: Shop, saleId: string, itemId: string) =>
      request(server())
        .delete(`/sales/drafts/${saleId}/items/${itemId}/gift`)
        .set('Authorization', `Bearer ${s.cashier.token}`);

    const cash = (amountCents: number) => ({
      payments: [{ method: 'cash', amountCents }],
    });

    const managerApproval = (s: Shop, pin = MANAGER_PIN) => ({
      approverUserId: s.manager.userId,
      pin,
    });

    const audits = (s: Shop, saleId: string) =>
      prisma.saleManualPriceAudit.findMany({
        where: { tenantId: s.tenantId, saleId },
        orderBy: [{ createdAt: 'asc' }, { kind: 'asc' }],
      });

    const pinRow = (userId: string) =>
      prisma.userApprovalPin.findUniqueOrThrow({ where: { userId } });

    async function saleDetail(s: Shop, saleId: string) {
      const cls = app.get(ClsService) as ClsService<TenantClsStore>;
      const sales = app.get(SalesService);
      return cls.run(async () => {
        cls.set('tenantId', s.tenantId);
        cls.set('userId', s.cashier.userId);
        cls.set('isSuperAdmin', false);
        return sales.getSaleDetail(saleId);
      });
    }

    async function expectUntouchedDraft(saleId: string) {
      const sale = await prisma.sale.findUniqueOrThrow({
        where: { id: saleId },
      });
      expect(sale.status).toBe('DRAFT');
      expect(sale.folio).toBeNull();
    }

    // ─────────────────────────── S3 — approved $0.00 line ───────────────────────────

    describe('S3 — per-line approval of an unpriced line', () => {
      it('charges the line at $0.00, writes the UNPRICED_LINE_ZERO audit row and flags the line on every read', async () => {
        const s = await shop();
        const priced = await plainProduct(s, 1_000);
        const unpriced = await unpricedProduct(s);
        const saleId = await draft(s);
        await addItem(s, saleId, { productId: priced });
        const unpricedId = await addItem(s, saleId, unpriced);

        const res = await charge(s, saleId, {
          ...cash(1_000),
          unpricedLineApprovals: [
            {
              itemId: unpricedId,
              approval: managerApproval(s),
              reason: 'Muestra sin precio',
            },
          ],
        });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({
          totalCents: 1_000,
          paymentStatus: 'PAID',
        });

        const rows = await audits(s, saleId);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          kind: 'UNPRICED_LINE_ZERO',
          saleItemId: unpricedId,
          actorUserId: s.cashier.userId,
          approverUserId: s.manager.userId,
          reason: 'Muestra sin precio',
          beforeUnitPriceCents: 0,
          afterUnitPriceCents: 0,
          approvalRequired: true,
        });

        const line = await prisma.saleItem.findUniqueOrThrow({
          where: { id: unpricedId },
        });
        expect(line).toMatchObject({
          unitPriceCents: 0,
          zeroPriceKind: 'UNPRICED_APPROVED',
          zeroPriceApproverUserId: s.manager.userId,
          zeroPriceApproverName: 'Gerente ZPG',
          zeroPriceReason: 'Muestra sin precio',
        });

        const detail = await saleDetail(s, saleId);
        const flagged = detail.items.find(
          (i) => i.productName === 'Arnés sin precio',
        )!;
        expect(flagged.zeroPriceApproval).toEqual({
          kind: 'unpriced_approved',
          approverUserId: s.manager.userId,
          approverName: 'Gerente ZPG',
          reason: 'Muestra sin precio',
        });
        const plain = detail.items.find((i) => i.productName === 'Croquetas')!;
        expect(plain.zeroPriceApproval).toBeNull();
      });

      it('a partial approval still answers LINE_PRICE_MISSING with ONLY the unapproved lines, before any PIN', async () => {
        const s = await shop();
        const a = await unpricedProduct(s, 'Arnés A');
        const b = await unpricedProduct(s, 'Arnés B');
        const saleId = await draft(s);
        const aId = await addItem(s, saleId, a);
        const bId = await addItem(s, saleId, b);

        const res = await charge(s, saleId, {
          ...cash(0),
          // A wrong PIN on purpose: it must not be checked (no attempt burnt).
          unpricedLineApprovals: [
            { itemId: aId, approval: managerApproval(s, WRONG_PIN) },
          ],
        });
        expect(res.status).toBe(422);
        expect(res.body.error).toBe('LINE_PRICE_MISSING');
        expect(res.body.items).toEqual([
          { itemId: bId, productName: 'Arnés B', variantName: 'Mediano' },
        ]);
        expect((await pinRow(s.manager.userId)).failedAttempts).toBe(0);
        expect(await audits(s, saleId)).toEqual([]);
        await expectUntouchedDraft(saleId);
      });

      it('a wrong PIN answers APPROVAL_PIN_INVALID (attempt persisted, nothing charged); the fifth locks the PIN', async () => {
        const s = await shop();
        const unpriced = await unpricedProduct(s);
        const priced = await plainProduct(s, 1_000);
        const saleId = await draft(s);
        await addItem(s, saleId, { productId: priced });
        const itemId = await addItem(s, saleId, unpriced);
        const body = (pin: string) => ({
          ...cash(1_000),
          unpricedLineApprovals: [
            { itemId, approval: managerApproval(s, pin) },
          ],
        });

        const wrong = await charge(s, saleId, body(WRONG_PIN));
        expect(wrong.status).toBe(422);
        expect(wrong.body).toMatchObject({
          error: 'APPROVAL_PIN_INVALID',
          remainingAttempts: 4,
        });
        expect((await pinRow(s.manager.userId)).failedAttempts).toBe(1);
        expect(await audits(s, saleId)).toEqual([]);
        await expectUntouchedDraft(saleId);

        for (let i = 0; i < 3; i += 1) await charge(s, saleId, body(WRONG_PIN));
        const locking = await charge(s, saleId, body(WRONG_PIN));
        expect(locking.body.error).toBe('APPROVAL_PIN_LOCKED');
        // Locked: even the right PIN is refused.
        const locked = await charge(s, saleId, body(MANAGER_PIN));
        expect(locked.status).toBe(422);
        expect(locked.body.error).toBe('APPROVAL_PIN_LOCKED');
        await expectUntouchedDraft(saleId);
      });

      it('an approver without validate:PriceOverride answers APPROVAL_NOT_ALLOWED (PIN never checked)', async () => {
        const s = await shop();
        const unpriced = await unpricedProduct(s);
        const priced = await plainProduct(s, 1_000);
        const saleId = await draft(s);
        await addItem(s, saleId, { productId: priced });
        const itemId = await addItem(s, saleId, unpriced);

        const res = await charge(s, saleId, {
          ...cash(1_000),
          unpricedLineApprovals: [
            {
              itemId,
              approval: { approverUserId: s.cashier.userId, pin: '1357' },
            },
          ],
        });
        expect(res.status).toBe(422);
        expect(res.body.error).toBe('APPROVAL_NOT_ALLOWED');
        expect((await pinRow(s.cashier.userId)).failedAttempts).toBe(0);
        await expectUntouchedDraft(saleId);
      });

      it('an approval for a priced line or an unknown line answers 422 UNPRICED_LINE_APPROVAL_NOT_APPLICABLE (no PIN)', async () => {
        const s = await shop();
        const priced = await plainProduct(s, 1_000);
        const saleId = await draft(s);
        const pricedId = await addItem(s, saleId, { productId: priced });
        const unknownId = randomUUID();

        const res = await charge(s, saleId, {
          ...cash(1_000),
          unpricedLineApprovals: [
            { itemId: pricedId, approval: managerApproval(s, WRONG_PIN) },
            { itemId: unknownId, approval: managerApproval(s, WRONG_PIN) },
          ],
        });
        expect(res.status).toBe(422);
        expect(res.body).toMatchObject({
          error: 'UNPRICED_LINE_APPROVAL_NOT_APPLICABLE',
          items: [
            { itemId: pricedId, cause: 'LINE_HAS_PRICE' },
            { itemId: unknownId, cause: 'ITEM_NOT_FOUND' },
          ],
        });
        expect((await pinRow(s.manager.userId)).failedAttempts).toBe(0);
        await expectUntouchedDraft(saleId);
      });

      it('rejects a reason over 200 characters and a duplicated itemId at the DTO (400)', async () => {
        const s = await shop();
        const unpriced = await unpricedProduct(s);
        const saleId = await draft(s);
        const itemId = await addItem(s, saleId, unpriced);

        const long = await charge(s, saleId, {
          ...cash(0),
          unpricedLineApprovals: [
            { itemId, approval: managerApproval(s), reason: 'x'.repeat(201) },
          ],
        });
        expect(long.status).toBe(400);

        const dup = await charge(s, saleId, {
          ...cash(0),
          unpricedLineApprovals: [
            { itemId, approval: managerApproval(s) },
            { itemId, approval: managerApproval(s) },
          ],
        });
        expect(dup.status).toBe(400);
        await expectUntouchedDraft(saleId);
      });

      it('S5 — a sale made only of approved unpriced lines still needs the zero-total approval', async () => {
        const s = await shop();
        const unpriced = await unpricedProduct(s);
        const saleId = await draft(s);
        const itemId = await addItem(s, saleId, unpriced);
        const lineApprovals = [{ itemId, approval: managerApproval(s) }];

        const refused = await charge(s, saleId, {
          ...cash(0),
          unpricedLineApprovals: lineApprovals,
        });
        expect(refused.status).toBe(422);
        expect(refused.body.error).toBe('ZERO_TOTAL_APPROVAL_REQUIRED');
        expect(await audits(s, saleId)).toEqual([]);
        await expectUntouchedDraft(saleId);

        const approved = await charge(s, saleId, {
          ...cash(0),
          unpricedLineApprovals: lineApprovals,
          approval: managerApproval(s),
          reason: 'Cortesía',
        });
        expect(approved.status).toBe(201);
        expect(approved.body.totalCents).toBe(0);
        expect((await audits(s, saleId)).map((r) => r.kind).sort()).toEqual([
          'UNPRICED_LINE_ZERO',
          'ZERO_TOTAL',
        ]);
      });

      it('idempotency: a same-key retry replays the payload without a second audit row', async () => {
        const s = await shop();
        const priced = await plainProduct(s, 1_000);
        const unpriced = await unpricedProduct(s);
        const saleId = await draft(s);
        await addItem(s, saleId, { productId: priced });
        const itemId = await addItem(s, saleId, unpriced);
        const key = randomUUID();
        const body = {
          ...cash(1_000),
          unpricedLineApprovals: [{ itemId, approval: managerApproval(s) }],
        };

        const first = await charge(s, saleId, body, key);
        expect(first.status).toBe(201);
        const replay = await charge(s, saleId, body, key);
        expect(replay.status).toBe(201);
        expect(replay.body.folio).toBe(first.body.folio);
        expect(await audits(s, saleId)).toHaveLength(1);
      });
    });

    // ─────────────────────────── S4 — «Regalar» ───────────────────────────

    describe('S4 — gift a line', () => {
      it('gift sets the line to $0.00 with the GIFT flag and audit row; undo restores the catalog price without a PIN', async () => {
        const s = await shop();
        const harness = await plainProduct(s, 38_900, 'Arnés');
        const food = await plainProduct(s, 1_000);
        const saleId = await draft(s);
        const giftId = await addItem(s, saleId, { productId: harness });
        await addItem(s, saleId, { productId: food });

        const res = await gift(s, saleId, giftId, {
          approval: managerApproval(s),
          reason: 'Cliente frecuente',
        });
        expect(res.status).toBe(200);
        const line = res.body.items.find(
          (i: { id: string }) => i.id === giftId,
        );
        expect(line).toMatchObject({
          unitPriceCents: 0,
          prePriceCentsBeforeDiscount: 38_900,
          discountTitle: 'Regalo',
          zeroPriceApproval: {
            kind: 'gift',
            approverUserId: s.manager.userId,
            approverName: 'Gerente ZPG',
            reason: 'Cliente frecuente',
          },
        });
        expect(res.body.totalCents).toBe(1_000);

        const rows = await audits(s, saleId);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          kind: 'GIFT',
          saleItemId: giftId,
          actorUserId: s.cashier.userId,
          approverUserId: s.manager.userId,
          reason: 'Cliente frecuente',
          beforeUnitPriceCents: 38_900,
          afterUnitPriceCents: 0,
          approvalRequired: true,
        });

        // Re-read: persisted.
        const read = await getDraft(s, saleId);
        expect(
          read.body.items.find((i: { id: string }) => i.id === giftId)
            .zeroPriceApproval.kind,
        ).toBe('gift');

        const undo = await ungift(s, saleId, giftId);
        expect(undo.status).toBe(200);
        const back = undo.body.items.find(
          (i: { id: string }) => i.id === giftId,
        );
        expect(back).toMatchObject({
          unitPriceCents: 38_900,
          discountType: null,
          zeroPriceApproval: null,
        });
        expect(undo.body.totalCents).toBe(39_900);

        // Undo is idempotent.
        const again = await ungift(s, saleId, giftId);
        expect(again.status).toBe(200);
        expect(again.body.totalCents).toBe(39_900);
      });

      it('undo returns the line to normal repricing (the current catalog price)', async () => {
        const s = await shop();
        const harness = await plainProduct(s, 38_900, 'Arnés');
        const saleId = await draft(s);
        const giftId = await addItem(s, saleId, { productId: harness });
        expect(
          (await gift(s, saleId, giftId, { approval: managerApproval(s) }))
            .status,
        ).toBe(200);
        await prisma.priceList.updateMany({
          where: { productId: harness, globalPriceListId: publicListId },
          data: { priceCents: 40_000 },
        });

        const undo = await ungift(s, saleId, giftId);
        expect(undo.body.items[0].unitPriceCents).toBe(40_000);
      });

      it('refuses a wrong PIN, a non-approver, a missing approval and an unpriced line; nothing changes', async () => {
        const s = await shop();
        const harness = await plainProduct(s, 38_900, 'Arnés');
        const unpriced = await unpricedProduct(s);
        const saleId = await draft(s);
        const giftId = await addItem(s, saleId, { productId: harness });
        const unpricedId = await addItem(s, saleId, unpriced);

        const wrong = await gift(s, saleId, giftId, {
          approval: managerApproval(s, WRONG_PIN),
        });
        expect(wrong.status).toBe(422);
        expect(wrong.body).toMatchObject({
          error: 'APPROVAL_PIN_INVALID',
          remainingAttempts: 4,
        });
        expect((await pinRow(s.manager.userId)).failedAttempts).toBe(1);

        const notAllowed = await gift(s, saleId, giftId, {
          approval: { approverUserId: s.cashier.userId, pin: '1357' },
        });
        expect(notAllowed.status).toBe(422);
        expect(notAllowed.body.error).toBe('APPROVAL_NOT_ALLOWED');

        const missing = await gift(s, saleId, giftId, { reason: 'Sin PIN' });
        expect(missing.status).toBe(400);

        const zero = await gift(s, saleId, unpricedId, {
          approval: managerApproval(s),
        });
        expect(zero.status).toBe(422);
        expect(zero.body).toMatchObject({
          error: 'GIFT_NOT_APPLICABLE',
          itemId: unpricedId,
          cause: 'LINE_HAS_NO_PRICE',
        });

        const line = await prisma.saleItem.findUniqueOrThrow({
          where: { id: giftId },
        });
        expect(line).toMatchObject({
          unitPriceCents: 38_900,
          zeroPriceKind: null,
        });
        expect(await audits(s, saleId)).toEqual([]);
      });

      it('a gift survives repricing: sale price list change, catalog change on read and a global discount', async () => {
        const s = await shop();
        const mayoreo = await mayoreoList();
        const harness = await plainProduct(s, 38_900, 'Arnés', [
          { globalId: mayoreo, cents: 30_000 },
        ]);
        const food = await plainProduct(s, 1_000, 'Croquetas', [
          { globalId: mayoreo, cents: 800 },
        ]);
        const saleId = await draft(s);
        const giftId = await addItem(s, saleId, { productId: harness });
        const foodId = await addItem(s, saleId, { productId: food });
        expect(
          (await gift(s, saleId, giftId, { approval: managerApproval(s) }))
            .status,
        ).toBe(200);

        const listed = await request(server())
          .put(`/sales/drafts/${saleId}/price-list`)
          .set('Authorization', `Bearer ${s.cashier.token}`)
          .send({ globalPriceListId: mayoreo });
        expect(listed.status).toBe(200);
        const giftLine = (body: { items: Array<{ id: string }> }) =>
          body.items.find((i) => i.id === giftId) as unknown as {
            unitPriceCents: number;
            zeroPriceApproval: { kind: string } | null;
          };
        expect(giftLine(listed.body)).toMatchObject({
          unitPriceCents: 0,
          zeroPriceApproval: { kind: 'gift' },
        });
        expect(
          listed.body.items.find((i: { id: string }) => i.id === foodId)
            .unitPriceCents,
        ).toBe(800);

        // A global discount skips the gifted line (reason GIFT) …
        const discounted = await request(server())
          .patch(`/sales/drafts/${saleId}/discount`)
          .set('Authorization', `Bearer ${s.cashier.token}`)
          .send({ type: 'percentage', percent: 10 });
        expect(discounted.status).toBe(200);
        expect(discounted.body.skippedItems).toEqual([
          { itemId: giftId, reason: 'GIFT' },
        ]);
        expect(giftLine(discounted.body.sale)).toMatchObject({
          unitPriceCents: 0,
          zeroPriceApproval: { kind: 'gift' },
        });

        // … and removing it keeps the gift.
        const undiscounted = await request(server())
          .delete(`/sales/drafts/${saleId}/discount`)
          .set('Authorization', `Bearer ${s.cashier.token}`);
        expect(undiscounted.status).toBe(200);
        expect(giftLine(undiscounted.body)).toMatchObject({
          unitPriceCents: 0,
          zeroPriceApproval: { kind: 'gift' },
        });

        const read = await getDraft(s, saleId);
        expect(giftLine(read.body)).toMatchObject({
          unitPriceCents: 0,
          zeroPriceApproval: { kind: 'gift' },
        });
      });

      it('a gift covers only its units: re-adding the product opens a new priced line and raising the quantity is refused', async () => {
        const s = await shop();
        const harness = await plainProduct(s, 38_900, 'Arnés');
        const saleId = await draft(s);
        const giftId = await addItem(s, saleId, {
          productId: harness,
          quantity: 2,
        });
        await gift(s, saleId, giftId, { approval: managerApproval(s) });

        const added = await request(server())
          .post(`/sales/drafts/${saleId}/items`)
          .set('Authorization', `Bearer ${s.cashier.token}`)
          .send({ productId: harness, quantity: 1 });
        expect(added.status).toBe(200);
        expect(added.body.items).toHaveLength(2);
        const giftLine = added.body.items.find(
          (i: { id: string }) => i.id === giftId,
        );
        const paidLine = added.body.items.find(
          (i: { id: string }) => i.id !== giftId,
        );
        expect(giftLine).toMatchObject({ quantity: 2, unitPriceCents: 0 });
        expect(paidLine).toMatchObject({
          quantity: 1,
          unitPriceCents: 38_900,
          zeroPriceApproval: null,
        });

        const raised = await request(server())
          .patch(`/sales/drafts/${saleId}/items/${giftId}`)
          .set('Authorization', `Bearer ${s.cashier.token}`)
          .send({ quantity: 3 });
        expect(raised.status).toBe(422);
        expect(raised.body).toMatchObject({
          error: 'GIFT_QUANTITY_LOCKED',
          itemId: giftId,
        });
        expect(
          (await prisma.saleItem.findUniqueOrThrow({ where: { id: giftId } }))
            .quantity,
        ).toBe(2);

        // Fewer units are fine: still a gift, still $0.00.
        const lowered = await request(server())
          .patch(`/sales/drafts/${saleId}/items/${giftId}`)
          .set('Authorization', `Bearer ${s.cashier.token}`)
          .send({ quantity: 1 });
        expect(lowered.status).toBe(200);
        expect(
          lowered.body.items.find((i: { id: string }) => i.id === giftId),
        ).toMatchObject({
          quantity: 1,
          unitPriceCents: 0,
          zeroPriceApproval: { kind: 'gift' },
        });
      });

      it('charging a gift with a paid line: 201, the detail shows «Regalo» with the approver', async () => {
        const s = await shop();
        const harness = await plainProduct(s, 38_900, 'Arnés');
        const food = await plainProduct(s, 1_000);
        const saleId = await draft(s);
        const giftId = await addItem(s, saleId, { productId: harness });
        await addItem(s, saleId, { productId: food });
        await gift(s, saleId, giftId, {
          approval: managerApproval(s),
          reason: 'Aniversario',
        });

        const res = await charge(s, saleId, cash(1_000));
        expect(res.status).toBe(201);
        expect(res.body.totalCents).toBe(1_000);

        const detail = await saleDetail(s, saleId);
        const line = detail.items.find((i) => i.productName === 'Arnés')!;
        expect(line).toMatchObject({
          unitPriceCents: 0,
          discountTitle: 'Regalo',
          zeroPriceApproval: {
            kind: 'gift',
            approverUserId: s.manager.userId,
            approverName: 'Gerente ZPG',
            reason: 'Aniversario',
          },
        });
      });

      it('S5 — a total of $0.00 only because of gifts still needs the zero-total approval', async () => {
        const s = await shop();
        const harness = await plainProduct(s, 38_900, 'Arnés');
        const saleId = await draft(s);
        const giftId = await addItem(s, saleId, { productId: harness });
        await gift(s, saleId, giftId, { approval: managerApproval(s) });

        const refused = await charge(s, saleId, cash(0));
        expect(refused.status).toBe(422);
        expect(refused.body.error).toBe('ZERO_TOTAL_APPROVAL_REQUIRED');
        await expectUntouchedDraft(saleId);

        const approved = await charge(s, saleId, {
          ...cash(0),
          approval: managerApproval(s),
          reason: 'Regalo total',
        });
        expect(approved.status).toBe(201);
        expect(approved.body.totalCents).toBe(0);
        expect((await audits(s, saleId)).map((r) => r.kind).sort()).toEqual([
          'GIFT',
          'ZERO_TOTAL',
        ]);
      });

      it('pin — cancelling a sale with a gifted line refunds only what was paid', async () => {
        const s = await shop();
        const harness = await plainProduct(s, 38_900, 'Arnés');
        const food = await plainProduct(s, 1_000);
        const saleId = await draft(s);
        const giftId = await addItem(s, saleId, { productId: harness });
        await addItem(s, saleId, { productId: food });
        await gift(s, saleId, giftId, { approval: managerApproval(s) });
        expect((await charge(s, saleId, cash(1_000))).status).toBe(201);

        const cls = app.get(ClsService) as ClsService<TenantClsStore>;
        const sales = app.get(SalesService);
        await cls.run(async () => {
          cls.set('tenantId', s.tenantId);
          cls.set('userId', s.cashier.userId);
          cls.set('isSuperAdmin', false);
          return sales.cancelSale(saleId, s.cashier.userId, {
            reason: 'CUSTOMER_REQUEST',
          });
        });
        const refunds = await prisma.saleRefund.findMany({ where: { saleId } });
        expect(refunds.reduce((sum, r) => sum + r.amountCents, 0)).toBe(1_000);
      });
    });
  },
);
