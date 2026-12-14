/**
 * move-sale / T3 (doc 79 §6, §7) — the post-close corrections of a frozen or
 * closed cash session, read BESIDE its cut (never written into it).
 *
 * A sale moved to another branch after its till was counted / closed leaves
 * that till as `SALE_MOVED_OUT` rows with `afterClose = true` (one per
 * payment, cash-adapter-ledger.ts). The closing snapshot (expected, declared,
 * verified, differences, folio, lines) stays exactly as stored; the reads add:
 *
 *   - `postCloseCorrections`: one row per correction, oldest first — the
 *     origin sale (id + folio), the target branch and the new folio there,
 *     the method / channel, the amount, who, when and the reason;
 *   - `differenceWithCorrections` (closing read only): the closing difference
 *     (declared − expected) adjusted by the corrections, cash and per channel,
 *     flagged `informative: true` — the official difference never changes.
 *
 * Every read is tenant-scoped on this branch's rows; the target branch name
 * and folio come from this branch's own `sale_moves` record (the same data
 * the sale's «Movida a …» trail shows, doc 79 §7), one batched query.
 * Nothing unresolvable is guessed: it reads `null`.
 */
import type { CashMovement } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { isCashMethodValue, type CashMethod } from '../domain';
import type { TenantClient } from './cash-adapter-client';
import {
  resolveMovementSales,
  type MovementSaleRef,
} from './cash-adapter-sale-refs';
import { userNames } from './cash-adapter-storage';
import { asCashMethod } from './cash-adapter-values';

/** Where the corrected sale went (doc 79 §7 `movedTo`, without the id). */
export interface PostCloseCorrectionTarget {
  readonly tenantId: string;
  readonly branchName: string | null;
  readonly saleFolio: string | null;
}

/** One post-close correction row (doc 79 §7). */
export interface PostCloseCorrection {
  readonly movementId: string;
  readonly kind: 'SALE_MOVED_OUT';
  /** The sale of THIS branch that was moved (now MOVED). */
  readonly saleId: string | null;
  readonly saleFolio: string | null;
  readonly target: PostCloseCorrectionTarget | null;
  readonly method: CashMethod;
  readonly channelKey: string;
  readonly channelLabel: string;
  /** Positive: what left the till. */
  readonly amountCents: number;
  /** As booked (negative). */
  readonly deltaCents: number;
  readonly by: { readonly userId: string; readonly name: string | null };
  /** ISO instant the correction was booked (the move). */
  readonly at: string;
  readonly reason: string | null;
}

export interface DifferenceWithCorrectionsChannel {
  readonly channelKey: string;
  readonly channelLabel: string;
  readonly method: CashMethod;
  /** declared − expected, as closed (0 for a channel the cut never had). */
  readonly differenceCents: number;
  /** Σ of the corrections on this channel (negative). */
  readonly correctionsCents: number;
  /** differenceCents − correctionsCents. */
  readonly differenceWithCorrectionsCents: number;
}

/** The informative «diferencia con correcciones» (doc 79 §6). */
export interface DifferenceWithCorrections {
  readonly informative: true;
  /** The cut's expected cash, as closed. */
  readonly expectedCashCents: number;
  /** Σ of the cash corrections (negative). */
  readonly correctionsCashCents: number;
  readonly expectedCashWithCorrectionsCents: number;
  /** declared − expected cash, as closed. */
  readonly differenceCents: number;
  readonly differenceWithCorrectionsCents: number;
  readonly channels: readonly DifferenceWithCorrectionsChannel[];
}

type CorrectionRow = Pick<
  CashMovement,
  | 'id'
  | 'kind'
  | 'deltaCents'
  | 'method'
  | 'channelKey'
  | 'channelLabel'
  | 'sourceType'
  | 'sourceId'
  | 'actorUserId'
  | 'reason'
  | 'occurredAt'
  | 'afterClose'
>;

function byTimeThenId(left: CorrectionRow, right: CorrectionRow): number {
  return (
    left.occurredAt.getTime() - right.occurredAt.getTime() ||
    left.id.localeCompare(right.id)
  );
}

/** Pure: the correction rows of `movements` (afterClose only), oldest first. */
export function buildPostCloseCorrections(
  movements: readonly CorrectionRow[],
  sales: ReadonlyMap<string, MovementSaleRef>,
  targets: ReadonlyMap<string, PostCloseCorrectionTarget>,
  names: ReadonlyMap<string, string>,
): PostCloseCorrection[] {
  return movements
    .filter(
      (movement) =>
        movement.afterClose === true && movement.kind === 'SALE_MOVED_OUT',
    )
    .sort(byTimeThenId)
    .map((movement) => {
      const sale = sales.get(movement.id);
      const saleId = sale?.saleId ?? null;
      return {
        movementId: movement.id,
        kind: 'SALE_MOVED_OUT' as const,
        saleId,
        saleFolio: sale?.saleFolio ?? null,
        target: saleId === null ? null : (targets.get(saleId) ?? null),
        method: asCashMethod(movement.method),
        channelKey: movement.channelKey,
        channelLabel: movement.channelLabel,
        amountCents: Math.abs(movement.deltaCents),
        deltaCents: movement.deltaCents,
        by: {
          userId: movement.actorUserId,
          name: names.get(movement.actorUserId) ?? null,
        },
        at: movement.occurredAt.toISOString(),
        reason: movement.reason,
      };
    });
}

const isInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value);

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/**
 * Pure: the closing difference adjusted by the corrections. `null` without
 * corrections, or when the snapshot does not carry the amounts (never
 * guessed). Each channel of the cut keeps its order; a correction on a
 * channel the cut never had (nothing expected nor declared there) appends it.
 */
export function differenceWithCorrections(
  snapshot: unknown,
  corrections: readonly PostCloseCorrection[],
): DifferenceWithCorrections | null {
  const cut = record(snapshot);
  if (corrections.length === 0 || !cut) return null;
  const { expectedCents, declaredCents } = cut;
  if (!isInt(expectedCents) || !isInt(declaredCents)) return null;
  const channels: DifferenceWithCorrectionsChannel[] = [];
  const byKey = new Map<string, number>();
  for (const correction of corrections)
    byKey.set(
      correction.channelKey,
      (byKey.get(correction.channelKey) ?? 0) + correction.deltaCents,
    );
  const seen = new Set<string>();
  for (const raw of Array.isArray(cut.channels) ? cut.channels : []) {
    const channel = record(raw);
    if (
      !channel ||
      typeof channel.channelKey !== 'string' ||
      typeof channel.channelLabel !== 'string' ||
      !isCashMethodValue(channel.method) ||
      !isInt(channel.differenceCents)
    )
      return null;
    const correctionsCents = byKey.get(channel.channelKey) ?? 0;
    seen.add(channel.channelKey);
    channels.push({
      channelKey: channel.channelKey,
      channelLabel: channel.channelLabel,
      method: channel.method,
      differenceCents: channel.differenceCents,
      correctionsCents,
      differenceWithCorrectionsCents:
        channel.differenceCents - correctionsCents,
    });
  }
  for (const correction of corrections) {
    if (seen.has(correction.channelKey)) continue;
    seen.add(correction.channelKey);
    const correctionsCents = byKey.get(correction.channelKey) ?? 0;
    channels.push({
      channelKey: correction.channelKey,
      channelLabel: correction.channelLabel,
      method: correction.method,
      differenceCents: 0,
      correctionsCents,
      differenceWithCorrectionsCents: -correctionsCents,
    });
  }
  const correctionsCashCents = corrections
    .filter((correction) => correction.method === 'CASH')
    .reduce((total, correction) => total + correction.deltaCents, 0);
  const differenceCents = declaredCents - expectedCents;
  return {
    informative: true,
    expectedCashCents: expectedCents,
    correctionsCashCents,
    expectedCashWithCorrectionsCents: expectedCents + correctionsCashCents,
    differenceCents,
    differenceWithCorrectionsCents: differenceCents - correctionsCashCents,
    channels,
  };
}

/**
 * The target of each moved sale of this branch (origin side of its
 * `sale_moves` row): branch name and the new folio there. One query.
 */
async function moveTargets(
  tx: TenantClient,
  tenantId: string,
  saleIds: readonly string[],
): Promise<Map<string, PostCloseCorrectionTarget>> {
  if (saleIds.length === 0) return new Map();
  const rows = await tx.$queryRaw<
    Array<{
      saleId: string;
      tenantId: string;
      branchName: string | null;
      saleFolio: string | null;
    }>
  >(Prisma.sql`
    SELECT m."originSaleId" AS "saleId", m."targetTenantId" AS "tenantId",
           t."name" AS "branchName", s."folio" AS "saleFolio"
      FROM "sale_moves" m
      LEFT JOIN "tenants" t ON t."id" = m."targetTenantId"
      LEFT JOIN "sales" s
        ON s."id" = m."targetSaleId" AND s."tenantId" = m."targetTenantId"
     WHERE m."originTenantId" = ${tenantId}
       AND m."originSaleId" = ANY(${[...saleIds]}::text[])`);
  return new Map(
    rows.map((row) => [
      row.saleId,
      {
        tenantId: row.tenantId,
        branchName: row.branchName,
        saleFolio: row.saleFolio,
      },
    ]),
  );
}

/** The post-close corrections of one session of `tenantId` (oldest first). */
export async function loadPostCloseCorrections(
  tx: TenantClient,
  tenantId: string,
  sessionId: string,
): Promise<PostCloseCorrection[]> {
  const movements = await tx.cashMovement.findMany({
    where: { tenantId, sessionId, afterClose: true },
    orderBy: { occurredAt: 'asc' },
  });
  if (movements.length === 0) return [];
  const sales = await resolveMovementSales(tx, tenantId, movements);
  const saleIds = [
    ...new Set(
      [...sales.values()]
        .map((ref) => ref.saleId)
        .filter((id): id is string => id !== null),
    ),
  ];
  const targets = await moveTargets(tx, tenantId, saleIds);
  const names = await userNames(
    tx,
    movements.map((movement) => movement.actorUserId),
  );
  return buildPostCloseCorrections(movements, sales, targets, names);
}
