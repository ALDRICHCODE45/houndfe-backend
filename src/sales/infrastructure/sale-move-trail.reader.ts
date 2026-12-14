/**
 * move-sale / T4 (doc 79 §7) — `movedTo` / `movedFrom` of GET /sales/:id.
 *
 *   movedTo   — this sale is the ORIGIN of a move (now MOVED): where it went;
 *   movedFrom — this sale is the TARGET of a move (the new sale): where it
 *               came from.
 *
 * A chain A→B→C gives B both. Each link is `{ tenantId, branchName, saleId,
 * folio, by: { userId, name }, at, reason }` read from THIS branch's
 * `sale_moves` row (explicit tenant filter on the side of this branch: a row
 * of another branch's sale is never read). Of the other branch only its id,
 * name and the other sale's folio are shown — never other details of that
 * sale. The other sale's id is shown only when the viewer is a member of
 * that branch with `read:Sale` there (per-branch ability, never global); no
 * viewer (no request) → `null` (fail closed).
 *
 * Root client on purpose: the question names another branch, so the
 * session-scoped client does not apply; every query names the tenant.
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { PrismaService } from '../../shared/prisma/prisma.service';

export interface SaleMoveLink {
  tenantId: string;
  branchName: string | null;
  /** The other branch's sale; null without `read:Sale` there. */
  saleId: string | null;
  folio: string | null;
  by: { userId: string; name: string | null };
  at: string;
  reason: string;
}

export interface SaleMoveTrail {
  movedTo: SaleMoveLink | null;
  movedFrom: SaleMoveLink | null;
}

export const NO_MOVE_TRAIL: SaleMoveTrail = Object.freeze({
  movedTo: null,
  movedFrom: null,
});

/** One side of a `sale_moves` row, seen from this branch. */
export interface SaleMoveTrailRow {
  direction: 'TO' | 'FROM';
  tenantId: string;
  branchName: string | null;
  saleId: string | null;
  folio: string | null;
  movedById: string;
  movedByName: string | null;
  movedAt: Date;
  reason: string;
}

@Injectable()
export class SaleMoveTrailReader {
  constructor(
    private readonly prisma: PrismaService,
    private readonly abilities: CaslAbilityFactory,
  ) {}

  async read(
    tenantId: string,
    saleId: string,
    viewerUserId: string | null,
  ): Promise<SaleMoveTrail> {
    const rows = await this.prisma.$queryRaw<SaleMoveTrailRow[]>(Prisma.sql`
      SELECT 'TO' AS "direction", m."targetTenantId" AS "tenantId",
             t."name" AS "branchName", m."targetSaleId" AS "saleId",
             s."folio" AS "folio", m."movedById" AS "movedById",
             u."name" AS "movedByName", m."movedAt" AS "movedAt",
             m."reason" AS "reason"
        FROM "sale_moves" m
        LEFT JOIN "tenants" t ON t."id" = m."targetTenantId"
        LEFT JOIN "sales" s
          ON s."id" = m."targetSaleId" AND s."tenantId" = m."targetTenantId"
        LEFT JOIN "users" u ON u."id" = m."movedById"
       WHERE m."originTenantId" = ${tenantId}
         AND m."originSaleId" = ${saleId}
         AND m."targetSaleId" IS NOT NULL
      UNION ALL
      SELECT 'FROM', m."originTenantId", t."name", m."originSaleId",
             s."folio", m."movedById", u."name", m."movedAt", m."reason"
        FROM "sale_moves" m
        LEFT JOIN "tenants" t ON t."id" = m."originTenantId"
        LEFT JOIN "sales" s
          ON s."id" = m."originSaleId" AND s."tenantId" = m."originTenantId"
        LEFT JOIN "users" u ON u."id" = m."movedById"
       WHERE m."targetTenantId" = ${tenantId}
         AND m."targetSaleId" = ${saleId}`);
    if (rows.length === 0) return { movedTo: null, movedFrom: null };
    const to = rows.find((r) => r.direction === 'TO') ?? null;
    const from = rows.find((r) => r.direction === 'FROM') ?? null;
    return {
      movedTo: to ? await this.link(to, viewerUserId) : null,
      movedFrom: from ? await this.link(from, viewerUserId) : null,
    };
  }

  private async link(
    row: SaleMoveTrailRow,
    viewerUserId: string | null,
  ): Promise<SaleMoveLink> {
    const visible =
      row.saleId !== null &&
      viewerUserId !== null &&
      (await this.canReadSalesIn(viewerUserId, row.tenantId));
    return {
      tenantId: row.tenantId,
      branchName: row.branchName,
      saleId: visible ? row.saleId : null,
      folio: row.folio,
      by: { userId: row.movedById, name: row.movedByName },
      at: row.movedAt.toISOString(),
      reason: row.reason,
    };
  }

  /** Active membership in `tenantId` with `read:Sale` there. */
  private async canReadSalesIn(
    userId: string,
    tenantId: string,
  ): Promise<boolean> {
    const member = await this.prisma.tenantMembership.findFirst({
      where: { userId, tenantId, tenant: { isActive: true } },
      select: { tenantId: true },
    });
    if (!member) return false;
    const ability = await this.abilities.createForUser(userId, {
      tenantId,
      isSuperAdmin: false,
    });
    return ability.can('read', 'Sale');
  }
}
