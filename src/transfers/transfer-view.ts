import type { Prisma } from '@prisma/client';
import type { Transfer } from './transfer-contract';
import { buildTransfer, staleBefore } from './transfer-response';
import type { StoredTransfer } from './transfer-scope';

type Tx = Prisma.TransactionClient;

/**
 * Builds the wire objects for the viewer: branch names of both sides and the
 * viewer's own `staleDays` (defaults when it has no settings row).
 */
export async function presentTransfers(
  tx: Tx,
  tenantId: string,
  rows: readonly StoredTransfer[],
  now: Date,
): Promise<Transfer[]> {
  const ids = [
    ...new Set(rows.flatMap((row) => [row.sourceTenantId, row.destTenantId])),
  ];
  const [tenants, settings] = await Promise.all([
    tx.tenant.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    }),
    tx.branchTransferSettings.findFirst({
      where: { tenantId },
      select: { staleDays: true },
    }),
  ]);
  const names = new Map(tenants.map((tenant) => [tenant.id, tenant.name]));
  const before = staleBefore(now, settings?.staleDays ?? 3);
  return rows.map((row) =>
    buildTransfer(row, { tenantId, names, staleBefore: before }),
  );
}
