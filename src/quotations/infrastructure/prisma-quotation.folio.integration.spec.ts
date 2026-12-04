/**
 * global-search T1 (S5) over real PostgreSQL — quotation folio
 * `C-YYYYMM-NNNNNN` (owner decision 2026-12-04: «folio propio … numeración
 * por sucursal y mes, como las ventas … las cotizaciones existentes reciben
 * folio por orden de creación»).
 *
 *   - concurrent creates in ONE tenant (separate CLS stores, separate
 *     transactions) get distinct, consecutive folios; another tenant starts
 *     its own sequence at 000001;
 *   - the shipped migration backfills legacy (NULL-folio) quotations per
 *     tenant and UTC month in `createdAt, id` order, continues after folios
 *     that already exist, seeds the counters so new creates continue after
 *     the backfill, and is safe to re-run;
 *   - the list `search` matches the folio (full / partial text, or a purely
 *     numeric sequence suffix);
 *   - `(tenantId, folio)` is unique;
 *   - the quotation PDF prints the persisted folio.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma, type PrismaClient } from '@prisma/client';
import { renderToStream } from '@react-pdf/renderer';
import type { ClsService } from 'nestjs-cls';
import { isValidElement, type ReactNode } from 'react';
import { Readable } from 'node:stream';
import {
  BASELINE_TENANT_ID,
  disconnectIntegrationPrisma,
  integrationPrisma,
  resetAndSeedBaseline,
} from '../../../test/integration/reset-db';
import { PdfGenerationService } from '../../pdf-generation/pdf-generation.service';
import type { SalesService } from '../../sales/sales.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { Quotation } from '../domain/quotation.entity';
import { quotationFolioPeriod } from '../domain/quotation-folio';
import type { QuotationResponseDto } from '../dto/quotation-response.dto';
import { PrismaQuotationRepository } from './prisma-quotation.repository';

jest.mock('@react-pdf/renderer', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@react-pdf/renderer',
  );
  return { ...actual, renderToStream: jest.fn() };
});

const OTHER_TENANT_ID = '00000000-0000-0000-0000-0000000000f5';
const CONCURRENT_CREATES = 8;
const MIGRATION_PATH = join(
  __dirname,
  '../../../prisma/migrations/20261207000000_quotation_folio/migration.sql',
);

/**
 * Split a migration file into single statements (Prisma raw execution is
 * one statement per call). `;` ends a statement only at end of line and
 * outside a `$$ … $$` body.
 */
function migrationStatements(sql: string): string[] {
  const statements: string[] = [];
  let current: string[] = [];
  let inDollarBody = false;
  for (const line of sql.split('\n')) {
    const trimmed = line.trim();
    if (!inDollarBody && (trimmed === '' || trimmed.startsWith('--'))) {
      continue;
    }
    current.push(line);
    const dollarMarks = (line.match(/\$\$/g) ?? []).length;
    if (dollarMarks % 2 === 1) inDollarBody = !inDollarBody;
    if (!inDollarBody && trimmed.endsWith(';')) {
      statements.push(current.join('\n'));
      current = [];
    }
  }
  if (current.join('').trim() !== '') statements.push(current.join('\n'));
  return statements;
}

describe('quotation folio (PostgreSQL)', () => {
  let prisma: PrismaClient;
  let sellerUserId: string;

  beforeAll(async () => {
    prisma = integrationPrisma();
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetAndSeedBaseline();
    await prisma.tenant.create({
      data: {
        id: OTHER_TENANT_ID,
        name: 'Otra',
        slug: 'otra-sucursal-quotation-folio',
      },
    });
    const user = await prisma.user.create({
      data: {
        id: randomUUID(),
        email: `quotation-folio-${randomUUID()}@test.local`,
        hashedPassword: 'not-a-password',
        name: 'Vendedora Folio',
      },
      select: { id: true },
    });
    sellerUserId = user.id;
  });

  afterAll(async () => {
    await resetAndSeedBaseline();
    await disconnectIntegrationPrisma();
  });

  /** One repository per call: its own CLS store, same real database. */
  function repository(tenantId: string): PrismaQuotationRepository {
    const store = new Map<string, unknown>([
      ['tenantId', tenantId],
      ['isSuperAdmin', false],
    ]);
    // SAFETY: TenantPrismaService uses only get/set on the CLS store.
    const cls = {
      get: (key: string) => store.get(key),
      set: (key: string, value: unknown) => store.set(key, value),
    } as unknown as ClsService<TenantClsStore>;
    // SAFETY: PrismaService extends PrismaClient; no Nest lifecycle needed.
    const tenant = new TenantPrismaService(
      prisma as unknown as ConstructorParameters<typeof TenantPrismaService>[0],
      cls,
    );
    return new PrismaQuotationRepository(tenant);
  }

  async function createQuotation(tenantId: string): Promise<Quotation> {
    return repository(tenantId).save(
      Quotation.create({ id: randomUUID(), sellerUserId }),
    );
  }

  /** Legacy row as it existed before the migration: no folio. */
  async function legacyQuotation(
    tenantId: string,
    createdAt: Date,
    id: string = randomUUID(),
  ): Promise<string> {
    await prisma.quotation.create({
      data: { id, tenantId, sellerUserId, createdAt, folio: null },
    });
    return id;
  }

  async function runMigration(): Promise<void> {
    for (const statement of migrationStatements(
      readFileSync(MIGRATION_PATH, 'utf8'),
    )) {
      await prisma.$executeRawUnsafe(statement);
    }
  }

  async function folioOf(id: string): Promise<string | null> {
    const row = await prisma.quotation.findUniqueOrThrow({
      where: { id },
      select: { folio: true },
    });
    return row.folio;
  }

  const sequence = (folio: string): number => Number(folio.slice(-6));

  it('gives concurrent creates in one tenant distinct consecutive folios and starts another tenant at 000001', async () => {
    const period = quotationFolioPeriod(new Date());

    const [other, ...created] = await Promise.all([
      createQuotation(OTHER_TENANT_ID),
      ...Array.from({ length: CONCURRENT_CREATES }, () =>
        createQuotation(BASELINE_TENANT_ID),
      ),
    ]);
    const folios = created.map((q) => q.folio as string);

    expect(new Set(folios).size).toBe(CONCURRENT_CREATES);
    for (const folio of folios) {
      expect(folio).toMatch(new RegExp(`^C-${period}-\\d{6}$`));
    }
    expect(folios.map(sequence).sort((a, b) => a - b)).toEqual(
      Array.from({ length: CONCURRENT_CREATES }, (_, index) => index + 1),
    );
    expect(other.folio).toBe(`C-${period}-000001`);

    const counters = await prisma.quotationFolioCounter.findMany({
      orderBy: { tenantId: 'asc' },
      select: { tenantId: true, period: true, lastNumber: true },
    });
    expect(counters).toEqual([
      { tenantId: BASELINE_TENANT_ID, period, lastNumber: CONCURRENT_CREATES },
      { tenantId: OTHER_TENANT_ID, period, lastNumber: 1 },
    ]);
  });

  it('keeps the folio stable across later saves', async () => {
    const created = await createQuotation(BASELINE_TENANT_ID);
    const repo = repository(BASELINE_TENANT_ID);
    const loaded = (await repo.findById(created.id))!;
    loaded.setNotes('nota');
    const saved = await repo.save(loaded);
    const cancelled = await repo.save(saved.cancel('OTHER'));

    expect(saved.folio).toBe(created.folio);
    expect(cancelled.folio).toBe(created.folio);
  });

  it('backfills legacy quotations per tenant and UTC month by creation order, seeds the counters and is re-runnable', async () => {
    const nowPeriod = quotationFolioPeriod(new Date());
    // A quotation created through the new path BEFORE the backfill runs
    // already owns number 1 of the current month.
    const fresh = await createQuotation(BASELINE_TENANT_ID);
    expect(fresh.folio).toBe(`C-${nowPeriod}-000001`);

    // November 2026 (UTC). 2026-12-01T05:30Z is still Nov 30 in Mexico
    // City, but the folio clock is UTC (same as sale folios) → December.
    const novLate = await legacyQuotation(
      BASELINE_TENANT_ID,
      new Date('2026-11-20T10:00:00.000Z'),
    );
    const novEarly = await legacyQuotation(
      BASELINE_TENANT_ID,
      new Date('2026-11-02T10:00:00.000Z'),
    );
    // Same createdAt → tie broken by id (ascending).
    const tie = new Date('2026-11-10T10:00:00.000Z');
    const tieB = await legacyQuotation(
      BASELINE_TENANT_ID,
      tie,
      'ffffffff-0000-4000-8000-000000000002',
    );
    const tieA = await legacyQuotation(
      BASELINE_TENANT_ID,
      tie,
      'ffffffff-0000-4000-8000-000000000001',
    );
    const decUtc = await legacyQuotation(
      BASELINE_TENANT_ID,
      new Date('2026-12-01T05:30:00.000Z'),
    );
    const otherNov = await legacyQuotation(
      OTHER_TENANT_ID,
      new Date('2026-11-25T10:00:00.000Z'),
    );
    // Legacy rows in the CURRENT month must continue after `fresh`.
    const nowLegacy = await legacyQuotation(
      BASELINE_TENANT_ID,
      new Date(Date.now() - 1_000),
    );

    await runMigration();

    expect(await folioOf(novEarly)).toBe('C-202611-000001');
    expect(await folioOf(tieA)).toBe('C-202611-000002');
    expect(await folioOf(tieB)).toBe('C-202611-000003');
    expect(await folioOf(novLate)).toBe('C-202611-000004');
    expect(await folioOf(otherNov)).toBe('C-202611-000001');
    expect(await folioOf(fresh.id)).toBe(`C-${nowPeriod}-000001`);
    if (nowPeriod === '202612') {
      expect(await folioOf(decUtc)).toBe('C-202612-000002');
      expect(await folioOf(nowLegacy)).toBe('C-202612-000003');
    } else {
      expect(await folioOf(decUtc)).toBe('C-202612-000001');
      expect(await folioOf(nowLegacy)).toBe(`C-${nowPeriod}-000002`);
    }

    const counter = (tenantId: string, period: string) =>
      prisma.quotationFolioCounter.findUnique({
        where: { tenantId_period: { tenantId, period } },
        select: { lastNumber: true },
      });
    expect(await counter(BASELINE_TENANT_ID, '202611')).toEqual({
      lastNumber: 4,
    });
    expect(await counter(OTHER_TENANT_ID, '202611')).toEqual({
      lastNumber: 1,
    });

    // Re-running the migration changes nothing.
    const before = await prisma.quotation.findMany({
      orderBy: { id: 'asc' },
      select: { id: true, folio: true },
    });
    await runMigration();
    expect(
      await prisma.quotation.findMany({
        orderBy: { id: 'asc' },
        select: { id: true, folio: true },
      }),
    ).toEqual(before);

    // New creates continue after the backfill.
    const next = await createQuotation(BASELINE_TENANT_ID);
    const expectedNext = nowPeriod === '202612' ? 4 : 3;
    expect(next.folio).toBe(
      `C-${nowPeriod}-${String(expectedNext).padStart(6, '0')}`,
    );
    const otherNext = await createQuotation(OTHER_TENANT_ID);
    expect(otherNext.folio).toBe(`C-${nowPeriod}-000001`);
  });

  it('matches the list search on the folio: full, partial text and numeric sequence suffix', async () => {
    const first = await createQuotation(BASELINE_TENANT_ID);
    const second = await createQuotation(BASELINE_TENANT_ID);
    await createQuotation(OTHER_TENANT_ID);
    const repo = repository(BASELINE_TENANT_ID);
    const search = async (text: string) =>
      (await repo.findAll({ page: 1, limit: 50, search: text })).data
        .map((q) => q.id)
        .sort();

    expect(await search(second.folio!)).toEqual([second.id]);
    expect(await search(`  ${second.folio!.toLowerCase()}  `)).toEqual([
      second.id,
    ]);
    expect(await search('2')).toEqual([second.id]);
    expect(await search('000001')).toEqual([first.id]);
    expect(await search(`C-${quotationFolioPeriod(new Date())}`)).toEqual(
      [first.id, second.id].sort(),
    );
    expect(await search('C-199901')).toEqual([]);
  });

  it('enforces a unique (tenantId, folio)', async () => {
    const created = await createQuotation(BASELINE_TENANT_ID);

    await expect(
      prisma.quotation.create({
        data: {
          id: randomUUID(),
          tenantId: BASELINE_TENANT_ID,
          sellerUserId,
          folio: created.folio,
        },
      }),
    ).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);

    // Same folio text in ANOTHER tenant is fine.
    await expect(
      prisma.quotation.create({
        data: {
          id: randomUUID(),
          tenantId: OTHER_TENANT_ID,
          sellerUserId,
          folio: created.folio,
        },
      }),
    ).resolves.toBeDefined();
  });

  it('prints the persisted folio on the quotation PDF', async () => {
    const created = await createQuotation(BASELINE_TENANT_ID);
    const renderer = jest.mocked(renderToStream);
    renderer.mockResolvedValue(
      Readable.from(['%PDF']) as unknown as NodeJS.ReadableStream,
    );
    const pdf = new PdfGenerationService({} as SalesService);

    const result = await pdf.renderQuotationPdf(
      {
        ...created.toResponse(),
        customer: null,
        seller: { id: sellerUserId, name: 'Vendedora Folio' },
      } as unknown as QuotationResponseDto,
      'quotation-a4',
    );

    const element = renderer.mock.calls.at(-1)?.[0] as unknown as ReactNode;
    const printed = collectText(element);
    expect(result.folio).toBe(created.folio);
    expect(printed).toContain(`Folio #${created.folio}`);
    expect(printed).toContain(`Cotización ${created.folio}`);
  });
});

/** Every string reachable in the element tree (function components expanded). */
function collectText(node: ReactNode, out: string[] = []): string {
  if (Array.isArray(node)) {
    node.forEach((child) => collectText(child as ReactNode, out));
  } else if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
  } else if (isValidElement<Record<string, unknown>>(node)) {
    for (const value of Object.values(node.props)) {
      if (typeof value === 'string') out.push(value);
    }
    if (typeof node.type === 'function') {
      collectText(
        (node.type as (props: unknown) => ReactNode)(node.props),
        out,
      );
    } else {
      collectText(node.props.children as ReactNode, out);
    }
  }
  return out.join('\n');
}
