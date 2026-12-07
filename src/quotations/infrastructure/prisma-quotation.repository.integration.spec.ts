/**
 * PrismaQuotationRepository — Integration Tests (RED phase → GREEN with real DB)
 *
 * Covers T005: PrismaQuotationRepository round-trip + isolation.
 *
 * Skips gracefully when the test DB is unreachable (`SKIP_DB_INTEGRATION=1`
 * or no `DATABASE_URL`). Runs against the dedicated `nest-practice-test`
 * database — never the dev DB.
 *
 * Uses the `resetAndSeedBaseline` helper to wipe state between tests so a
 * mid-test failure cannot leak rows into the next spec.
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import {
  resetAndSeedBaseline,
  disconnectIntegrationPrisma,
} from '../../../test/integration/reset-db';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { ClsService } from 'nestjs-cls';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { PrismaQuotationRepository } from './prisma-quotation.repository';
import { Quotation } from '../domain/quotation.entity';
import { QuotationItem } from '../domain/quotation-item.entity';

const SKIP_INTEGRATION =
  process.env.SKIP_DB_INTEGRATION === '1' || !process.env.DATABASE_URL;
const describeIfDb = SKIP_INTEGRATION ? describe.skip : describe;

describeIfDb('PrismaQuotationRepository (Integration - Real DB)', () => {
  let prisma: PrismaClient;
  let repo: PrismaQuotationRepository;
  let tenantId: string;
  let userId: string;

  const newQuotationId = () => randomUUID();
  const newItemId = () => randomUUID();

  beforeAll(async () => {
    prisma = new PrismaClient();
    await prisma.$connect();

    // One-time reset + tenant seed so the CLS shim has a tenant to bind to.
    await resetAndSeedBaseline();

    const tenant = await prisma.tenant.findFirst({ select: { id: true } });
    if (!tenant) {
      throw new Error(
        'No tenant found for integration test. globalSetup must have seeded one.',
      );
    }
    tenantId = tenant.id;

    // The repository's `findById` requires a tenantId in CLS — wire up a
    // minimal CLS shim that returns the baseline tenant for every request.
    // `set` stores the ambient transaction client: `save` / `delete` run
    // inside `TenantPrismaService.runInTransaction` (sequential spec, so one
    // shared slot is enough).
    const slots = new Map<string, unknown>();
    const cls = {
      get: (key?: string) => {
        if (key === 'tenantId') return tenantId;
        if (key === 'isSuperAdmin') return false;
        return key ? slots.get(key) : undefined;
      },
      set: (key: string, value: unknown) => {
        slots.set(key, value);
      },
    };

    // SAFETY: the integration `PrismaClient` here is created and connected by
    // this spec, so it owns the root client lifecycle (`$connect`/`$disconnect`)
    // and exposes the same model delegates that `TenantPrismaService` forwards
    // through `createTenantScopedPrisma`. `TenantPrismaService` only needs that
    // root client to derive tenant-scoped and transactional clients, so the
    // structural cast holds for this integration-only wiring.
    const tenantPrisma = new TenantPrismaService(
      prisma as unknown as ConstructorParameters<typeof TenantPrismaService>[0],
      // SAFETY: this integration shim implements the only CLS operations used
      // by TenantPrismaService (`get` / `set`) with the seeded tenant context.
      cls as unknown as ClsService<TenantClsStore>,
    );
    repo = new PrismaQuotationRepository(tenantPrisma);
  });

  // `afterEach` resets the DB — including the user and any products — so
  // the per-test setup re-creates fresh dependencies on every test. The
  // `quotations_sellerUserId_fkey` and `quotation_items_productId_fkey`
  // FKs are Restrict, so a stale id would 500.
  beforeEach(async () => {
    const user = await prisma.user.create({
      data: {
        id: randomUUID(),
        email: `quotation-seller-${randomUUID()}@test.local`,
        hashedPassword: 'test',
        name: 'Quotation Seller',
        isActive: true,
      },
      select: { id: true },
    });
    userId = user.id;

    // Create a product so quotation_items_productId_fkey can resolve.
    // `tenantId` rides along via the TENANT_SCOPED_MODELS auto-injection
    // (the CLS shim above returns the baseline tenant for every request).
    await prisma.product.create({
      data: {
        id: 'prod-test-001',
        name: 'Test Product',
        tenantId: tenantId,
        chargeProductTaxes: true,
        ivaRate: 'IVA_16',
        iepsRate: 'NO_APLICA',
        purchaseCostMode: 'NET',
        purchaseNetCostCents: 0,
        purchaseGrossCostCents: 0,
        useStock: false,
        sellInPos: true,
        includeInOnlineCatalog: true,
        hasVariants: false,
        hidePriceInOnlineCatalog: false,
      },
    });
  });

  afterEach(async () => {
    await resetAndSeedBaseline();
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await disconnectIntegrationPrisma();
  });

  describe('save + findById round-trip', () => {
    it('persists an empty DRAFT quotation and reads it back', async () => {
      const id = newQuotationId();
      const draft = Quotation.create({
        id,
        sellerUserId: userId,
      });

      const saved = await repo.save(draft);

      expect(saved.id).toBe(id);
      expect(saved.status).toBe('DRAFT');
      expect(saved.customerId).toBeNull();
      expect(saved.globalPriceListId).toBeNull();
      expect(saved.items).toEqual([]);
      expect(saved.subtotalCents).toBe(0);
      expect(saved.totalCents).toBe(0);

      const fetched = await repo.findById(id);
      expect(fetched).not.toBeNull();
      expect(fetched?.id).toBe(id);
      expect(fetched?.sellerUserId).toBe(userId);
      expect(fetched?.status).toBe('DRAFT');
    });

    it('persists a quotation with items and round-trips them', async () => {
      const id = newQuotationId();
      const q = Quotation.create({ id, sellerUserId: userId });
      q.addItem({
        id: newItemId(),
        quotationId: id,
        productId: 'prod-test-001',
        variantId: null,
        productName: 'Persisted Product',
        variantName: null,
        quantity: 3,
        unitPriceCents: 2000,
        unitPriceCurrency: 'MXN',
        priceSource: 'PRICE_LIST',
      });

      await repo.save(q);

      const fetched = await repo.findById(id);
      expect(fetched).not.toBeNull();
      expect(fetched?.items).toHaveLength(1);
      expect(fetched?.items[0]?.productId).toBe('prod-test-001');
      expect(fetched?.items[0]?.quantity).toBe(3);
      expect(fetched?.items[0]?.unitPriceCents).toBe(2000);
      expect(fetched?.items[0]?.priceSource).toBe('PRICE_LIST');
    });

    it('updates an existing quotation on a second save (upsert behaviour)', async () => {
      const id = newQuotationId();
      const draft = Quotation.create({ id, sellerUserId: userId });
      await repo.save(draft);

      const cancelled = draft.cancel(
        'CUSTOMER_REQUEST',
        new Date('2026-07-15T10:00:00Z'),
      );
      await repo.save(cancelled);

      const fetched = await repo.findById(id);
      expect(fetched?.status).toBe('CANCELLED');
      expect(fetched?.cancelReason).toBe('CUSTOMER_REQUEST');
    });

    it('returns null for a non-existent quotation id', async () => {
      const fetched = await repo.findById(
        '00000000-0000-0000-0000-000000000099',
      );
      expect(fetched).toBeNull();
    });
  });

  // Listed rows carry a folio like every real quotation (unique per tenant).
  let folioSeq = 0;
  const nextFolio = () =>
    `C-209901-${String((folioSeq += 1)).padStart(6, '0')}`;
  const savedDraft = (id: string) => {
    const q = Quotation.create({ id, sellerUserId: userId });
    q.addItem({
      id: newItemId(),
      quotationId: id,
      productId: 'prod-test-001',
      variantId: null,
      productName: 'Listed Product',
      variantName: null,
      quantity: 1,
      unitPriceCents: 1000,
    });
    return q;
  };

  describe('findAll — pagination + tenant scoping', () => {
    it('returns paginated quotations scoped to the current tenant', async () => {
      // Seed 3 quotations for the baseline tenant
      for (let i = 0; i < 3; i++) {
        await repo.save(savedDraft(newQuotationId()));
      }

      const result = await repo.findAll({ page: 1, limit: 10 });
      expect(result.total).toBe(3);
      expect(result.data).toHaveLength(3);
      result.data.forEach((q) => {
        expect(q.sellerUserId).toBe(userId);
      });
    });

    it('applies pagination (limit) correctly', async () => {
      for (let i = 0; i < 5; i++) {
        await repo.save(savedDraft(newQuotationId()));
      }

      const first = await repo.findAll({ page: 1, limit: 2 });
      expect(first.total).toBe(5);
      expect(first.data).toHaveLength(2);

      const second = await repo.findAll({ page: 2, limit: 2 });
      expect(second.data).toHaveLength(2);

      const third = await repo.findAll({ page: 3, limit: 2 });
      expect(third.data).toHaveLength(1);
    });

    it('applies multi-status OR (DRAFT,SENT) and excludes other statuses', async () => {
      await repo.save(savedDraft(newQuotationId()));
      await prisma.quotation.create({
        data: {
          id: newQuotationId(),
          sellerUserId: userId,
          tenantId,
          status: 'SENT',
          subtotalCents: 0,
          discountCents: 0,
          totalCents: 0,
        },
      });
      await prisma.quotation.create({
        data: {
          id: newQuotationId(),
          sellerUserId: userId,
          tenantId,
          status: 'CANCELLED',
          cancelReason: 'CUSTOMER_REQUEST',
          subtotalCents: 0,
          discountCents: 0,
          totalCents: 0,
        },
      });

      const result = await repo.findAll({
        page: 1,
        limit: 10,
        status: ['DRAFT', 'SENT'],
      });

      expect(result.total).toBe(2);
      expect(result.data.map((q) => q.status).sort()).toEqual([
        'DRAFT',
        'SENT',
      ]);
    });

    it('COT-03: the status filter follows the EFFECTIVE status (lazy expiry)', async () => {
      const past = new Date(Date.now() - 86_400_000);
      const future = new Date(Date.now() + 86_400_000);
      const seed = async (
        status: 'DRAFT' | 'SENT' | 'CANCELLED' | 'EXPIRED',
        expiresAt: Date | null,
      ) => {
        const id = newQuotationId();
        await prisma.quotation.create({
          data: {
            id,
            sellerUserId: userId,
            tenantId,
            status,
            expiresAt,
            folio: nextFolio(),
            ...(status === 'CANCELLED'
              ? { cancelReason: 'CUSTOMER_REQUEST' as const }
              : {}),
          },
        });
        return id;
      };
      const draftLive = await seed('DRAFT', future);
      const draftNoExpiry = await seed('DRAFT', null);
      const draftExpired = await seed('DRAFT', past);
      const sentLive = await seed('SENT', null);
      const sentExpired = await seed('SENT', past);
      const persistedExpired = await seed('EXPIRED', past);
      const cancelledPast = await seed('CANCELLED', past);

      const ids = async (
        status: Array<'DRAFT' | 'SENT' | 'CANCELLED' | 'EXPIRED'>,
      ) =>
        (await repo.findAll({ page: 1, limit: 50, status })).data
          .map((q) => q.id)
          .sort();

      expect(await ids(['EXPIRED'])).toEqual(
        [draftExpired, sentExpired, persistedExpired].sort(),
      );
      expect(await ids(['DRAFT'])).toEqual([draftLive, draftNoExpiry].sort());
      expect(await ids(['SENT'])).toEqual([sentLive]);
      expect(await ids(['CANCELLED'])).toEqual([cancelledPast]);
      expect(await ids(['DRAFT', 'EXPIRED'])).toEqual(
        [
          draftLive,
          draftNoExpiry,
          draftExpired,
          sentExpired,
          persistedExpired,
        ].sort(),
      );
    });

    it('applies multi-customer OR', async () => {
      const customerA = await prisma.customer.create({
        data: {
          id: randomUUID(),
          firstName: 'Alice',
          lastName: 'Adams',
          tenantId,
        },
        select: { id: true },
      });
      const customerB = await prisma.customer.create({
        data: {
          id: randomUUID(),
          firstName: 'Bob',
          lastName: 'Brown',
          tenantId,
        },
        select: { id: true },
      });

      const seed = async (customerId: string | null) => {
        await prisma.quotation.create({
          data: {
            id: newQuotationId(),
            sellerUserId: userId,
            tenantId,
            customerId,
            status: 'DRAFT',
            folio: nextFolio(),
            subtotalCents: 0,
            discountCents: 0,
            totalCents: 0,
          },
        });
      };
      await seed(customerA.id);
      await seed(customerA.id);
      await seed(customerB.id);
      await seed(null);

      const result = await repo.findAll({
        page: 1,
        limit: 10,
        customerId: [customerA.id, customerB.id],
      });

      expect(result.total).toBe(3);
      result.data.forEach((q) => {
        expect([customerA.id, customerB.id]).toContain(q.customerId);
      });
    });

    it('matches search on customer firstName OR lastName case-insensitively', async () => {
      const maria = await prisma.customer.create({
        data: {
          id: randomUUID(),
          firstName: 'Maria',
          lastName: 'Gonzalez',
          tenantId,
        },
        select: { id: true },
      });
      const lopez = await prisma.customer.create({
        data: {
          id: randomUUID(),
          firstName: 'Juan',
          lastName: 'LOPEZ',
          tenantId,
        },
        select: { id: true },
      });
      const unrelated = await prisma.customer.create({
        data: {
          id: randomUUID(),
          firstName: 'Pedro',
          lastName: 'Sanchez',
          tenantId,
        },
        select: { id: true },
      });

      const seed = async (customerId: string | null) => {
        await prisma.quotation.create({
          data: {
            id: newQuotationId(),
            sellerUserId: userId,
            tenantId,
            customerId,
            status: 'DRAFT',
            folio: nextFolio(),
            subtotalCents: 0,
            discountCents: 0,
            totalCents: 0,
          },
        });
      };
      await seed(maria.id);
      await seed(lopez.id);
      await seed(unrelated.id);
      await seed(null);

      const byFirstName = await repo.findAll({
        page: 1,
        limit: 10,
        search: 'MARIA',
      });
      expect(byFirstName.total).toBe(1);
      expect(byFirstName.data[0].customerId).toBe(maria.id);

      const byLastName = await repo.findAll({
        page: 1,
        limit: 10,
        search: 'lopez',
      });
      expect(byLastName.total).toBe(1);
      expect(byLastName.data[0].customerId).toBe(lopez.id);

      const noMatch = await repo.findAll({
        page: 1,
        limit: 10,
        search: '   ',
      });
      expect(noMatch.total).toBe(4);
    });

    it('filters by expiry range and excludes null-expiry rows', async () => {
      const seed = async (expiresAt: Date | null) => {
        await prisma.quotation.create({
          data: {
            id: newQuotationId(),
            sellerUserId: userId,
            tenantId,
            status: 'SENT',
            expiresAt,
            subtotalCents: 0,
            discountCents: 0,
            totalCents: 0,
          },
        });
      };
      await seed(new Date('2026-07-15T12:00:00Z'));
      await seed(new Date('2025-01-01T00:00:00Z'));
      await seed(null);

      const result = await repo.findAll({
        page: 1,
        limit: 10,
        expiresFrom: new Date('2026-07-01T00:00:00Z'),
        expiresTo: new Date('2026-07-31T23:59:59Z'),
      });

      expect(result.total).toBe(1);
      expect(result.data[0].expiresAt?.toISOString()).toBe(
        '2026-07-15T12:00:00.000Z',
      );
    });

    // audit-decisions-r2 T9 / S14 — the total filters run on rows written by
    // `repo.save` (the column is the aggregate's recomputed total), never on
    // a hand-inserted `totalCents` that hid the always-0 bug.
    /** Save a quotation whose lines total `totalCents` (0 = no lines). */
    const savedWithTotal = async (totalCents: number) => {
      const id = newQuotationId();
      const q = Quotation.create({ id, sellerUserId: userId });
      if (totalCents > 0) {
        q.addItem({
          id: newItemId(),
          quotationId: id,
          productId: 'prod-test-001',
          variantId: null,
          productName: 'Totaled Product',
          variantName: null,
          quantity: 1,
          unitPriceCents: totalCents,
        });
      }
      await repo.save(q);
      return q;
    };

    it('applies the total range with minTotalCents=0 (falsy-zero safe)', async () => {
      await savedWithTotal(0);
      await savedWithTotal(1500);
      await savedWithTotal(50000);

      const result = await repo.findAll({
        page: 1,
        limit: 10,
        minTotalCents: 0,
        maxTotalCents: 2000,
      });

      expect(result.total).toBe(2);
      expect(result.data.map((q) => q.totalCents).sort()).toEqual([0, 1500]);
    });

    it('combines filters with pagination', async () => {
      const seed = async (status: 'DRAFT' | 'SENT', totalCents: number) => {
        const draft = await savedWithTotal(totalCents);
        if (status === 'SENT') await repo.save(draft.send());
      };
      await seed('SENT', 5000);
      await seed('SENT', 1500);
      await seed('DRAFT', 3000);
      await seed('SENT', 25000);

      const result = await repo.findAll({
        page: 1,
        limit: 1,
        status: ['SENT'],
        minTotalCents: 0,
        maxTotalCents: 10000,
      });

      expect(result.total).toBe(2);
      expect(result.data).toHaveLength(1);
    });

    it('returns an empty result when no quotations exist', async () => {
      const result = await repo.findAll({ page: 1, limit: 10 });
      expect(result.total).toBe(0);
      expect(result.data).toEqual([]);
    });
  });

  describe('cross-tenant isolation', () => {
    it('does NOT leak quotations belonging to a different tenant', async () => {
      const ownId = newQuotationId();
      await repo.save(savedDraft(ownId));

      // Create a second tenant with its own user + quotation
      const otherTenantId = randomUUID();
      await prisma.tenant.create({
        data: {
          id: otherTenantId,
          name: 'Other Tenant',
          slug: `other-${randomUUID().slice(0, 8)}`,
          isActive: true,
        },
      });
      const otherUserId = randomUUID();
      await prisma.user.create({
        data: {
          id: otherUserId,
          email: `other-seller-${randomUUID()}@test.local`,
          hashedPassword: 'test',
          name: 'Other Seller',
          isActive: true,
        },
      });

      const otherQuotationId = newQuotationId();
      await prisma.quotation.create({
        data: {
          id: otherQuotationId,
          sellerUserId: otherUserId,
          tenantId: otherTenantId,
          status: 'DRAFT',
          folio: nextFolio(),
          subtotalCents: 0,
          discountCents: 0,
          totalCents: 0,
        },
      });

      // From the baseline tenant's CLS context, findById must NOT return the
      // other tenant's quotation (cross-tenant access returns null)
      const fetched = await repo.findById(otherQuotationId);
      expect(fetched).toBeNull();

      // findAll must NOT include the other tenant's quotation
      const list = await repo.findAll({ page: 1, limit: 100 });
      expect(list.data.map((q) => q.id)).not.toContain(otherQuotationId);
      expect(list.data.map((q) => q.id)).toContain(ownId);
    });
  });

  describe('delete', () => {
    it('removes a quotation from the database', async () => {
      const id = newQuotationId();
      await repo.save(Quotation.create({ id, sellerUserId: userId }));

      const fetched = await repo.findById(id);
      expect(fetched).not.toBeNull();

      await repo.delete(id);

      const afterDelete = await repo.findById(id);
      expect(afterDelete).toBeNull();
    });

    it('is a no-op when the quotation does not exist', async () => {
      // Should NOT throw — Prisma's `delete` raises P2025, but the repo
      // absorbs that for idempotent caller flows. Adjust expectation if the
      // repo explicitly throws (either contract is acceptable).
      await expect(
        repo.delete('00000000-0000-0000-0000-000000000099'),
      ).resolves.toBeUndefined();
    });
  });

  // ── WU1 — product IVA snapshot round-trip ────────────────────────

  /**
   * Snapshot helper: creates a line, snapshots the parent-product tax
   * pair, and derives the IVA-exclusive base from the final
   * post-discount inclusive amount (half-up integer division).
   *
   * Each call uses a distinct productId so the aggregate's
   * product+variant stacking doesn't merge the fixture lines.
   */
  let productSeq = 0;
  const addTaxedLine = async (
    q: Quotation,
    rate: 'IVA_16' | 'IVA_8' | 'IVA_0' | 'IVA_EXENTO',
    chargeProductTaxes: boolean,
    unitPriceCents: number,
    quantity = 1,
  ) => {
    const productId = `prod-tax-${(productSeq += 1).toString().padStart(3, '0')}`;
    await prisma.product.create({
      data: {
        id: productId,
        name: `Tax Product ${productSeq}`,
        tenantId: tenantId,
        chargeProductTaxes,
        ivaRate: rate,
        iepsRate: 'NO_APLICA',
        purchaseCostMode: 'NET',
        purchaseNetCostCents: 0,
        purchaseGrossCostCents: 0,
        useStock: false,
        sellInPos: true,
        includeInOnlineCatalog: true,
        hasVariants: false,
        hidePriceInOnlineCatalog: false,
      },
    });
    q.addItem({
      id: newItemId(),
      quotationId: q.id,
      productId,
      variantId: null,
      productName: `Tax Product ${productSeq}`,
      variantName: null,
      quantity,
      unitPriceCents,
      unitPriceCurrency: 'MXN',
      priceSource: 'PRICE_LIST',
    });
    const item = q.items[q.items.length - 1];
    item.snapshotTaxClassification(rate, chargeProductTaxes);
    item.recomputeTaxableBase();
    return item;
  };

  describe('WU1 — IVA snapshot round-trip', () => {
    it('round-trips a complete snapshot (IVA_16 charged)', async () => {
      const id = newQuotationId();
      const q = Quotation.create({ id, sellerUserId: userId });
      await addTaxedLine(q, 'IVA_16', true, 11600);

      const saved = await repo.save(q);
      expect(saved.items[0]?.taxableBaseCents).toBe(10000);
      expect(saved.items[0]?.ivaRateClassification).toBe('IVA_16');
      expect(saved.items[0]?.chargeProductTaxesSnapshot).toBe(true);

      const fetched = await repo.findById(id);
      expect(fetched?.items[0]?.taxableBaseCents).toBe(10000);
      expect(fetched?.items[0]?.ivaRateClassification).toBe('IVA_16');
      expect(fetched?.items[0]?.chargeProductTaxesSnapshot).toBe(true);
      expect(fetched?.items[0]?.hasCompleteTaxSnapshot).toBe(true);
    });

    it('round-trips the three zero-tax meanings as distinct snapshots', async () => {
      // IVA_0 (rate is 0%), IVA_EXENTO (exempt), and chargeProductTaxes=false
      // (NOT_TAXABLE) all keep their stored pair verbatim.
      const id = newQuotationId();
      const q = Quotation.create({ id, sellerUserId: userId });
      await addTaxedLine(q, 'IVA_0', true, 900);
      await addTaxedLine(q, 'IVA_EXENTO', true, 900);
      await addTaxedLine(q, 'IVA_16', false, 900);

      await repo.save(q);
      const fetched = await repo.findById(id);

      const items = fetched?.items ?? [];
      expect(items).toHaveLength(3);
      const byRate = (rate: string) =>
        items.find((i) => i.ivaRateClassification === rate);
      expect(byRate('IVA_0')?.chargeProductTaxesSnapshot).toBe(true);
      expect(byRate('IVA_EXENTO')?.chargeProductTaxesSnapshot).toBe(true);
      expect(byRate('IVA_16')?.chargeProductTaxesSnapshot).toBe(false);
      expect(byRate('IVA_0')?.taxableBaseCents).toBe(900);
      expect(byRate('IVA_EXENTO')?.taxableBaseCents).toBe(900);
      expect(byRate('IVA_16')?.taxableBaseCents).toBe(900);
    });

    it('preserves all-null historic rows verbatim (no backfill)', async () => {
      const id = newQuotationId();
      const q = Quotation.create({ id, sellerUserId: userId });
      // Legacy line: created WITHOUT the snapshot API — all three
      // fields stay null exactly like pre-migration rows.
      const productId = `prod-tax-${randomUUID().slice(0, 8)}`;
      await prisma.product.create({
        data: {
          id: productId,
          name: 'Tax Product Legacy',
          tenantId: tenantId,
          chargeProductTaxes: true,
          ivaRate: 'IVA_16',
          iepsRate: 'NO_APLICA',
          purchaseCostMode: 'NET',
          purchaseNetCostCents: 0,
          purchaseGrossCostCents: 0,
          useStock: false,
          sellInPos: true,
          includeInOnlineCatalog: true,
          hasVariants: false,
          hidePriceInOnlineCatalog: false,
        },
      });
      q.addItem({
        id: newItemId(),
        quotationId: id,
        productId,
        variantId: null,
        productName: 'Test Product',
        variantName: null,
        quantity: 2,
        unitPriceCents: 5000,
        unitPriceCurrency: 'MXN',
      });

      await repo.save(q);

      // Assert the DB row itself carries NULLs.
      const rawItems = await prisma.quotationItem.findMany({
        where: { quotationId: id },
        select: {
          taxableBaseCents: true,
          ivaRateClassification: true,
          chargeProductTaxesSnapshot: true,
        },
      });
      expect(rawItems).toHaveLength(1);
      expect(rawItems[0]).toEqual({
        taxableBaseCents: null,
        ivaRateClassification: null,
        chargeProductTaxesSnapshot: null,
      });

      const fetched = await repo.findById(id);
      expect(fetched?.items[0]?.taxableBaseCents).toBeNull();
      expect(fetched?.items[0]?.ivaRateClassification).toBeNull();
      expect(fetched?.items[0]?.chargeProductTaxesSnapshot).toBeNull();
      expect(fetched?.items[0]?.hasCompleteTaxSnapshot).toBe(false);
    });

    it('round-trips the legacy root taxRate in both directions', async () => {
      const id = newQuotationId();
      const q = Quotation.create({ id, sellerUserId: userId });
      q.addItem({
        id: newItemId(),
        quotationId: id,
        productId: 'prod-test-001',
        variantId: null,
        productName: 'Test Product',
        variantName: null,
        quantity: 1,
        unitPriceCents: 1000,
        unitPriceCurrency: 'MXN',
      });
      q.setDeprecatedTaxRate(0.08);

      await repo.save(q);

      const raw = await prisma.quotation.findUnique({
        where: { id },
        select: { taxRate: true },
      });
      expect(raw?.taxRate).toBeCloseTo(0.08, 8);

      const fetched = await repo.findById(id);
      expect(fetched?.taxRate).toBeCloseTo(0.08, 8);

      // Status copy must not reset the persisted root rate to 0.16.
      const sent = (await repo.findById(id))!.send();
      await repo.save(sent);
      const rawAfterSend = await prisma.quotation.findUnique({
        where: { id },
        select: { taxRate: true },
      });
      expect(rawAfterSend?.taxRate).toBeCloseTo(0.08, 8);
    });
  });
});
