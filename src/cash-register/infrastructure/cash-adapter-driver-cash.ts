/**
 * audit-decisions-r2 / T7 (S9, owner L4) — «al cerrar se avisa» for the day
 * close too (verify LOW-4).
 *
 * The tenant-wide driver cash still IN_HANDS (collected at route stops with no
 * register, not yet received by a cashier). The session read used before
 * closing and the CLOSE response carry it as `pendingDriverCashCents` so the
 * FE can warn «quedan $X en manos de repartidores». Informative only: it
 * never blocks a transition and is NOT frozen into the closing snapshot (it
 * is not this session's money). Tenant-qualified read; reads directly the
 * custody table to keep cash-register free of a driver-cash module import
 * (driver-cash already depends on the cash ledger port).
 *
 * Never a point of failure (review R4-001 / R3-003): ANY failure reads as
 * `null` ("unknown") and never fails the caller. On PostgreSQL a failed
 * statement aborts the whole transaction, so a try/catch alone cannot save
 * the CLOSE: inside a transaction the aggregate runs under a SAVEPOINT that is
 * rolled back on error, leaving the closing transaction usable.
 */
import type { TenantClient } from './cash-adapter-client';

export async function pendingDriverCashCents(
  tx: TenantClient,
  tenantId: string,
  options: { inTransaction: boolean },
): Promise<number | null> {
  const sum = async (): Promise<number> => {
    const result = await tx.driverCashCustody.aggregate({
      where: { tenantId, status: 'IN_HANDS' },
      _sum: { amountCents: true },
    });
    return result._sum.amountCents ?? 0;
  };
  if (!options.inTransaction) {
    try {
      return await sum();
    } catch {
      return null;
    }
  }
  try {
    await tx.$executeRaw`SAVEPOINT pending_driver_cash`;
  } catch {
    return null;
  }
  try {
    const cents = await sum();
    await tx.$executeRaw`RELEASE SAVEPOINT pending_driver_cash`;
    return cents;
  } catch {
    try {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT pending_driver_cash`;
    } catch {
      // The transaction cannot be repaired; its own COMMIT reports that.
    }
    return null;
  }
}
