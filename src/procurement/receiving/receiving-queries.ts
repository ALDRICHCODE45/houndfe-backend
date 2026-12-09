import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { ClsService } from 'nestjs-cls';
import type {
  AppActions,
  AppSubjects,
} from '../../auth/authorization/domain/permission';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { requireReceivingAuthority } from './receiving-authority';
import {
  parseGoodsReceiptListQuery,
  parseReceivingId,
  ReceivingContractError,
  type GoodsReceipt,
  type GoodsReceiptPage,
  type ReceivingSettings,
} from './receiving-contract';
import {
  buildGoodsReceipt,
  buildReceivingSettings,
  RECEIPT_INCLUDE,
} from './receiving-response';

type Tx = Prisma.TransactionClient;

/**
 * Receiving reads (doc 69 §3). Current authority is checked inside the read
 * transaction (PO/supplier query precedent); business rows take no locks and
 * nothing is written (a sucursal without settings reads the defaults).
 */
@Injectable()
export class ReceivingQueries {
  private readonly businessTimezone: string;

  constructor(
    private readonly db: TenantPrismaService,
    private readonly cls: ClsService<TenantClsStore>,
    config: ConfigService,
  ) {
    this.businessTimezone = config.get<string>(
      'PROMOTIONS_BUSINESS_TIMEZONE',
      'America/Mexico_City',
    );
  }

  /**
   * Doc 69 §3: page-numbered list, newest receipt first. `from`/`to` are
   * business days (sucursal timezone) on `receivedAt`, inclusive. Items are
   * the same wire object as the detail.
   */
  listReceipts(rawQuery: unknown): Promise<GoodsReceiptPage> {
    return this.sanitized(() => {
      const query = parseGoodsReceiptListQuery(rawQuery);
      return this.read(
        [['read', 'ProcurementGoodsReceipt']],
        async (tx, tenantId) => {
          const day = Prisma.sql`(r."receivedAt" AT TIME ZONE 'UTC' AT TIME ZONE ${this.businessTimezone})::date`;
          const where = Prisma.join(
            [
              Prisma.sql`r."tenantId" = ${tenantId}`,
              ...(query.supplierId
                ? [Prisma.sql`r."supplierId" = ${query.supplierId}`]
                : []),
              ...(query.orderId
                ? [Prisma.sql`r."orderId" = ${query.orderId}`]
                : []),
              ...(query.paymentStatus
                ? [
                    Prisma.sql`r."paymentStatus" = ${query.paymentStatus}::"ProcurementGoodsReceiptPaymentStatus"`,
                  ]
                : []),
              ...(query.status
                ? [
                    Prisma.sql`r."status" = ${query.status}::"ProcurementGoodsReceiptStatus"`,
                  ]
                : []),
              ...(query.from
                ? [Prisma.sql`${day} >= ${query.from}::date`]
                : []),
              ...(query.to ? [Prisma.sql`${day} <= ${query.to}::date`] : []),
            ],
            ' AND ',
          );
          const [counted, ids] = await Promise.all([
            tx.$queryRaw<{ total: bigint }[]>(Prisma.sql`
              SELECT COUNT(*) AS "total" FROM "procurement_goods_receipts" r
              WHERE ${where}`),
            tx.$queryRaw<{ id: string }[]>(Prisma.sql`
              SELECT r."id" FROM "procurement_goods_receipts" r
              WHERE ${where}
              ORDER BY r."receivedAt" DESC, r."createdAt" DESC, r."id" DESC
              LIMIT ${query.limit} OFFSET ${(query.page - 1) * query.limit}`),
          ]);
          const rows = ids.length
            ? await tx.procurementGoodsReceipt.findMany({
                where: { tenantId, id: { in: ids.map((row) => row.id) } },
                include: RECEIPT_INCLUDE,
              })
            : [];
          const byId = new Map(rows.map((row) => [row.id, row]));
          return {
            items: ids.flatMap((row) => {
              const found = byId.get(row.id);
              return found ? [buildGoodsReceipt(found)] : [];
            }),
            total: Number(counted[0]?.total ?? 0),
            page: query.page,
            limit: query.limit,
          };
        },
      );
    });
  }

  getReceipt(rawId: unknown): Promise<GoodsReceipt> {
    return this.sanitized(() => {
      const id = parseReceivingId(rawId);
      return this.read(
        [['read', 'ProcurementGoodsReceipt']],
        async (tx, tenantId) => {
          const row = await tx.procurementGoodsReceipt.findFirst({
            where: { tenantId, id },
            include: RECEIPT_INCLUDE,
          });
          if (!row) throw new ReceivingContractError('NOT_FOUND');
          return buildGoodsReceipt(row);
        },
      );
    });
  }

  getSettings(): Promise<ReceivingSettings> {
    return this.sanitized(() =>
      this.read(
        [['read', 'ProcurementReceivingSettings']],
        async (tx, tenantId) =>
          buildReceivingSettings(
            await tx.procurementReceivingSettings.findFirst({
              where: { tenantId },
            }),
          ),
      ),
    );
  }

  private async sanitized<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ReceivingContractError) throw error;
      throw new ReceivingContractError('INTERNAL_ERROR');
    }
  }

  private async read<T>(
    grants: ReadonlyArray<[AppActions, AppSubjects]>,
    work: (tx: Tx, tenantId: string) => Promise<T>,
  ): Promise<T> {
    const actorId = this.cls.get('userId');
    if (typeof actorId !== 'string' || !actorId.trim())
      throw new ReceivingContractError('UNAUTHORIZED');
    const tenantId = this.cls.get('tenantId');
    if (
      typeof tenantId !== 'string' ||
      !tenantId.trim() ||
      this.db.getTenantId() !== tenantId
    )
      throw new ReceivingContractError('FORBIDDEN');
    if (this.db.isInTransaction())
      throw new ReceivingContractError('INTERNAL_ERROR');
    return this.db.runInTransaction(async () => {
      // SAFETY: own runInTransaction supplies the ambient Prisma transaction.
      const tx = this.db.getClient() as unknown as Tx;
      const tenants = await tx.$queryRaw<
        { id: string; isActive: boolean }[]
      >(Prisma.sql`
        SELECT t."id", t."isActive" FROM "tenants" t
        WHERE t."id" = ${tenantId} FOR SHARE OF t`);
      if (tenants[0]?.id !== tenantId || tenants[0].isActive !== true)
        throw new ReceivingContractError('FORBIDDEN');
      await requireReceivingAuthority(tx, { actorId, tenantId }, grants);
      return work(tx, tenantId);
    }, Prisma.TransactionIsolationLevel.ReadCommitted);
  }
}
