/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped JSON */
/**
 * customer-credit / T1 (S1-S6, S9) against REAL PostgreSQL through the
 * production routes (JWT → tenant → CASL, production pipe + filters):
 *
 *  - branch credit defaults on GET/PUT /tenants/:id/pos-settings (S1);
 *  - per-customer override on POST/PATCH /customers, gated by
 *    `update:CustomerCredit` (S2, S9);
 *  - `credit` on GET /customers/:id and GET /customers/listing (S3);
 *  - the charge check: default WARN without a limit changes nothing; over the
 *    limit under ALLOW / WARN / ALLOW_WITH_PIN / BLOCK; manager PIN
 *    (`approve:CreditLimitOverride`) with audit row; overdue policy;
 *    `creditEnabled=false`; two parallel charges cannot both pass (S4);
 *  - due date from the customer / branch term; explicit date past the term
 *    warns (S5);
 *  - bot sales count toward debt and are never blocked (S6).
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { ClsService } from 'nestjs-cls';
import request from 'supertest';
import type { App } from 'supertest/types';
import { HashedPin } from '../auth/domain/value-objects/hashed-pin.value-object';
import { BackordersModule } from '../backorders/backorders.module';
import { CustomersModule } from '../customers/customers.module';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
  type SeededMember,
} from '../delivery-zones/test-support/delivery-zone-world';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { SalesService } from './sales.service';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;
const DAY = 86_400_000;
const PIN = '4321';
const BASE_GRANTS = [
  'Sale:create',
  'Sale:read',
  'Sale:update',
  'Product:read',
  'PosSettings:read',
  'PosSettings:update',
  'Customer:read',
  'Customer:create',
  'Customer:update',
];
const CREDIT_GRANTS = [...BASE_GRANTS, 'CustomerCredit:update'];

describeIfDb(
  'customer credit: limit, term and charge check (PostgreSQL)',
  () => {
    const prisma = worldPrisma();
    const world = new ZoneWorld();
    const createdPriceListIds: string[] = [];
    let app: INestApplication;
    let cls: ClsService<TenantClsStore>;
    let publicListId: string;
    const server = () => app.getHttpServer() as App;

    beforeAll(async () => {
      const existingDefault = await prisma.globalPriceList.findFirst({
        where: { isDefault: true },
      });
      if (existingDefault) {
        publicListId = existingDefault.id;
      } else {
        const created = await prisma.globalPriceList.create({
          data: { name: `PUBLICO-credit-${randomUUID()}`, isDefault: true },
        });
        createdPriceListIds.push(created.id);
        publicListId = created.id;
      }
      app = await createZoneTestApp({
        imports: [
          ConfigModule.forRoot({
            isGlobal: true,
            ignoreEnvFile: true,
            load: [
              () => ({
                PROMOTIONS_BUSINESS_TIMEZONE: 'America/Mexico_City',
                JWT_SECRET: TEST_JWT_SECRET,
                JWT_REFRESH_SECRET: 'customer-credit-refresh',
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
          // SalesModule, ProductsModule, InventoryModule, ChatbotApiModule and
          // PosSettingsModule (via the backorder allocator), plus customers.
          BackordersModule,
          CustomersModule,
        ],
      });
      cls = app.get(ClsService, { strict: false });
    });

    afterEach(async () => {
      await world.cleanup();
    });

    afterAll(async () => {
      await app?.close();
      if (createdPriceListIds.length > 0) {
        await prisma.globalPriceList.deleteMany({
          where: { id: { in: createdPriceListIds } },
        });
      }
      await disconnectWorldPrisma();
    });

    // ---------------------------------------------------------------------------
    // Fixtures
    // ---------------------------------------------------------------------------

    interface Branch {
      tenantId: string;
      member: SeededMember;
      customerId: string;
      addressId: string;
      productId: string;
    }

    async function branch(grants: string[] = CREDIT_GRANTS): Promise<Branch> {
      const tenantId = await world.tenant('Credito');
      const member = await world.member(tenantId, 'Cajera Credito', grants);
      const customerId = randomUUID();
      await prisma.customer.create({
        data: { id: customerId, tenantId, firstName: 'Ana' },
      });
      const address = await prisma.customerAddress.create({
        data: {
          tenantId,
          customerId,
          street: 'Calle 1',
          zipCode: '44630',
          state: 'Jalisco',
          municipality: 'Guadalajara',
          neighborhood: 'Providencia 1a Secc',
        },
      });
      const productId = randomUUID();
      await prisma.product.create({
        data: {
          id: productId,
          tenantId,
          name: 'Croquetas',
          useStock: true,
          quantity: 1000,
        },
      });
      await prisma.priceList.create({
        data: {
          tenantId,
          productId,
          globalPriceListId: publicListId,
          priceCents: 1000,
        },
      });
      return { tenantId, member, customerId, addressId: address.id, productId };
    }

    const auth = (b: Pick<Branch, 'member'>) => `Bearer ${b.member.token}`;

    const putSettings = (b: Branch, body: Record<string, unknown>) =>
      request(server())
        .put(`/tenants/${b.tenantId}/pos-settings`)
        .set('Authorization', auth(b))
        .send({ manualPriceManagerApprovalPercent: null, ...body });

    const patchCustomer = (
      b: Branch,
      body: Record<string, unknown>,
      member: SeededMember = b.member,
    ) =>
      request(server())
        .patch(`/customers/${b.customerId}`)
        .set('Authorization', `Bearer ${member.token}`)
        .send(body);

    async function setCustomerCredit(b: Branch, body: Record<string, unknown>) {
      const res = await patchCustomer(b, body);
      expect(res.status).toBe(200);
    }

    /** A DRAFT of the branch customer with `quantity` units ($10.00 each). */
    async function draft(b: Branch, quantity: number): Promise<string> {
      const created = await request(server())
        .post('/sales/drafts')
        .set('Authorization', auth(b));
      expect(created.status).toBe(201);
      const saleId = created.body.id as string;
      const added = await request(server())
        .post(`/sales/drafts/${saleId}/items`)
        .set('Authorization', auth(b))
        .send({ productId: b.productId, quantity });
      expect(added.status).toBe(200);
      await prisma.sale.update({
        where: { id: saleId },
        data: { customerId: b.customerId },
      });
      return saleId;
    }

    /** Charge `saleId` paying `paidCents` in cash (0 = all on credit). */
    const charge = (
      b: Branch,
      saleId: string,
      paidCents: number,
      extra: Record<string, unknown> = {},
    ) =>
      request(server())
        .post(`/sales/drafts/${saleId}/charge`)
        .set('Authorization', auth(b))
        .set('Idempotency-Key', randomUUID())
        .send(
          paidCents === 0
            ? { method: 'credit', amountCents: 0, ...extra }
            : { method: 'cash', amountCents: paidCents, ...extra },
        );

    /** A charged credit sale of `quantity` units; `overdueDays` back-dates it. */
    async function priorDebt(
      b: Branch,
      quantity: number,
      overdueDays?: number,
    ): Promise<string> {
      const saleId = await draft(b, quantity);
      const res = await charge(b, saleId, 0);
      expect(res.status).toBe(201);
      if (overdueDays !== undefined) {
        await prisma.sale.update({
          where: { id: saleId },
          data: { dueDate: new Date(Date.now() - overdueDays * DAY) },
        });
      }
      return saleId;
    }

    async function approver(b: Branch, grant = true): Promise<string> {
      const member = await world.member(
        b.tenantId,
        grant ? 'Gerente Credito' : 'Ayudante',
        grant ? ['CreditLimitOverride:approve'] : ['Sale:read'],
      );
      await prisma.userApprovalPin.create({
        data: {
          userId: member.userId,
          pinHash: (await HashedPin.fromPlain(PIN)).value,
        },
      });
      return member.userId;
    }

    const saleRow = (saleId: string) =>
      prisma.sale.findUniqueOrThrow({ where: { id: saleId } });

    const kardexCount = (saleId: string) =>
      prisma.stockMovement.count({
        where: { groupType: 'SALE', groupId: saleId },
      });

    /** Whole days between confirmation and due date. */
    async function termDays(saleId: string): Promise<number | null> {
      const row = await saleRow(saleId);
      if (!row.dueDate || !row.confirmedAt) return null;
      return Math.round(
        (row.dueDate.getTime() - row.confirmedAt.getTime()) / DAY,
      );
    }

    const run = <T>(b: Branch, work: () => Promise<T>): Promise<T> =>
      cls.runWith(
        { tenantId: b.tenantId, userId: b.member.userId, isSuperAdmin: false },
        work,
      );

    // ---------------------------------------------------------------------------
    // S1 — branch defaults
    // ---------------------------------------------------------------------------

    describe('S1 branch defaults on pos-settings', () => {
      it('defaults 15 days / no limit / WARN / OFF; PUT stores them; omitted keys keep them', async () => {
        const b = await branch();
        const initial = await request(server())
          .get(`/tenants/${b.tenantId}/pos-settings`)
          .set('Authorization', auth(b));
        expect(initial.status).toBe(200);
        expect(initial.body).toMatchObject({
          defaultCreditDays: 15,
          defaultCreditLimitCents: null,
          creditOverLimitPolicy: 'WARN',
          creditOverduePolicy: 'OFF',
        });

        const put = await putSettings(b, {
          defaultCreditDays: 30,
          defaultCreditLimitCents: 500_000,
          creditOverLimitPolicy: 'ALLOW_WITH_PIN',
          creditOverduePolicy: 'BLOCK',
        });
        expect(put.status).toBe(200);
        expect(put.body).toMatchObject({
          defaultCreditDays: 30,
          defaultCreditLimitCents: 500_000,
          creditOverLimitPolicy: 'ALLOW_WITH_PIN',
          creditOverduePolicy: 'BLOCK',
        });

        const keep = await putSettings(b, {});
        expect(keep.body).toMatchObject({
          defaultCreditDays: 30,
          defaultCreditLimitCents: 500_000,
          creditOverLimitPolicy: 'ALLOW_WITH_PIN',
          creditOverduePolicy: 'BLOCK',
        });

        const cleared = await putSettings(b, { defaultCreditLimitCents: null });
        expect(cleared.body.defaultCreditLimitCents).toBeNull();
      });

      it.each([
        { defaultCreditDays: 0 },
        { defaultCreditDays: 366 },
        { defaultCreditDays: null },
        { defaultCreditDays: 1.5 },
        { defaultCreditLimitCents: -1 },
        { creditOverLimitPolicy: 'NEVER' },
        { creditOverduePolicy: 'ALLOW' },
        // T3 verify N2 — null enum policies never reach the database.
        { creditOverLimitPolicy: null },
        { creditOverduePolicy: null },
        { reservedStockPolicy: null },
        { stockDeductionMode: null },
      ])('rejects %j with 400', async (body) => {
        const b = await branch();
        const res = await putSettings(b, body);
        expect(res.status).toBe(400);
      });
    });

    // ---------------------------------------------------------------------------
    // S2 / S9 — customer override, gated by update:CustomerCredit
    // ---------------------------------------------------------------------------

    describe('S2/S9 customer override', () => {
      it('PATCH without update:CustomerCredit is 403 and changes nothing; other fields still save', async () => {
        const b = await branch(BASE_GRANTS);
        const denied = await patchCustomer(b, { creditLimitCents: 1000 });
        expect(denied.status).toBe(403);
        const deniedNull = await patchCustomer(b, { creditEnabled: null });
        expect(deniedNull.status).toBe(403);
        expect(
          await prisma.customer.findUniqueOrThrow({
            where: { id: b.customerId },
          }),
        ).toMatchObject({ creditLimitCents: null, creditEnabled: null });

        const plain = await patchCustomer(b, { comments: 'buen cliente' });
        expect(plain.status).toBe(200);
      });

      it('POST /customers with credit fields needs the grant too', async () => {
        const b = await branch(BASE_GRANTS);
        const denied = await request(server())
          .post('/customers')
          .set('Authorization', auth(b))
          .send({ firstName: 'Beto', creditDays: 30 });
        expect(denied.status).toBe(403);

        const allowed = await world.member(
          b.tenantId,
          'Gerente',
          CREDIT_GRANTS,
        );
        const created = await request(server())
          .post('/customers')
          .set('Authorization', `Bearer ${allowed.token}`)
          .send({
            firstName: 'Beto',
            creditEnabled: true,
            creditLimitCents: 250_000,
            creditDays: 30,
            creditNote: 'Paga los viernes',
          });
        expect(created.status).toBe(201);
        // fix/charge-approval-target — the customer's own values ride along.
        expect(created.body).toMatchObject({
          creditEnabled: true,
          creditLimitCents: 250_000,
          creditDays: 30,
          creditNote: 'Paga los viernes',
        });
        expect(created.body.credit).toMatchObject({
          enabled: true,
          limitCents: 250_000,
          days: 30,
          note: 'Paga los viernes',
          openDebtCents: 0,
          availableCents: 250_000,
          source: 'CUSTOMER',
        });
      });

      it('with the grant PATCH stores, null clears back to the branch; invalid values are 400', async () => {
        const b = await branch();
        await setCustomerCredit(b, {
          creditLimitCents: 5000,
          creditDays: 7,
          creditNote: 'Límite bajo',
        });
        expect(
          await prisma.customer.findUniqueOrThrow({
            where: { id: b.customerId },
          }),
        ).toMatchObject({
          creditLimitCents: 5000,
          creditDays: 7,
          creditNote: 'Límite bajo',
        });
        await setCustomerCredit(b, {
          creditLimitCents: null,
          creditDays: null,
        });
        expect(
          await prisma.customer.findUniqueOrThrow({
            where: { id: b.customerId },
          }),
        ).toMatchObject({ creditLimitCents: null, creditDays: null });

        for (const body of [
          { creditDays: 0 },
          { creditDays: 400 },
          { creditLimitCents: -5 },
          { creditEnabled: 'yes' },
        ]) {
          expect((await patchCustomer(b, body)).status).toBe(400);
        }
      });
    });

    // ---------------------------------------------------------------------------
    // S3 — credit visible on the reads
    // ---------------------------------------------------------------------------

    describe('S3 credit on customer reads', () => {
      it('GET /customers/:id and the listing carry the credit block (branch source, debt, overdue, available)', async () => {
        const b = await branch();
        await putSettings(b, { defaultCreditLimitCents: 10_000 });
        await priorDebt(b, 3, 5); // $30.00 overdue
        await priorDebt(b, 2); // $20.00 open

        const detail = await request(server())
          .get(`/customers/${b.customerId}`)
          .set('Authorization', auth(b));
        expect(detail.status).toBe(200);
        // fix/charge-approval-target — the customer's own (override) values,
        // null = follows the branch.
        expect(detail.body).toMatchObject({
          creditEnabled: null,
          creditLimitCents: null,
          creditDays: null,
          creditNote: null,
        });
        expect(detail.body.credit).toEqual({
          enabled: true,
          limitCents: 10_000,
          days: 15,
          note: null,
          openDebtCents: 5000,
          overdueDebtCents: 3000,
          availableCents: 5000,
          source: 'BRANCH',
        });

        const listing = await request(server())
          .get('/customers/listing')
          .set('Authorization', auth(b));
        expect(listing.status).toBe(200);
        const row = listing.body.data.find(
          (r: { id: string }) => r.id === b.customerId,
        );
        expect(row.credit).toEqual(detail.body.credit);

        const patched = await patchCustomer(b, {
          creditLimitCents: 2000,
          creditDays: 7,
        });
        expect(patched.status).toBe(200);
        expect(patched.body).toMatchObject({
          creditEnabled: null,
          creditLimitCents: 2000,
          creditDays: 7,
          creditNote: null,
        });
        const custom = await request(server())
          .get(`/customers/${b.customerId}`)
          .set('Authorization', auth(b));
        expect(custom.body).toMatchObject({
          creditEnabled: null,
          creditLimitCents: 2000,
          creditDays: 7,
          creditNote: null,
        });
        expect(custom.body.credit).toMatchObject({
          limitCents: 2000,
          days: 7,
          availableCents: 0,
          source: 'CUSTOMER',
        });

        await setCustomerCredit(b, { creditEnabled: false });
        const disabled = await request(server())
          .get(`/customers/${b.customerId}`)
          .set('Authorization', auth(b));
        expect(disabled.body.credit).toMatchObject({
          enabled: false,
          availableCents: 0,
        });
      });

      it('no limit = availableCents null; the block is absent without read:Sale / read:CustomerCredit', async () => {
        const b = await branch();
        const detail = await request(server())
          .get(`/customers/${b.customerId}`)
          .set('Authorization', auth(b));
        expect(detail.body.credit).toMatchObject({
          enabled: true,
          limitCents: null,
          availableCents: null,
          source: 'BRANCH',
        });

        const reader = await world.member(b.tenantId, 'Solo clientes', [
          'Customer:read',
        ]);
        const hidden = await request(server())
          .get(`/customers/${b.customerId}`)
          .set('Authorization', `Bearer ${reader.token}`);
        expect(hidden.status).toBe(200);
        expect(hidden.body).not.toHaveProperty('credit');
        for (const key of [
          'creditEnabled',
          'creditLimitCents',
          'creditDays',
          'creditNote',
        ]) {
          expect(hidden.body).not.toHaveProperty(key);
        }
        const hiddenList = await request(server())
          .get('/customers/listing')
          .set('Authorization', `Bearer ${reader.token}`);
        expect(hiddenList.status).toBe(200);
        expect(hiddenList.body.data[0]).not.toHaveProperty('credit');

        const creditReader = await world.member(b.tenantId, 'Cobranza', [
          'Customer:read',
          'CustomerCredit:read',
        ]);
        const shown = await request(server())
          .get(`/customers/${b.customerId}`)
          .set('Authorization', `Bearer ${creditReader.token}`);
        expect(shown.body.credit).toMatchObject({ enabled: true });
        expect(shown.body).toMatchObject({
          creditEnabled: null,
          creditLimitCents: null,
          creditDays: null,
          creditNote: null,
        });
      });
    });

    // ---------------------------------------------------------------------------
    // S4 — the charge check
    // ---------------------------------------------------------------------------

    describe('S4 charge check', () => {
      it('defaults (WARN, no limit, overdue OFF): unchanged contract, no warning even with overdue debt', async () => {
        const b = await branch();
        await priorDebt(b, 5, 10);
        const saleId = await draft(b, 2);
        const res = await charge(b, saleId, 0);
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({
          debtCents: 2000,
          paymentStatus: 'CREDIT',
        });
        expect(res.body).not.toHaveProperty('creditWarning');
        expect(res.body).not.toHaveProperty('dueDateWarning');
      });

      it('a fully paid sale is never checked (even with credit disabled and BLOCK)', async () => {
        const b = await branch();
        await putSettings(b, {
          defaultCreditLimitCents: 0,
          creditOverLimitPolicy: 'BLOCK',
        });
        await setCustomerCredit(b, { creditEnabled: false });
        const saleId = await draft(b, 2);
        const res = await charge(b, saleId, 2000);
        expect(res.status).toBe(201);
        expect(res.body.paymentStatus).toBe('PAID');
      });

      it('WARN over the limit: the charge goes through with creditWarning', async () => {
        const b = await branch();
        await setCustomerCredit(b, { creditLimitCents: 3000 });
        await priorDebt(b, 2);
        const saleId = await draft(b, 2);
        const res = await charge(b, saleId, 500);
        expect(res.status).toBe(201);
        expect(res.body.creditWarning).toEqual({
          reason: 'OVER_LIMIT',
          reasons: ['OVER_LIMIT'],
          limitCents: 3000,
          openDebtCents: 2000,
          requestedCents: 1500,
          overdueDebtCents: 0,
        });
      });

      it('ALLOW over the limit: no warning', async () => {
        const b = await branch();
        await putSettings(b, {
          defaultCreditLimitCents: 1000,
          creditOverLimitPolicy: 'ALLOW',
        });
        const saleId = await draft(b, 5);
        const res = await charge(b, saleId, 0);
        expect(res.status).toBe(201);
        expect(res.body).not.toHaveProperty('creditWarning');
      });

      it('BLOCK over the limit: 422 without PIN option, even with creditApproval; nothing written', async () => {
        const b = await branch();
        await putSettings(b, {
          defaultCreditLimitCents: 1000,
          creditOverLimitPolicy: 'BLOCK',
        });
        const managerId = await approver(b);
        const saleId = await draft(b, 2);
        const res = await charge(b, saleId, 0, {
          creditApproval: { approverUserId: managerId, pin: PIN },
        });
        expect(res.status).toBe(422);
        expect(res.body).toMatchObject({
          error: 'CREDIT_LIMIT_EXCEEDED',
          reason: 'OVER_LIMIT',
          limitCents: 1000,
          openDebtCents: 0,
          requestedCents: 2000,
          availableCents: 1000,
          overdueDebtCents: 0,
          pinOverrideAllowed: false,
        });
        expect((await saleRow(saleId)).status).toBe('DRAFT');
        expect(await kardexCount(saleId)).toBe(0);
      });

      it('ALLOW_WITH_PIN: 422 with pinOverrideAllowed; bad PIN / no permission write nothing; a valid PIN charges and audits', async () => {
        const b = await branch();
        await putSettings(b, {
          defaultCreditLimitCents: 1000,
          creditOverLimitPolicy: 'ALLOW_WITH_PIN',
        });
        const managerId = await approver(b);
        const helperId = await approver(b, false);
        const saleId = await draft(b, 2);

        const asked = await charge(b, saleId, 0);
        expect(asked.status).toBe(422);
        expect(asked.body).toMatchObject({
          error: 'CREDIT_LIMIT_EXCEEDED',
          pinOverrideAllowed: true,
          limitCents: 1000,
          requestedCents: 2000,
        });

        const wrongPin = await charge(b, saleId, 0, {
          creditApproval: { approverUserId: managerId, pin: '9999' },
        });
        expect(wrongPin.status).toBe(422);
        expect(wrongPin.body.error).toBe('APPROVAL_PIN_INVALID');
        // fix/charge-approval-target — which approval of the charge failed.
        expect(wrongPin.body.approvalTarget).toBe('CREDIT_LIMIT');
        expect(wrongPin.body).not.toHaveProperty('lineId');

        const notAllowed = await charge(b, saleId, 0, {
          creditApproval: { approverUserId: helperId, pin: PIN },
        });
        expect(notAllowed.status).toBe(422);
        expect(notAllowed.body.error).toBe('APPROVAL_NOT_ALLOWED');
        expect(notAllowed.body.approvalTarget).toBe('CREDIT_LIMIT');

        expect((await saleRow(saleId)).status).toBe('DRAFT');
        expect(await kardexCount(saleId)).toBe(0);
        expect(
          await prisma.saleCreditOverride.count({ where: { saleId } }),
        ).toBe(0);

        const ok = await charge(b, saleId, 0, {
          creditApproval: { approverUserId: managerId, pin: PIN },
        });
        expect(ok.status).toBe(201);
        expect(ok.body).not.toHaveProperty('creditWarning');
        const audit = await prisma.saleCreditOverride.findMany({
          where: { saleId },
        });
        expect(audit).toEqual([
          expect.objectContaining({
            tenantId: b.tenantId,
            customerId: b.customerId,
            overLimit: true,
            overdue: false,
            limitCents: 1000,
            openDebtCents: 0,
            requestedCents: 2000,
            overdueDebtCents: 0,
            actorUserId: b.member.userId,
            approverUserId: managerId,
          }),
        ]);
      });

      it('approvers list ?purpose=CREDIT_LIMIT offers only approve:CreditLimitOverride holders', async () => {
        const b = await branch();
        const managerId = await approver(b);
        await approver(b, false);
        const res = await request(server())
          .get('/pos-settings/approvers?purpose=CREDIT_LIMIT')
          .set('Authorization', auth(b));
        expect(res.status).toBe(200);
        expect(res.body.map((a: { id: string }) => a.id)).toEqual([managerId]);
      });

      it('overdue policy: WARN warns, BLOCK refuses, ALLOW_WITH_PIN asks for the PIN', async () => {
        const b = await branch();
        await priorDebt(b, 3, 4);

        await putSettings(b, { creditOverduePolicy: 'WARN' });
        const warned = await charge(b, await draft(b, 1), 0);
        expect(warned.status).toBe(201);
        expect(warned.body.creditWarning).toEqual({
          reason: 'OVERDUE',
          reasons: ['OVERDUE'],
          limitCents: null,
          openDebtCents: 3000,
          requestedCents: 1000,
          overdueDebtCents: 3000,
        });

        await putSettings(b, { creditOverduePolicy: 'BLOCK' });
        const blocked = await charge(b, await draft(b, 1), 0);
        expect(blocked.status).toBe(422);
        expect(blocked.body).toMatchObject({
          error: 'CREDIT_OVERDUE',
          reason: 'OVERDUE',
          overdueDebtCents: 3000,
          pinOverrideAllowed: false,
        });

        await putSettings(b, { creditOverduePolicy: 'ALLOW_WITH_PIN' });
        const managerId = await approver(b);
        const saleId = await draft(b, 1);
        const asked = await charge(b, saleId, 0);
        expect(asked.status).toBe(422);
        expect(asked.body).toMatchObject({
          error: 'CREDIT_OVERDUE',
          pinOverrideAllowed: true,
        });
        const ok = await charge(b, saleId, 0, {
          creditApproval: { approverUserId: managerId, pin: PIN },
        });
        expect(ok.status).toBe(201);
        expect(
          await prisma.saleCreditOverride.findFirstOrThrow({
            where: { saleId },
          }),
        ).toMatchObject({ overLimit: false, overdue: true });
      });

      it('creditEnabled=false: 422 CREDIT_DISABLED for any debt', async () => {
        const b = await branch();
        await setCustomerCredit(b, { creditEnabled: false });
        const saleId = await draft(b, 2);
        const res = await charge(b, saleId, 1000);
        expect(res.status).toBe(422);
        expect(res.body.error).toBe('CREDIT_DISABLED');
        expect((await saleRow(saleId)).status).toBe('DRAFT');
      });

      it('two parallel charges for the same customer cannot both pass the limit', async () => {
        const b = await branch();
        await putSettings(b, {
          defaultCreditLimitCents: 3000,
          creditOverLimitPolicy: 'BLOCK',
        });
        const first = await draft(b, 2);
        const second = await draft(b, 2);
        const results = await Promise.all([
          charge(b, first, 0),
          charge(b, second, 0),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
        const refused = results.find((r) => r.status === 422)!;
        expect(refused.body).toMatchObject({
          error: 'CREDIT_LIMIT_EXCEEDED',
          openDebtCents: 2000,
        });
        const open = await prisma.sale.aggregate({
          where: { customerId: b.customerId, status: 'CONFIRMED' },
          _sum: { debtCents: true },
        });
        expect(open._sum.debtCents).toBe(2000);
      });

      // T3 verify N1 — a customer DELETE locks customer → its sales. A charge
      // that may leave debt takes the same order (customer before the sale
      // row), so a DELETE holding the customer and then asking for the sales
      // never deadlocks with it (it used to: sale row → customer).
      it('a credit charge waits on the customer BEFORE locking the sale (no deadlock with a customer DELETE)', async () => {
        const b = await branch();
        const saleId = await draft(b, 2);

        let releaseHolder!: () => void;
        const holderMayFinish = new Promise<void>((resolve) => {
          releaseHolder = resolve;
        });
        let holderReady!: (pid: number) => void;
        const holderPid = new Promise<number>((resolve) => {
          holderReady = resolve;
        });
        // The DELETE's lock sequence (customer FOR UPDATE, then its sales FOR
        // UPDATE), rolled back at the end so nothing is deleted.
        const holder = prisma
          .$transaction(
            async (tx) => {
              await tx.$executeRaw`SET LOCAL lock_timeout = '8s'`;
              await tx.$queryRaw`SELECT id FROM customers WHERE id = ${b.customerId} FOR UPDATE`;
              const [{ pid }] = await tx.$queryRaw<
                Array<{ pid: number }>
              >`SELECT pg_backend_pid() AS pid`;
              holderReady(pid);
              await holderMayFinish;
              const locked = await tx.$queryRaw<Array<{ id: string }>>`
                SELECT id FROM sales WHERE "customerId" = ${b.customerId} ORDER BY id FOR UPDATE`;
              return locked.map((row) => row.id);
            },
            { timeout: 30_000, maxWait: 10_000 },
          )
          .then(
            (ids) => ({ ok: true as const, ids }),
            (error: unknown) => ({ ok: false as const, error }),
          );

        const pid = await holderPid;
        // `.then` starts the request now (supertest is lazy).
        const response = charge(b, saleId, 0).then((res) => res);

        // Wait until the charge is blocked behind the holder's customer lock.
        const deadline = Date.now() + 10_000;
        for (;;) {
          const [{ waiting }] = await prisma.$queryRaw<
            Array<{ waiting: bigint }>
          >`SELECT count(*)::bigint AS waiting FROM pg_stat_activity
            WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
          if (Number(waiting) > 0) break;
          if (Date.now() > deadline) throw new Error('charge never blocked');
          await new Promise((resolve) => setTimeout(resolve, 50));
        }

        releaseHolder();
        const held = await holder;
        expect(held).toEqual({ ok: true, ids: [saleId] });
        const res = await response;
        expect(res.status).toBe(201);
        expect((await saleRow(saleId)).status).toBe('CONFIRMED');
      });
    });

    // ---------------------------------------------------------------------------
    // S5 — due date
    // ---------------------------------------------------------------------------

    describe('S5 due date', () => {
      it('uses the branch days, then the customer days', async () => {
        const b = await branch();
        const fifteen = await priorDebt(b, 1);
        expect(await termDays(fifteen)).toBe(15);

        await putSettings(b, { defaultCreditDays: 30 });
        const thirty = await priorDebt(b, 1);
        expect(await termDays(thirty)).toBe(30);

        await setCustomerCredit(b, { creditDays: 7 });
        const seven = await priorDebt(b, 1);
        expect(await termDays(seven)).toBe(7);
      });

      it('an explicit due date is kept; past the effective term it warns', async () => {
        const b = await branch();
        await setCustomerCredit(b, { creditDays: 10 });

        const within = await draft(b, 1);
        const okDate = new Date(Date.now() + 5 * DAY).toISOString();
        const ok = await charge(b, within, 0, { dueDate: okDate });
        expect(ok.status).toBe(201);
        expect(ok.body).not.toHaveProperty('dueDateWarning');
        expect((await saleRow(within)).dueDate?.toISOString()).toBe(okDate);

        const beyond = await draft(b, 1);
        const lateDate = new Date(Date.now() + 40 * DAY).toISOString();
        const late = await charge(b, beyond, 0, { dueDate: lateDate });
        expect(late.status).toBe(201);
        expect((await saleRow(beyond)).dueDate?.toISOString()).toBe(lateDate);
        expect(late.body.dueDateWarning).toMatchObject({
          reason: 'BEYOND_CREDIT_TERM',
          creditDays: 10,
          requestedDueDate: lateDate,
        });
        expect(typeof late.body.dueDateWarning.maxDueDate).toBe('string');
      });
    });

    // ---------------------------------------------------------------------------
    // S6 — bot sales
    // ---------------------------------------------------------------------------

    describe('S6 bot sales', () => {
      it('are never blocked (credit disabled + BLOCK), count toward debt and use the effective days', async () => {
        const b = await branch();
        await priorDebt(b, 1, 3); // $10.00 overdue
        await putSettings(b, {
          defaultCreditLimitCents: 0,
          creditOverLimitPolicy: 'BLOCK',
          creditOverduePolicy: 'BLOCK',
        });
        await setCustomerCredit(b, { creditEnabled: false, creditDays: 20 });

        const confirmed = await run(b, () =>
          app.get(SalesService, { strict: false }).confirmBotSale({
            cashierUserId: b.member.userId,
            customerId: b.customerId,
            shippingAddressId: b.addressId,
            items: [
              {
                productId: b.productId,
                productName: 'Croquetas',
                quantity: 2,
                unitPriceCents: 1000,
              },
            ],
          }),
        );
        expect(confirmed.debtCents).toBe(2000);
        expect(await termDays(confirmed.saleId)).toBe(20);

        const detail = await request(server())
          .get(`/customers/${b.customerId}`)
          .set('Authorization', auth(b));
        expect(detail.body.credit.openDebtCents).toBe(3000);
      });
    });
  },
);
