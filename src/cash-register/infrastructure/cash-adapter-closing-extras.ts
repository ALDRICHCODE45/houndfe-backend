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
 *   - `manualMovements`: the CASH_IN / CASH_OUT entries with reason, author
 *     and time.
 *
 * All values are plain JSON (ISO strings, integer cents) so the frozen
 * snapshot never points back to mutable rows.
 */
import type { CashCount, CashMovement } from '@prisma/client';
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

export interface ClosingExtras {
  readonly declarationNoteHistory: DeclarationNoteEntry[];
  readonly sales: ClosingSaleLine[];
  readonly manualMovements: ClosingManualMovement[];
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
  ).sort(byTimeThenId);
  const manual = movements.filter(
    (movement) => movement.kind === 'CASH_IN' || movement.kind === 'CASH_OUT',
  );
  const names = await userNames(tx, [
    ...noted.map((count) => count.actorUserId),
    ...manual.map((movement) => movement.actorUserId),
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
    };
    if (movement.kind === 'SALE_PAYMENT') {
      line.paymentsCents += movement.deltaCents;
    } else if (movement.kind === 'SALE_CHANGE') {
      line.changeCents += Math.abs(movement.deltaCents);
    } else if (movement.kind === 'REFUND_SETTLEMENT') {
      line.refundsCents += Math.abs(movement.deltaCents);
    }
    if (movement.method === 'CASH') {
      line.cashNetCents += movement.deltaCents;
    }
    lines.set(ref.saleId, line);
  }

  return {
    declarationNoteHistory: noted.map((count) => ({
      revision: count.revision,
      notes: count.notes,
      actorUserId: count.actorUserId,
      actorName: nameOf(count.actorUserId),
      createdAt: count.createdAt.toISOString(),
    })),
    sales: [...lines.values()],
    manualMovements: manual.map((movement) => ({
      movementId: movement.id,
      kind: movement.kind as 'CASH_IN' | 'CASH_OUT',
      deltaCents: movement.deltaCents,
      reason: movement.reason,
      actorUserId: movement.actorUserId,
      actorName: nameOf(movement.actorUserId),
      occurredAt: movement.occurredAt.toISOString(),
    })),
  };
}
