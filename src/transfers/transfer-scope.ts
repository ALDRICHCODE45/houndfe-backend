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
 * Writes name the side allowed to make them (`asSource`; the destination side
 * arrives with T2's receive) and always repeat the tenant predicate, so a
 * third sucursal can neither read nor change a transfer: it gets NOT_FOUND.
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
  if (sideOf(row, tenantId) !== side)
    throw new TransferContractError(
      side === 'SOURCE' ? 'TRANSFER_NOT_SOURCE' : 'FORBIDDEN',
    );
  return row;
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
