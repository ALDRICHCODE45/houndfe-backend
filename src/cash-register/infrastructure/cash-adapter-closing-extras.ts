/**
 * audit-fixes CAJA-08 / CAJA-11 — additive lists frozen into the cut.
 *
 *   - `declarationNoteHistory`: EVERY declaration revision that carries a
 *     note (the original explanation and each later annotation), oldest
 *     first, with author id/name and time. The legacy `declarationNotes` key
 *     keeps the latest note only, for old readers.
 *   - `sales`: one line per sale with cash-session movements, by first
 *     movement time: payments (every method), change given, refunds settled
 *     and the net effect on the physical cash drawer. A customer
 *     collection's change cannot be attributed to one sale and is not listed
 *     (it is still part of the expected cash, as before).
 *     smoke SMOKE-03: each line also freezes the sale's status at close time
 *     (`saleStatus`, so a cancelled sale is not read as a normal one) and
 *     the refund still owed to the customer (`pendingRefundCents`: Σ
 *     `amountCents − settledCents` over the sale's refunds). Informative
 *     only — the cash totals keep coming from the ledger movements.
 *   - `manualMovements`: the CASH_IN / CASH_OUT entries with reason, author
 *     and time.
 *   - `driverHandovers` (audit-decisions-r2 S9): the DRIVER_HANDOVER entries —
 *     driver cash received into the session — with the driver, the cashier
 *     who received it, expected (custody), declared and received cents.
 *
 * All values are plain JSON (ISO strings, integer cents) so the frozen
 * snapshot never points back to mutable rows.
 *
 * move-sale / T3 — a post-close correction (`afterClose`, booked after the
 * session was frozen) is never part of the cut: it is read beside it
 * (cash-adapter-post-close.ts), like the expected cash frozen at START_COUNT.
 */
import type { CashCount, CashMovement, SaleStatus } from '@prisma/client';
import type { TenantClient } from './cash-adapter-client';
import { resolveMovementSales } from './cash-adapter-sale-refs';
import { userNames } from './cash-adapter-storage';

export interface DeclarationNoteEntry {
  readonly revision: number;
  readonly notes: string;
  readonly actorUserId: string;
  readonly actorName: string | null;
  readonly createdAt: string;
}

export interface ClosingSaleLine {
  readonly saleId: string;
  readonly saleFolio: string | null;
  readonly paymentsCents: number;
  readonly changeCents: number;
  readonly refundsCents: number;
  readonly cashNetCents: number;
  readonly firstOccurredAt: string;
  /** SMOKE-03 — the sale status when the cut was frozen. */
  readonly saleStatus: SaleStatus;
  /** SMOKE-03 — refund still owed to the customer when the cut was frozen. */
  readonly pendingRefundCents: number;
  /**
   * move-sale / T2 — money of the sale moved OUT of this session (origin of
   * a move, SALE_MOVED_OUT) / INTO it (target, SALE_MOVED_IN), as positive
   * cents of every method; present only when non-zero. Their cash part is
   * already in `cashNetCents`.
   */
  readonly movedOutCents?: number;
  readonly movedInCents?: number;
}

export interface ClosingManualMovement {
  readonly movementId: string;
  readonly kind: 'CASH_IN' | 'CASH_OUT';
  readonly deltaCents: number;
  readonly reason: string | null;
  readonly actorUserId: string;
  readonly actorName: string | null;
  readonly occurredAt: string;
}

/** audit-decisions-r2 / T7 (S9) — driver cash received into the session. */
export interface ClosingDriverHandover {
  readonly movementId: string;
  readonly handoverId: string;
  readonly driverUserId: string | null;
  readonly driverName: string | null;
  readonly receivedByUserId: string;
  readonly receivedByName: string | null;
  readonly expectedCents: number | null;
  readonly declaredCents: number | null;
  readonly receivedCents: number;
  readonly occurredAt: string;
}

export interface ClosingExtras {
  readonly declarationNoteHistory: DeclarationNoteEntry[];
  readonly sales: ClosingSaleLine[];
  readonly manualMovements: ClosingManualMovement[];
  readonly driverHandovers: ClosingDriverHandover[];
}

function byTimeThenId<T extends { occurredAt: Date; id: string }>(
  left: T,
  right: T,
): number {
  return (
    left.occurredAt.getTime() - right.occurredAt.getTime() ||
    left.id.localeCompare(right.id)
  );
}

/**
 * SMOKE-03 — status and pending refund of the listed sales (two batched,
 * tenant-scoped reads). Every listed sale exists: its line was resolved
 * from the same tenant's `sales` rows.
 */
async function saleStates(
  tx: TenantClient,
  tenantId: string,
  saleIds: readonly string[],
): Promise<{
  status: Map<string, SaleStatus>;
  pending: Map<string, number>;
}> {
  if (saleIds.length === 0) {
    return { status: new Map(), pending: new Map() };
  }
  const sales = await tx.sale.findMany({
    where: { tenantId, id: { in: [...saleIds] } },
    select: { id: true, status: true },
  });
  const refunds = await tx.saleRefund.findMany({
    where: { tenantId, saleId: { in: [...saleIds] } },
    select: { saleId: true, amountCents: true, settledCents: true },
  });
  const pending = new Map<string, number>();
  for (const refund of refunds) {
    // bot-sale-cancel / T4 — a store credit payout has no sale (never matched
    // by the `saleId IN (…)` filter; the guard only narrows the type).
    if (refund.saleId === null) continue;
    const owed = Math.max(0, refund.amountCents - refund.settledCents);
    pending.set(refund.saleId, (pending.get(refund.saleId) ?? 0) + owed);
  }
  return {
    status: new Map(sales.map((sale) => [sale.id, sale.status])),
    pending,
  };
}

/**
 * move-sale / T4 (verify L22) — the status a cut line freezes is the one the
 * sale had as charged in THIS till. `MOVED` only when its move-out is part of
 * the cut (a normal SALE_MOVED_OUT row); a sale moved after the count started
 * left as a post-close correction (outside the cut), so here it is still the
 * sale that was charged (`CONFIRMED`). Other statuses are as read.
 */
export function statusAsCharged(
  status: SaleStatus,
  movedOutCentsInCut: number,
): SaleStatus {
  return status === 'MOVED' && movedOutCentsInCut === 0 ? 'CONFIRMED' : status;
}

export async function buildClosingExtras(
  tx: TenantClient,
  tenantId: string,
  sessionId: string,
): Promise<ClosingExtras> {
  const declarations: CashCount[] = await tx.cashCount.findMany({
    where: { tenantId, sessionId, kind: 'DECLARATION' },
    orderBy: { revision: 'asc' },
  });
  const noted = declarations.filter(
    (count): count is CashCount & { notes: string } =>
      typeof count.notes === 'string' && count.notes.trim().length > 0,
  );
  const movements: CashMovement[] = (
    await tx.cashMovement.findMany({ where: { tenantId, sessionId } })
  )
    .filter((movement) => movement.afterClose !== true)
    .sort(byTimeThenId);
  const manual = movements.filter(
    (movement) => movement.kind === 'CASH_IN' || movement.kind === 'CASH_OUT',
  );
  const driverMovements = movements.filter(
    (movement) => movement.kind === 'DRIVER_HANDOVER',
  );
  const driverHandovers =
    driverMovements.length === 0
      ? []
      : await tx.driverCashHandover.findMany({
          where: {
            tenantId,
            id: { in: driverMovements.map((movement) => movement.sourceId) },
          },
          select: {
            id: true,
            driverUserId: true,
            expectedCents: true,
            declaredCents: true,
          },
        });
  const handoverById = new Map(
    driverHandovers.map((handover) => [handover.id, handover]),
  );
  const names = await userNames(tx, [
    ...noted.map((count) => count.actorUserId),
    ...manual.map((movement) => movement.actorUserId),
    ...driverMovements.map((movement) => movement.actorUserId),
    ...driverHandovers.map((handover) => handover.driverUserId),
  ]);
  const nameOf = (userId: string): string | null => names.get(userId) ?? null;

  const refs = await resolveMovementSales(tx, tenantId, movements);
  const lines = new Map<
    string,
    {
      saleId: string;
      saleFolio: string | null;
      paymentsCents: number;
      changeCents: number;
      refundsCents: number;
      cashNetCents: number;
      firstOccurredAt: string;
      movedOutCents: number;
      movedInCents: number;
    }
  >();
  for (const movement of movements) {
    const ref = refs.get(movement.id);
    if (!ref || ref.saleId === null) {
      continue;
    }
    const line = lines.get(ref.saleId) ?? {
      saleId: ref.saleId,
      saleFolio: ref.saleFolio,
      paymentsCents: 0,
      changeCents: 0,
      refundsCents: 0,
      cashNetCents: 0,
      firstOccurredAt: movement.occurredAt.toISOString(),
      movedOutCents: 0,
      movedInCents: 0,
    };
    if (movement.kind === 'SALE_PAYMENT') {
      line.paymentsCents += movement.deltaCents;
    } else if (movement.kind === 'SALE_CHANGE') {
      line.changeCents += Math.abs(movement.deltaCents);
    } else if (movement.kind === 'REFUND_SETTLEMENT') {
      line.refundsCents += Math.abs(movement.deltaCents);
    } else if (movement.kind === 'SALE_MOVED_OUT') {
      line.movedOutCents += Math.abs(movement.deltaCents);
    } else if (movement.kind === 'SALE_MOVED_IN') {
      line.movedInCents += movement.deltaCents;
    }
    if (movement.method === 'CASH') {
      line.cashNetCents += movement.deltaCents;
    }
    lines.set(ref.saleId, line);
  }
  const state = await saleStates(tx, tenantId, [...lines.keys()]);

  return {
    declarationNoteHistory: noted.map((count) => ({
      revision: count.revision,
      notes: count.notes,
      actorUserId: count.actorUserId,
      actorName: nameOf(count.actorUserId),
      createdAt: count.createdAt.toISOString(),
    })),
    sales: [...lines.values()].map(
      ({ movedOutCents, movedInCents, ...line }) => ({
        ...line,
        saleStatus: statusAsCharged(
          state.status.get(line.saleId) ?? 'CONFIRMED',
          movedOutCents,
        ),
        pendingRefundCents: state.pending.get(line.saleId) ?? 0,
        ...(movedOutCents ? { movedOutCents } : {}),
        ...(movedInCents ? { movedInCents } : {}),
      }),
    ),
    manualMovements: manual.map((movement) => ({
      movementId: movement.id,
      kind: movement.kind as 'CASH_IN' | 'CASH_OUT',
      deltaCents: movement.deltaCents,
      reason: movement.reason,
      actorUserId: movement.actorUserId,
      actorName: nameOf(movement.actorUserId),
      occurredAt: movement.occurredAt.toISOString(),
    })),
    driverHandovers: driverMovements.map((movement) => {
      const handover = handoverById.get(movement.sourceId);
      return {
        movementId: movement.id,
        handoverId: movement.sourceId,
        driverUserId: handover?.driverUserId ?? null,
        driverName: handover ? nameOf(handover.driverUserId) : null,
        receivedByUserId: movement.actorUserId,
        receivedByName: nameOf(movement.actorUserId),
        expectedCents: handover?.expectedCents ?? null,
        declaredCents: handover?.declaredCents ?? null,
        receivedCents: movement.deltaCents,
        occurredAt: movement.occurredAt.toISOString(),
      };
    }),
  };
}
