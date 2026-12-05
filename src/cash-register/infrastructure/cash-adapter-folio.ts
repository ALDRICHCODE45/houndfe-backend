/**
 * pdf-a4-redesign T6 (S4) — per-tenant consecutive cash-closing folio.
 *
 * New closings get `CC-000124`: a tenant-scoped counter incremented
 * atomically inside the closing transaction. Closings stored before the
 * counter existed keep their UUID-shaped folio (`CC-<uuid>`); the two shapes
 * can never collide.
 *
 * audit-fixes CAJA-13 — when the counter row does not exist yet, every
 * closing of the tenant is a legacy one (each sequential closing creates or
 * bumps the counter in its own transaction), so the counter is SEEDED with
 * that legacy count: the first sequential folio follows the legacy closings
 * (3 legacy → `CC-000004`) instead of restarting at `CC-000001`. Existing
 * counters are only incremented; renumbering already-stored folios is a data
 * migration, not something a close may do.
 *
 * Concurrency: `upsert` on the unique `tenantId` is a single atomic
 * `INSERT ... ON CONFLICT ("tenantId") DO UPDATE SET "lastNumber" =
 * "lastNumber" + 1 RETURNING`. A concurrent closing in the same tenant waits
 * on that row lock until this transaction commits (or rolls back, releasing
 * the number), so two closings can never read the same value. This mirrors
 * the sales folio counter (`PrismaSaleRepository.allocateNextFolio`), per
 * tenant and without a period.
 */
import type { TenantClient } from './cash-adapter-client';

/** `CC-` plus the number zero padded to 6 digits; wider numbers are not truncated. */
export function formatClosingFolio(sequence: number): string {
  return `CC-${String(sequence).padStart(6, '0')}`;
}

/** Allocate the next folio of `tenantId`; must run inside the closing transaction. */
export async function allocateClosingFolio(
  tx: TenantClient,
  tenantId: string,
): Promise<string> {
  const existing = await tx.cashClosingFolioCounter.findFirst({
    where: { tenantId },
  });
  // Only read when seeding: a concurrent first close that inserts the
  // counter first makes this upsert take the atomic increment branch.
  const legacyClosings =
    existing === null ? await tx.cashClosing.count({ where: { tenantId } }) : 0;
  const counter = await tx.cashClosingFolioCounter.upsert({
    where: { tenantId },
    create: { tenantId, lastNumber: legacyClosings + 1 },
    update: { lastNumber: { increment: 1 } },
  });
  return formatClosingFolio(counter.lastNumber);
}
