import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { ClsService } from 'nestjs-cls';
import type {
  AppActions,
  AppSubjects,
} from '../auth/authorization/domain/permission';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { requireTransferAuthority } from './transfer-authority';
import {
  parseTransferId,
  parseTransferListQuery,
  TransferContractError,
  type BranchDirectoryEntry,
  type ReceivePreview,
  type Transfer,
  type TransferPage,
  type TransferSettings,
} from './transfer-contract';
import { buildTransferSettings, staleBefore } from './transfer-response';
import { TransferReceiver } from './transfer-receive';
import { countTransfers, findTransfer, listTransfers } from './transfer-scope';
import { presentTransfers, viewerStaleDays } from './transfer-view';

type Tx = Prisma.TransactionClient;

/**
 * Branch transfer reads (doc 71 §3). Current authority is checked inside the
 * read transaction (receiving precedent); business rows take no locks and
 * nothing is written (a sucursal without settings reads the defaults).
 * Transfer rows only through transfer-scope.ts (S1).
 */
@Injectable()
export class TransferQueries {
  /** Business calendar day for lot expiry (send precedent). */
  private readonly businessTimezone: string;

  constructor(
    private readonly db: TenantPrismaService,
    private readonly cls: ClsService<TenantClsStore>,
    private readonly receiver: TransferReceiver,
    config: ConfigService,
  ) {
    this.businessTimezone = config.get<string>(
      'PROMOTIONS_BUSINESS_TIMEZONE',
      'America/Mexico_City',
    );
  }

  /**
   * T2 — doc 71 §10.1: per line, the destination product proposed (link →
   * barcode → SKU → copy). DESTINATION only, SENT only; writes nothing.
   */
  receivePreview(rawId: unknown): Promise<ReceivePreview> {
    return this.sanitized(() => {
      const id = parseTransferId(rawId);
      return this.read(
        [['receive', 'BranchTransfer']],
        async (tx, tenantId) => {
          const settings = await tx.branchTransferSettings.findFirst({
            where: { tenantId },
            select: { copyPolicy: true },
          });
          return this.receiver.preview(
            tx,
            tenantId,
            id,
            settings?.copyPolicy ?? 'ASK',
          );
        },
      );
    });
  }

  /**
   * Newest first; `role` sent | incoming | all (default), `status`, `stale`
   * (SENT for longer than the session branch `staleDays`). Items are the
   * detail wire object. Read gaps: the page also carries the viewer's
   * `staleDays` (no settings grant needed) and its tab `counts`, which
   * ignore the filters (definitions in `countTransfers`).
   */
  listTransfers(rawQuery: unknown): Promise<TransferPage> {
    return this.sanitized(() => {
      const query = parseTransferListQuery(rawQuery);
      return this.read([['read', 'BranchTransfer']], async (tx, tenantId) => {
        const now = new Date();
        const staleDays = await viewerStaleDays(tx, tenantId);
        const before = staleBefore(now, staleDays);
        const [{ rows, total }, counts] = await Promise.all([
          listTransfers(tx, tenantId, {
            role: query.role,
            status: query.status,
            stale: query.stale,
            staleBefore: before,
            skip: (query.page - 1) * query.limit,
            take: query.limit,
          }),
          countTransfers(tx, tenantId, before),
        ]);
        return {
          items: await presentTransfers(
            tx,
            tenantId,
            rows,
            now,
            this.businessTimezone,
          ),
          total,
          page: query.page,
          limit: query.limit,
          staleDays,
          counts,
        };
      });
    });
  }

  getTransfer(rawId: unknown): Promise<Transfer> {
    return this.sanitized(() => {
      const id = parseTransferId(rawId);
      return this.read([['read', 'BranchTransfer']], async (tx, tenantId) => {
        const row = await findTransfer(tx, tenantId, id);
        if (!row) throw new TransferContractError('NOT_FOUND');
        const [body] = await presentTransfers(
          tx,
          tenantId,
          [row],
          new Date(),
          this.businessTimezone,
        );
        return body;
      });
    });
  }

  /**
   * S9 — the install's other ACTIVE sucursales (one company per install, no
   * Organization model), never the session's one. Destinations only: id,
   * name and slug.
   */
  listBranches(): Promise<{ items: BranchDirectoryEntry[] }> {
    return this.sanitized(() =>
      this.read([['read', 'BranchTransfer']], async (tx, tenantId) => ({
        items: await tx.tenant.findMany({
          where: { isActive: true, id: { not: tenantId } },
          select: { id: true, name: true, slug: true },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        }),
      })),
    );
  }

  getSettings(): Promise<TransferSettings> {
    return this.sanitized(() =>
      this.read([['read', 'BranchTransferSettings']], async (tx, tenantId) =>
        buildTransferSettings(
          await tx.branchTransferSettings.findFirst({ where: { tenantId } }),
        ),
      ),
    );
  }

  private async sanitized<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof TransferContractError) throw error;
      throw new TransferContractError('INTERNAL_ERROR');
    }
  }

  private async read<T>(
    grants: ReadonlyArray<[AppActions, AppSubjects]>,
    work: (tx: Tx, tenantId: string) => Promise<T>,
  ): Promise<T> {
    const actorId = this.cls.get('userId');
    if (typeof actorId !== 'string' || !actorId.trim())
      throw new TransferContractError('UNAUTHORIZED');
    const tenantId = this.cls.get('tenantId');
    if (
      typeof tenantId !== 'string' ||
      !tenantId.trim() ||
      this.db.getTenantId() !== tenantId
    )
      throw new TransferContractError('FORBIDDEN');
    if (this.db.isInTransaction())
      throw new TransferContractError('INTERNAL_ERROR');
    return this.db.runInTransaction(async () => {
      // SAFETY: own runInTransaction supplies the ambient Prisma transaction.
      const tx = this.db.getClient() as unknown as Tx;
      const tenants = await tx.$queryRaw<
        { id: string; isActive: boolean }[]
      >(Prisma.sql`
        SELECT t."id", t."isActive" FROM "tenants" t
        WHERE t."id" = ${tenantId} FOR SHARE OF t`);
      if (tenants[0]?.id !== tenantId || tenants[0].isActive !== true)
        throw new TransferContractError('FORBIDDEN');
      await requireTransferAuthority(tx, { actorId, tenantId }, grants);
      return work(tx, tenantId);
    }, Prisma.TransactionIsolationLevel.ReadCommitted);
  }
}
