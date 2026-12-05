import { Injectable } from '@nestjs/common';
import { Prisma, type ProcurementSupplier } from '@prisma/client';
import { ClsService } from 'nestjs-cls';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { lockCatalogLifecycle } from '../../catalog-editorial/infrastructure/prisma-catalog-lifecycle-gate';
import {
  requireSupplierAuthority,
  type SupplierPrincipal,
} from './supplier-authority';
import { SupplierCursor } from './supplier-cursor';
import {
  parseSupplierId,
  parseSupplierListQuery,
  parseSupplierNameCheckQuery,
  SupplierContractError,
  type Supplier,
  type SupplierHistory,
  type SupplierHistoryEntry,
  type SupplierNameCheck,
  type SupplierPage,
} from './supplier-contract';

/** Wire fields compared between consecutive audit snapshots (COMPRAS-20). */
const HISTORY_FIELDS = [
  'displayName',
  'termsText',
  'contactName',
  'phone',
  'email',
  'status',
] as const;
const HISTORY_LIMIT = 200;

interface AuditRow {
  operation: 'CREATE' | 'UPDATE' | 'DELETE';
  supplierVersion: number;
  snapshot: Record<string, unknown> | null;
  createdAt: Date;
  actorName: string | null;
}

/** Oldest-first rows in, newest-first entries out; snapshots predating D29 lack contact keys. */
function historyEntries(rows: AuditRow[]): SupplierHistoryEntry[] {
  const entries: SupplierHistoryEntry[] = [];
  let previous: Record<string, unknown> | null = null;
  for (const row of rows) {
    const current = row.snapshot ?? {};
    const changedFields =
      row.operation === 'UPDATE' && previous
        ? HISTORY_FIELDS.filter(
            (field) => (previous![field] ?? null) !== (current[field] ?? null),
          )
        : [];
    const event: SupplierHistoryEntry['event'] =
      row.operation === 'CREATE'
        ? 'CREATED'
        : row.operation === 'DELETE'
          ? 'DELETED'
          : changedFields.includes('status')
            ? current.status === 'ARCHIVED'
              ? 'ARCHIVED'
              : 'REACTIVATED'
            : 'UPDATED';
    entries.push({
      version: row.supplierVersion,
      event,
      changedFields: [...changedFields],
      actor: { displayName: row.actorName },
      occurredAt: row.createdAt.toISOString(),
    });
    previous = current;
  }
  return entries.reverse();
}

function wire(row: ProcurementSupplier): Supplier {
  return {
    id: row.id,
    displayName: row.displayName,
    termsText: row.termsText,
    contactName: row.contactName,
    phone: row.phone,
    email: row.email,
    status: row.status,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

@Injectable()
export class SupplierQueries {
  constructor(
    private readonly db: TenantPrismaService,
    private readonly cls: ClsService<TenantClsStore>,
    private readonly cursor: SupplierCursor,
  ) {}

  async list(value: unknown): Promise<SupplierPage> {
    return this.sanitized(() => {
      const query = parseSupplierListQuery(value);
      return this.read(async (tx, scope) => {
        const binding = {
          tenantId: scope.tenantId,
          status: query.status,
          search: query.search,
        };
        const after = query.cursor
          ? this.cursor.decode(query.cursor, binding)
          : undefined;
        const pattern = query.search?.replace(/[\\%_]/g, '\\$&');
        const rows = await tx.$queryRaw<ProcurementSupplier[]>(Prisma.sql`
          SELECT s.* FROM "procurement_suppliers" s
          WHERE s."tenantId" = ${scope.tenantId}
          ${query.status === 'ALL' ? Prisma.empty : Prisma.sql`AND s."status" = ${query.status}::"ProcurementSupplierStatus"`}
          ${pattern === undefined ? Prisma.empty : Prisma.sql`AND s."displayName" ILIKE ${`%${pattern}%`} ESCAPE chr(92)`}
          ${after ? Prisma.sql`AND (s."createdAt", s."id") < (${new Date(after.createdAt)}, ${after.id})` : Prisma.empty}
          ORDER BY s."createdAt" DESC, s."id" DESC
          LIMIT ${query.limit + 1}
        `);
        const items = rows.slice(0, query.limit).map(wire);
        const last = items.at(-1);
        return {
          items,
          nextCursor:
            rows.length > query.limit && last
              ? this.cursor.encode(binding, last)
              : null,
        };
      });
    });
  }

  async detail(value: unknown): Promise<Supplier> {
    return this.sanitized(() => {
      const id = parseSupplierId(value);
      return this.read(async (tx, scope) => {
        const rows = await tx.$queryRaw<ProcurementSupplier[]>(Prisma.sql`
          SELECT s.* FROM "procurement_suppliers" s
          WHERE s."tenantId" = ${scope.tenantId} AND s."id" = ${id}
        `);
        if (!rows[0]) throw new SupplierContractError('NOT_FOUND');
        return wire(rows[0]);
      });
    });
  }

  /** COMPRAS-20: who created/edited/archived/reactivated the supplier and when. */
  async history(value: unknown): Promise<SupplierHistory> {
    return this.sanitized(() => {
      const id = parseSupplierId(value);
      return this.read(async (tx, scope) => {
        const live = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT s."id" FROM "procurement_suppliers" s
          WHERE s."tenantId" = ${scope.tenantId} AND s."id" = ${id}
        `);
        if (!live[0]) throw new SupplierContractError('NOT_FOUND');
        // Newest HISTORY_LIMIT rows (+1 older for the first diff), then oldest-first.
        const rows = await tx.$queryRaw<AuditRow[]>(Prisma.sql`
          SELECT * FROM (
            SELECT a."operation", a."supplierVersion", a."snapshot", a."createdAt",
                   u."name" AS "actorName"
            FROM "procurement_supplier_audits" a
            LEFT JOIN "users" u ON u."id" = a."actorId"
            WHERE a."tenantId" = ${scope.tenantId} AND a."supplierId" = ${id}
            ORDER BY a."supplierVersion" DESC
            LIMIT ${HISTORY_LIMIT + 1}
          ) h ORDER BY h."supplierVersion" ASC
        `);
        const entries = historyEntries(rows);
        return { supplierId: id, items: entries.slice(0, HISTORY_LIMIT) };
      });
    });
  }

  /** D28: same-name suppliers are allowed; this only lets the UI warn first.
   * Comparison is case-insensitive, trimmed and whitespace-collapsed.
   */
  async nameCheck(value: unknown): Promise<SupplierNameCheck> {
    return this.sanitized(() => {
      const query = parseSupplierNameCheckQuery(value);
      return this.read(async (tx, scope) => {
        const rows = await tx.$queryRaw<
          Pick<Supplier, 'id' | 'displayName' | 'status'>[]
        >(Prisma.sql`
          SELECT s."id", s."displayName", s."status" FROM "procurement_suppliers" s
          WHERE s."tenantId" = ${scope.tenantId}
            AND lower(regexp_replace(btrim(s."displayName"), '[[:space:]]+', ' ', 'g'))
              = lower(regexp_replace(btrim(${query.displayName}), '[[:space:]]+', ' ', 'g'))
            ${query.excludeId ? Prisma.sql`AND s."id" <> ${query.excludeId}` : Prisma.empty}
          ORDER BY s."createdAt" ASC, s."id" ASC
          LIMIT 20
        `);
        return {
          displayName: query.displayName,
          duplicates: rows.map((row) => ({
            id: row.id,
            displayName: row.displayName,
            status: row.status,
          })),
        };
      });
    });
  }

  private async sanitized<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof SupplierContractError) throw error;
      throw new SupplierContractError('INTERNAL_ERROR');
    }
  }

  /** Same authority lock order as commands; no receipts, audits or business writes.
   * Authority remains current through the bounded SELECT, not just JWT/cache age.
   */
  private async read<T>(
    work: (
      tx: Prisma.TransactionClient,
      scope: SupplierPrincipal,
    ) => Promise<T>,
  ): Promise<T> {
    const actorId = this.cls.get('userId');
    if (typeof actorId !== 'string' || !actorId.trim())
      throw new SupplierContractError('UNAUTHORIZED');
    const tenantId = this.cls.get('tenantId');
    if (
      typeof tenantId !== 'string' ||
      !tenantId.trim() ||
      this.db.getTenantId() !== tenantId
    )
      throw new SupplierContractError('FORBIDDEN');
    if (this.db.isInTransaction())
      throw new SupplierContractError('INTERNAL_ERROR');
    const scope = { actorId, tenantId };
    return this.db.runInTransaction(async () => {
      // SAFETY: own runInTransaction installs the actual transaction client;
      // tenant-extended delegate types differ but raw SQL preserves its receiver.
      const tx = this.db.getClient() as unknown as Prisma.TransactionClient;
      await lockCatalogLifecycle(tx, 'shared');
      const tenants = await tx.$queryRaw<
        { id: string; isActive: boolean }[]
      >(Prisma.sql`
        SELECT t."id", t."isActive" FROM "tenants" t
        WHERE t."id" = ${tenantId} FOR SHARE OF t
      `);
      if (tenants[0]?.id !== tenantId || tenants[0].isActive !== true)
        throw new SupplierContractError('FORBIDDEN');
      await requireSupplierAuthority(tx, scope, 'READ');
      return work(tx, scope);
    }, Prisma.TransactionIsolationLevel.ReadCommitted);
  }
}
