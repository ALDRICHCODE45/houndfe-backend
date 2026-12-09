/**
 * multi-axis-variants / T1 (S7) — backfill of `20261222000000_multi_axis_variants`
 * against REAL PostgreSQL.
 *
 * `globalSetup` already deployed the migration (over whatever rows existed).
 * This spec seeds legacy-shaped products in an isolated tenant, then replays
 * EXACTLY the `-- BACKFILL BEGIN` … `-- BACKFILL END` block of the migration
 * file inside an interactive transaction that is always rolled back, so the
 * shared test DB is never changed by the replay (the block is idempotent:
 * products that already have axes are skipped).
 *
 * Rule under test: only a product whose variants ALL carry the same option
 * name (folded) and a non-blank, folded-unique value becomes a one-axis
 * product; every other product stays axis-less with option/value/name
 * untouched (no invented values — S2; no duplicate combinations — S3).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  worldPrisma,
  ZoneWorld,
} from '../delivery-zones/test-support/delivery-zone-world';
import { variantCombinationKey } from './domain/variant-axes';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;

const MIGRATION = '20261222000000_multi_axis_variants';

function backfillStatements(): string[] {
  const sql = fs.readFileSync(
    path.join(
      process.cwd(),
      'prisma',
      'migrations',
      MIGRATION,
      'migration.sql',
    ),
    'utf8',
  );
  const start = sql.indexOf('-- BACKFILL BEGIN');
  const end = sql.indexOf('-- BACKFILL END');
  if (start < 0 || end < start) throw new Error('backfill markers not found');
  return sql
    .slice(start, end)
    .replace(/^\s*--.*$/gm, '')
    .split(/;\s*$/m)
    .map((statement) => statement.trim())
    .filter(Boolean);
}

class Rollback extends Error {}

describeIfDb('multi-axis variants backfill (PostgreSQL, S7)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();

  afterEach(async () => {
    await world.cleanup();
  });

  afterAll(async () => {
    await disconnectWorldPrisma();
  });

  async function seedProduct(
    tenantId: string,
    name: string,
    variants: Array<{ name: string; option?: string; value?: string }>,
  ): Promise<string> {
    const productId = randomUUID();
    await prisma.product.create({
      data: { id: productId, tenantId, name, hasVariants: true },
    });
    let at = Date.parse('2026-01-01T00:00:00.000Z');
    for (const variant of variants) {
      await prisma.variant.create({
        data: {
          productId,
          tenantId,
          name: variant.name,
          option: variant.option ?? null,
          value: variant.value ?? null,
          createdAt: new Date((at += 1000)),
        },
      });
    }
    return productId;
  }

  it('turns only uniform option/value products into one-axis products', async () => {
    const tenantId = await world.tenant('Backfill');
    const uniform = await seedProduct(tenantId, 'Pelota', [
      { name: 'Azul', option: 'Color', value: 'Azul' },
      { name: 'Rojo fuerte', option: ' color ', value: ' Rojo ' },
    ]);
    const mixedNames = await seedProduct(tenantId, 'Collar', [
      { name: 'Chico', option: 'Tamaño', value: 'Chico' },
      { name: 'Azul', option: 'Color', value: 'Azul' },
    ]);
    const partial = await seedProduct(tenantId, 'Correa', [
      { name: 'Roja', option: 'Color', value: 'Roja' },
      { name: 'Edición especial' },
    ]);
    const duplicateValues = await seedProduct(tenantId, 'Cama', [
      { name: 'Café', option: 'Color', value: 'Café' },
      { name: 'cafe', option: 'Color', value: 'cafe' },
    ]);
    const nameOnly = await seedProduct(tenantId, 'Croqueta', [
      { name: '1 kg' },
      { name: '5 kg' },
    ]);
    // T2 / L4(a) — Unicode whitespace JS `trim()`/`\s` strip (NBSP, em
    // space, ideographic space, BOM…) folds like an ASCII space.
    const unicodeSpaces = await seedProduct(tenantId, 'Arnés', [
      { name: 'Chica', option: 'Talla\u00a0', value: '\u00a0Chica' },
      { name: 'Mediana', option: '\u3000talla', value: 'Mediana\u2003' },
      {
        name: 'Extra',
        option: 'TALLA',
        value: 'Extra\u00a0 \u202fgrande\ufeff',
      },
    ]);
    const all = [
      uniform,
      mixedNames,
      partial,
      duplicateValues,
      nameOnly,
      unicodeSpaces,
    ];

    const variantsBefore = await prisma.variant.findMany({
      where: { productId: { in: all } },
      select: { id: true, name: true, option: true, value: true },
      orderBy: { id: 'asc' },
    });

    let observed:
      | {
          axes: Array<{ productId: string; name: string; position: number }>;
          values: Array<{ variantId: string; value: string; axisId: string }>;
          variants: Array<{
            id: string;
            productId: string;
            name: string;
            option: string | null;
            value: string | null;
            combinationKey: string | null;
          }>;
        }
      | undefined;

    await expect(
      prisma.$transaction(async (tx) => {
        for (const statement of backfillStatements()) {
          await tx.$executeRawUnsafe(statement);
        }
        // Idempotent: a second replay adds nothing.
        for (const statement of backfillStatements()) {
          await tx.$executeRawUnsafe(statement);
        }
        observed = {
          axes: await tx.productAxis.findMany({
            where: { productId: { in: all } },
            select: { productId: true, name: true, position: true },
          }),
          values: await tx.variantOptionValue.findMany({
            where: { variant: { productId: { in: all } } },
            select: { variantId: true, value: true, axisId: true },
          }),
          variants: await tx.variant.findMany({
            where: { productId: { in: all } },
            select: {
              id: true,
              productId: true,
              name: true,
              option: true,
              value: true,
              combinationKey: true,
            },
            orderBy: { id: 'asc' },
          }),
        };
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);

    expect(observed).toBeDefined();
    const { axes, values, variants } = observed!;

    // One axis on each uniform product, named after its first variant
    // (trimmed of Unicode whitespace too, like the app's `trim()`).
    expect([...axes].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { productId: uniform, name: 'Color', position: 0 },
      { productId: unicodeSpaces, name: 'Talla', position: 0 },
    ]);

    const uniformVariants = variants.filter((v) => v.productId === uniform);
    const uniformValues = values.filter((v) =>
      uniformVariants.some((u) => u.id === v.variantId),
    );
    expect(uniformValues.map((v) => v.value).sort()).toEqual(['Azul', 'Rojo']);
    // NBSP & co.: stored value trimmed and key equal to the app fold.
    const spacedVariants = variants.filter(
      (v) => v.productId === unicodeSpaces,
    );
    expect(
      values
        .filter((v) => spacedVariants.some((u) => u.id === v.variantId))
        .map((v) => v.value)
        .sort(),
    ).toEqual(['Chica', 'Extra\u00a0 \u202fgrande', 'Mediana']);
    expect(spacedVariants.map((v) => v.combinationKey).sort()).toEqual(
      [
        variantCombinationKey(['\u00a0Chica']),
        variantCombinationKey(['Mediana\u2003']),
        variantCombinationKey(['Extra\u00a0 \u202fgrande\ufeff']),
      ].sort(),
    );
    expect(variantCombinationKey(['Extra\u00a0 \u202fgrande\ufeff'])).toBe(
      'extra grande',
    );
    // combinationKey equals the app fold (same key the service computes).
    expect(uniformVariants.map((v) => v.combinationKey).sort()).toEqual(
      [
        variantCombinationKey(['Azul']),
        variantCombinationKey([' Rojo ']),
      ].sort(),
    );

    // Nothing else changed: names/option/value as stored, other keys null.
    expect(
      variants.map(({ id, name, option, value }) => ({
        id,
        name,
        option,
        value,
      })),
    ).toEqual(variantsBefore);
    expect(
      variants
        .filter((v) => v.productId !== uniform && v.productId !== unicodeSpaces)
        .every((v) => v.combinationKey === null),
    ).toBe(true);

    // The replay was rolled back.
    expect(
      await prisma.productAxis.count({ where: { productId: { in: all } } }),
    ).toBe(0);
  });

  it('every backfill statement parses (sanity on the extracted block)', () => {
    const statements = backfillStatements();
    expect(statements[0]).toMatch(/^CREATE TEMP TABLE "multi_axis_backfill"/);
    expect(statements.at(-1)).toBe('DROP TABLE "multi_axis_backfill"');
  });
});
