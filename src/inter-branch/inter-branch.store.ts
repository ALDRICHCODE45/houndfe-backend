/**
 * linked-customers / T13b (S6, doc 76 §9.8) — persistence of the
 * inter-branch store credit account (`inter_branch_store_credit_movements`,
 * written by T13a for USE / REVERSAL and here for SETTLEMENT).
 *
 * The table is NOT tenant-scoped and these reads are about several
 * sucursales at once, so every statement is raw SQL on the root client
 * naming its sucursales explicitly (the caller decides which ones the person
 * may see); joined rows of other tables are matched by their (id, tenantId)
 * pair. Settlements run in one transaction holding the pair's advisory lock
 * (`pairLockKey`) before the net is read.
 */
import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { HistoryCursor } from '../product-links/history/link-history-cursor';
import { PrismaService } from '../shared/prisma/prisma.service';
import type { DirectedSum, InterBranchKind } from './inter-branch-balances';

export type { DirectedSum };

/** A raw-SQL capable transaction client. */
export type InterBranchTx = Pick<
  Prisma.TransactionClient,
  '$queryRaw' | '$executeRaw'
>;

export interface InterBranchMovementRow {
  id: string;
  kind: InterBranchKind;
  amountCents: number;
  debtorTenantId: string;
  debtorName: string;
  creditorTenantId: string;
  creditorName: string;
  saleId: string | null;
  saleFolio: string | null;
  customerFirstName: string | null;
  customerLastName: string | null;
  note: string | null;
  createdById: string | null;
  createdByName: string | null;
  createdAt: Date;
}

const SIGNED = Prisma.sql`
  SUM(CASE WHEN "kind" = 'USE' THEN "amountCents" ELSE -"amountCents" END)`;

@Injectable()
export class InterBranchStore {
  constructor(private readonly prisma: PrismaService) {}

  /** Σ per directed pair of every pair touching one of `tenantIds`. */
  directedSums(tenantIds: readonly string[]): Promise<DirectedSum[]> {
    const ids = [...tenantIds];
    return this.prisma.$queryRaw<DirectedSum[]>(Prisma.sql`
      SELECT "debtorTenantId", "creditorTenantId", ${SIGNED} AS "netCents"
      FROM "inter_branch_store_credit_movements"
      WHERE "debtorTenantId" = ANY(${ids}) OR "creditorTenantId" = ANY(${ids})
      GROUP BY "debtorTenantId", "creditorTenantId"`);
  }

  /** Σ of both directions of one pair, on the settlement transaction. */
  pairSums(tx: InterBranchTx, a: string, b: string): Promise<DirectedSum[]> {
    return tx.$queryRaw<DirectedSum[]>(Prisma.sql`
      SELECT "debtorTenantId", "creditorTenantId", ${SIGNED} AS "netCents"
      FROM "inter_branch_store_credit_movements"
      WHERE ("debtorTenantId" = ${a} AND "creditorTenantId" = ${b})
         OR ("debtorTenantId" = ${b} AND "creditorTenantId" = ${a})
      GROUP BY "debtorTenantId", "creditorTenantId"`);
  }

  async tenantNames(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.prisma.tenant.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((t) => [t.id, t.name]));
  }

  async userName(userId: string): Promise<string> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { name: true },
    });
    return user?.name ?? '';
  }

  /**
   * Movements touching `tenantIds` (as debtor or creditor), newest first by
   * (createdAt, id), strictly after `after`. The sale is the CREDITOR's sale
   * (T14: the selling sucursal is owed; folio only); the customer name is
   * that sale's customer, else the source (debtor) customer whose balance
   * was used.
   */
  page(input: {
    tenantIds: readonly string[];
    after: HistoryCursor | null;
    take: number;
  }): Promise<InterBranchMovementRow[]> {
    const ids = [...input.tenantIds];
    const after = input.after
      ? Prisma.sql`AND (ib."createdAt", ib."id") < (${input.after.at.toISOString()}::timestamp(3), ${input.after.id})`
      : Prisma.empty;
    return this.prisma.$queryRaw<InterBranchMovementRow[]>(Prisma.sql`
      SELECT ib."id", ib."kind"::text AS "kind", ib."amountCents",
             ib."debtorTenantId", dt."name" AS "debtorName",
             ib."creditorTenantId", ct."name" AS "creditorName",
             ib."saleId", s."folio" AS "saleFolio",
             COALESCE(sc."firstName", cc."firstName") AS "customerFirstName",
             CASE WHEN sc."id" IS NOT NULL THEN sc."lastName"
                  ELSE cc."lastName" END AS "customerLastName",
             ib."note", ib."createdById", u."name" AS "createdByName",
             ib."createdAt"
      FROM "inter_branch_store_credit_movements" ib
      JOIN "tenants" dt ON dt."id" = ib."debtorTenantId"
      JOIN "tenants" ct ON ct."id" = ib."creditorTenantId"
      LEFT JOIN "sales" s
        ON s."id" = ib."saleId" AND s."tenantId" = ib."creditorTenantId"
      LEFT JOIN "customers" sc
        ON sc."id" = s."customerId" AND sc."tenantId" = s."tenantId"
      LEFT JOIN "customers" cc
        ON cc."id" = ib."sourceCustomerId"
       AND cc."tenantId" = ib."debtorTenantId"
      LEFT JOIN "users" u ON u."id" = ib."createdById"
      WHERE (ib."debtorTenantId" = ANY(${ids})
             OR ib."creditorTenantId" = ANY(${ids}))
        ${after}
      ORDER BY ib."createdAt" DESC, ib."id" DESC
      LIMIT ${input.take}`);
  }

  /** One interactive transaction on the root client. */
  transaction<T>(work: (tx: InterBranchTx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => work(tx), { timeout: 15_000 });
  }

  /** Transaction advisory lock of a pair (`pairLockKey`). */
  async lockPair(tx: InterBranchTx, key: string): Promise<void> {
    await tx.$queryRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
    );
  }

  async insertSettlement(
    tx: InterBranchTx,
    row: {
      debtorTenantId: string;
      creditorTenantId: string;
      amountCents: number;
      note: string | null;
      createdById: string;
    },
  ): Promise<{ id: string; createdAt: Date }> {
    const id = randomUUID();
    const [inserted] = await tx.$queryRaw<Array<{ createdAt: Date }>>(
      Prisma.sql`
        INSERT INTO "inter_branch_store_credit_movements"
          ("id", "kind", "debtorTenantId", "creditorTenantId", "amountCents",
           "note", "createdById")
        VALUES (${id}, 'SETTLEMENT'::"InterBranchStoreCreditMovementKind",
          ${row.debtorTenantId}, ${row.creditorTenantId}, ${row.amountCents},
          ${row.note}, ${row.createdById})
        RETURNING "createdAt"`,
    );
    return { id, createdAt: inserted.createdAt };
  }
}
