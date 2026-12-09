/**
 * branch-transfers / T1 (S1) — the ONLY access path to `branch_transfers` and
 * `branch_transfer_lines`.
 *
 * A transfer row belongs to two tenants (source and destination), so the
 * models are deliberately NOT in TENANT_SCOPED_MODELS: the tenant-scoped
 * client injects nothing for them. Every read here filters explicitly by the
 * active tenant:
 *
 *   visible  = sourceTenantId = active
 *              OR (destTenantId = active AND sentAt IS NOT NULL)
 *
 * (the destination never sees a draft, nor a draft cancelled before sending).
 * Writes name the side allowed to make them (`asSource`, and `asDestination`
 * for T2's receipt) and always repeat the tenant predicate, so a third
 * sucursal can neither read nor change a transfer: it gets NOT_FOUND.
 * `transfer-scope.spec.ts` fails if any other file of the feature touches the
 * models directly.
 */
import { Prisma, type BranchTransferStatus } from '@prisma/client';
import { TransferContractError } from './transfer-contract';

type Tx = Prisma.TransactionClient;

export type TransferSide = 'SOURCE' | 'DESTINATION';

export const TRANSFER_INCLUDE = {
  lines: { orderBy: { position: 'asc' } },
} as const satisfies Prisma.BranchTransferInclude;

export type StoredTransfer = Prisma.BranchTransferGetPayload<{
  include: typeof TRANSFER_INCLUDE;
}>;

/** The row columns the commands decide on, read under the row lock. */
export interface LockedTransfer {
  id: string;
  sourceTenantId: string;
  destTenantId: string;
  status: BranchTransferStatus;
  version: number;
  folio: string;
  sentAt: Date | null;
}

/** Prisma predicate: rows the active tenant may see. */
export function visibleTo(tenantId: string): Prisma.BranchTransferWhereInput {
  return {
    OR: [
      { sourceTenantId: tenantId },
      { destTenantId: tenantId, sentAt: { not: null } },
    ],
  };
}

/** List predicate per `role` (doc 71 §3): sent | incoming | all. */
export function listedTo(
  tenantId: string,
  role: 'sent' | 'incoming' | 'all',
): Prisma.BranchTransferWhereInput {
  if (role === 'sent') return { sourceTenantId: tenantId };
  if (role === 'incoming')
    return { destTenantId: tenantId, sentAt: { not: null } };
  return visibleTo(tenantId);
}

export function sideOf(
  row: Pick<LockedTransfer, 'sourceTenantId' | 'destTenantId'>,
  tenantId: string,
): TransferSide {
  return row.sourceTenantId === tenantId ? 'SOURCE' : 'DESTINATION';
}

/**
 * Locks the transfer row FOR UPDATE when the active tenant may see it (else
 * NOT_FOUND, also for a third sucursal), then requires `side`
 * (TRANSFER_NOT_SOURCE for the destination on a source-only command).
 */
export async function lockTransfer(
  tx: Tx,
  tenantId: string,
  id: string,
  side: TransferSide,
): Promise<LockedTransfer> {
  const rows = await tx.$queryRaw<LockedTransfer[]>(Prisma.sql`
    SELECT t."id", t."sourceTenantId", t."destTenantId", t."status",
           t."version", t."folio", t."sentAt"
    FROM "branch_transfers" t
    WHERE t."id" = ${id}
      AND (t."sourceTenantId" = ${tenantId}
        OR (t."destTenantId" = ${tenantId} AND t."sentAt" IS NOT NULL))
    FOR UPDATE OF t`);
  const row = rows[0];
  if (!row) throw new TransferContractError('NOT_FOUND');
  requireSide(row, tenantId, side);
  return row;
}

/** TRANSFER_NOT_SOURCE / TRANSFER_NOT_DESTINATION when the viewer is the other side. */
export function requireSide(
  row: Pick<LockedTransfer, 'sourceTenantId' | 'destTenantId'>,
  tenantId: string,
  side: TransferSide,
): void {
  if (sideOf(row, tenantId) !== side)
    throw new TransferContractError(
      side === 'SOURCE' ? 'TRANSFER_NOT_SOURCE' : 'TRANSFER_NOT_DESTINATION',
    );
}

export async function findTransfer(
  tx: Tx,
  tenantId: string,
  id: string,
): Promise<StoredTransfer | null> {
  return tx.branchTransfer.findFirst({
    where: { AND: [{ id }, visibleTo(tenantId)] },
    include: TRANSFER_INCLUDE,
  });
}

export async function listTransfers(
  tx: Tx,
  tenantId: string,
  filter: {
    role: 'sent' | 'incoming' | 'all';
    status?: BranchTransferStatus;
    /** true = SENT before `staleBefore`; false = anything else. */
    stale?: boolean;
    staleBefore: Date;
    skip: number;
    take: number;
  },
): Promise<{ rows: StoredTransfer[]; total: number }> {
  const staleWhere: Prisma.BranchTransferWhereInput = {
    status: 'SENT',
    sentAt: { lt: filter.staleBefore },
  };
  const where: Prisma.BranchTransferWhereInput = {
    AND: [
      listedTo(tenantId, filter.role),
      ...(filter.status ? [{ status: filter.status }] : []),
      ...(filter.stale === true ? [staleWhere] : []),
      ...(filter.stale === false ? [{ NOT: staleWhere }] : []),
    ],
  };
  const [total, rows] = await Promise.all([
    tx.branchTransfer.count({ where }),
    tx.branchTransfer.findMany({
      where,
      include: TRANSFER_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: filter.skip,
      take: filter.take,
    }),
  ]);
  return { rows, total };
}

/**
 * Read gaps (doc 71 §3.4) — the viewer's tabs, independent of the page
 * filters: `sent` = everything it sends (drafts included, `role=sent`),
 * `incoming` = only what is SENT to it and pending receipt (owner L3: the
 * total of `role=incoming&status=SENT`; received, received with differences
 * and cancelled transfers do not count), `stale` = transfers
 * it sees in either role that are SENT since before `staleBefore` (the
 * viewer's own `staleDays`), i.e. the total of `role=all&stale=true`.
 */
export async function countTransfers(
  tx: Tx,
  tenantId: string,
  staleBefore: Date,
): Promise<{ sent: number; incoming: number; stale: number }> {
  const [sent, incoming, stale] = await Promise.all([
    tx.branchTransfer.count({ where: listedTo(tenantId, 'sent') }),
    tx.branchTransfer.count({
      where: { AND: [listedTo(tenantId, 'incoming'), { status: 'SENT' }] },
    }),
    tx.branchTransfer.count({
      where: {
        AND: [
          visibleTo(tenantId),
          { status: 'SENT', sentAt: { lt: staleBefore } },
        ],
      },
    }),
  ]);
  return { sent, incoming, stale };
}

/**
 * Read gaps (doc 71 §10.1) — folios of the given transfers that the viewer
 * may see (`visibleTo`); any other id is simply absent from the map.
 */
export async function visibleFolios(
  tx: Tx,
  tenantId: string,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await tx.branchTransfer.findMany({
    where: { AND: [{ id: { in: [...new Set(ids)] } }, visibleTo(tenantId)] },
    select: { id: true, folio: true },
  });
  return new Map(rows.map((row) => [row.id, row.folio]));
}

/** Folio clash check of the settings PUT: the source's own folios only. */
export async function sourceFolioInUse(
  tx: Tx,
  tenantId: string,
  prefix: string,
  fromNumber: number,
): Promise<boolean> {
  // The prefix is [A-Za-z0-9-] only, so it is safe inside LIKE.
  const start = prefix.length + 1;
  const clash = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT t."id" FROM "branch_transfers" t
    WHERE t."sourceTenantId" = ${tenantId}
      AND t."folio" LIKE ${`${prefix}%`}
      AND substring(t."folio" FROM ${start}::int) ~ '^[1-9][0-9]*$'
      AND substring(t."folio" FROM ${start}::int)::numeric >= ${fromNumber}
    LIMIT 1`);
  return clash.length > 0;
}

export interface TransferLineData {
  id: string;
  position: number;
  sourceProductId: string;
  sourceVariantId: string | null;
  productName: string;
  variantName: string | null;
  sku: string | null;
  unitSnapshot: Prisma.BranchTransferLineUncheckedCreateInput['unitSnapshot'];
  quantity: number;
  /** bulk-selling / T3: 1000 = quantity / requested lots in grams. */
  quantityScale: number;
  requestedLots: Prisma.InputJsonValue | null;
}

/** Source-side writes: the source tenant is forced from the session. */
export const asSource = {
  async create(
    tx: Tx,
    tenantId: string,
    data: Omit<Prisma.BranchTransferUncheckedCreateInput, 'sourceTenantId'>,
    lines: TransferLineData[],
  ): Promise<void> {
    try {
      await tx.branchTransfer.create({
        data: { ...data, sourceTenantId: tenantId },
        select: { id: true },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      )
        throw new TransferContractError('FOLIO_NUMBER_IN_USE');
      throw error;
    }
    await createLines(tx, data.id as string, lines);
  },

  /** CAS on version under the row lock; bumps it. */
  async update(
    tx: Tx,
    tenantId: string,
    row: LockedTransfer,
    data: Prisma.BranchTransferUncheckedUpdateManyInput,
  ): Promise<void> {
    const changed = await tx.branchTransfer.updateMany({
      where: { id: row.id, sourceTenantId: tenantId, version: row.version },
      data: { ...data, version: { increment: 1 } },
    });
    if (changed.count !== 1)
      throw new TransferContractError('VERSION_CONFLICT');
  },

  async replaceLines(
    tx: Tx,
    tenantId: string,
    row: LockedTransfer,
    lines: TransferLineData[],
  ): Promise<void> {
    if (row.sourceTenantId !== tenantId)
      throw new TransferContractError('TRANSFER_NOT_SOURCE');
    await tx.branchTransferLine.deleteMany({
      where: { transferId: row.id, transfer: { sourceTenantId: tenantId } },
    });
    await createLines(tx, row.id, lines);
  },

  /** Freezes what left the source on send, line by line. */
  async freezeLine(
    tx: Tx,
    tenantId: string,
    row: LockedTransfer,
    line: {
      id: string;
      productName: string;
      variantName: string | null;
      sku: string | null;
      snapshot: Prisma.InputJsonObject;
    },
  ): Promise<void> {
    const changed = await tx.branchTransferLine.updateMany({
      where: {
        id: line.id,
        transferId: row.id,
        transfer: { sourceTenantId: tenantId },
      },
      data: {
        productName: line.productName,
        variantName: line.variantName,
        sku: line.sku,
        snapshot: line.snapshot,
      },
    });
    if (changed.count !== 1) throw new TransferContractError('INTERNAL_ERROR');
  },

  /** T2 (S6): the source settles a line received short (audit columns). */
  async resolveLine(
    tx: Tx,
    tenantId: string,
    row: LockedTransfer,
    line: {
      id: string;
      resolution: 'RETURN_TO_SOURCE' | 'WRITE_OFF';
      reason: string;
      at: Date;
      actorId: string;
      actorName: string;
    },
  ): Promise<void> {
    const changed = await tx.branchTransferLine.updateMany({
      where: {
        id: line.id,
        transferId: row.id,
        shortageResolution: null,
        transfer: { sourceTenantId: tenantId },
      },
      data: {
        shortageResolution: line.resolution,
        shortageReason: line.reason,
        shortageResolvedAt: line.at,
        shortageResolvedByActorId: line.actorId,
        shortageResolvedByDisplayName: line.actorName,
      },
    });
    if (changed.count !== 1)
      throw new TransferContractError('TRANSFER_NO_SHORTAGE');
  },

  async delete(tx: Tx, tenantId: string, row: LockedTransfer): Promise<void> {
    const removed = await tx.branchTransfer.deleteMany({
      where: {
        id: row.id,
        sourceTenantId: tenantId,
        version: row.version,
        status: 'DRAFT',
      },
    });
    if (removed.count !== 1)
      throw new TransferContractError('VERSION_CONFLICT');
  },
};

/**
 * Destination-side writes (T2 receipt): the destination tenant is forced
 * from the session and only a SENT transfer (sentAt set) is reachable.
 */
export const asDestination = {
  /** Records where one line's units went and how many arrived. */
  async receiveLine(
    tx: Tx,
    tenantId: string,
    row: LockedTransfer,
    line: {
      id: string;
      /** Zero receive: null on a line that arrived with 0 units. */
      destinationProductId: string | null;
      destinationVariantId: string | null;
      /** Read gaps: destination names frozen at receive. */
      destinationProductName: string | null;
      destinationVariantName: string | null;
      receivedQuantity: number;
      surplusNote: string | null;
      warnings: string[];
    },
  ): Promise<void> {
    const changed = await tx.branchTransferLine.updateMany({
      where: {
        id: line.id,
        transferId: row.id,
        receivedQuantity: null,
        transfer: { destTenantId: tenantId, sentAt: { not: null } },
      },
      data: {
        destinationProductId: line.destinationProductId,
        destinationVariantId: line.destinationVariantId,
        destinationProductName: line.destinationProductName,
        destinationVariantName: line.destinationVariantName,
        receivedQuantity: line.receivedQuantity,
        surplusNote: line.surplusNote,
        receiveWarnings: line.warnings,
      },
    });
    if (changed.count !== 1) throw new TransferContractError('INTERNAL_ERROR');
  },

  /** CAS on version under the row lock; bumps it. */
  async update(
    tx: Tx,
    tenantId: string,
    row: LockedTransfer,
    data: Prisma.BranchTransferUncheckedUpdateManyInput,
  ): Promise<void> {
    const changed = await tx.branchTransfer.updateMany({
      where: {
        id: row.id,
        destTenantId: tenantId,
        sentAt: { not: null },
        version: row.version,
      },
      data: { ...data, version: { increment: 1 } },
    });
    if (changed.count !== 1)
      throw new TransferContractError('VERSION_CONFLICT');
  },
};

async function createLines(
  tx: Tx,
  transferId: string,
  lines: TransferLineData[],
): Promise<void> {
  if (!lines.length) return;
  await tx.branchTransferLine.createMany({
    data: lines.map((line) => ({
      ...line,
      transferId,
      requestedLots: line.requestedLots ?? Prisma.DbNull,
    })),
  });
}

/**
 * bulk-selling / T1 (doc 73 §3.4, TRANSFERS_IN_PROGRESS) — transfers whose
 * quantities are still in flight for `productId` of `tenantId`: as the
 * source, DRAFT / SENT ones and received ones with an unresolved shortage;
 * as the destination, SENT ones whose line is linked to this product. Lives
 * here because these rows are shared by two tenants (single access path).
 */
export async function countTransfersInProgress(
  client: Pick<Prisma.TransactionClient, '$queryRaw'>,
  tenantId: string,
  productId: string,
): Promise<number> {
  const rows = await client.$queryRaw<Array<{ count: number }>>(Prisma.sql`
    SELECT count(DISTINCT t."id")::int AS "count"
      FROM "branch_transfers" t
      JOIN "branch_transfer_lines" l ON l."transferId" = t."id"
     WHERE (t."sourceTenantId" = ${tenantId}
            AND l."sourceProductId" = ${productId}
            AND (t."status" IN ('DRAFT', 'SENT')
                 OR (t."status" = 'RECEIVED_WITH_DIFFERENCES'
                     AND l."shortageResolution" IS NULL
                     AND COALESCE(l."receivedQuantity", 0) < l."quantity")))
        OR (t."destTenantId" = ${tenantId}
            AND t."status" = 'SENT'
            AND EXISTS (
              SELECT 1 FROM "branch_transfer_product_links" k
               WHERE k."tenantId" = ${tenantId}
                 AND k."sourceTenantId" = t."sourceTenantId"
                 AND k."sourceProductId" = l."sourceProductId"
                 AND k."destProductId" = ${productId}))`);
  return rows[0]?.count ?? 0;
}
