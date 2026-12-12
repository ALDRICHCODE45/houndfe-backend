/**
 * linked-products / T9 (doc 75 §6.5) — storage of «No son el mismo» pairs and
 * their audit rows. `product_link_dismissals` names two tenants, so it is
 * NOT tenant-scoped: every query here names its tenants explicitly and the
 * root client is used on purpose (same as the other product_link_* tables).
 * A write and its ProductLinkEvent (op DISMISS / UNDISMISS) commit together.
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma/prisma.service';
import type { LinkEventData } from '../history/link-event';
import type { CanonicalPair } from './dismissal-pair';

export type { CanonicalPair } from './dismissal-pair';

export interface ActorContext {
  actorId: string;
  sessionTenantId: string;
}

export interface StoredDismissal extends CanonicalPair {
  id: string;
}

/** One dismissal of a product, seen from that product's branch. */
export interface DismissalListRow {
  id: string;
  otherTenantId: string;
  otherTenantName: string;
  otherProductId: string;
  otherProductName: string;
  by: { userId: string; name: string } | null;
  at: Date;
}

const errorCode = (e: unknown) =>
  e instanceof Prisma.PrismaClientKnownRequestError ? e.code : null;

/** The branch of the pair that is not the session one (else side B). */
const otherTenant = (pair: CanonicalPair, sessionTenantId: string) =>
  pair.tenantAId === sessionTenantId ? pair.tenantBId : pair.tenantAId;

/**
 * T12 (doc 75 §8.1) — the audit row of a dismissal decision: source = the
 * session branch's side of the pair, target = the other side, each with its
 * product; `fields` keeps the canonical pair (T9 meaning).
 */
function pairEvent(
  pair: CanonicalPair,
  ctx: ActorContext,
  op: 'DISMISS' | 'UNDISMISS',
  status: 'DISMISSED' | 'UNDISMISSED',
): LinkEventData {
  const sessionIsA = pair.tenantAId === ctx.sessionTenantId;
  return {
    groupId: null,
    actorId: ctx.actorId,
    sourceTenantId: ctx.sessionTenantId,
    targetTenantId: otherTenant(pair, ctx.sessionTenantId),
    sourceProductId: sessionIsA ? pair.productAId : pair.productBId,
    targetProductId: sessionIsA ? pair.productBId : pair.productAId,
    op,
    fields: [pair.productAId, pair.productBId],
    excludedKeys: [],
    warnings: [],
    status,
    reason: null,
    code: null,
  };
}

@Injectable()
export class DismissalsStore {
  constructor(private readonly prisma: PrismaService) {}

  async productExists(tenantId: string, productId: string): Promise<boolean> {
    const found = await this.prisma.product.findFirst({
      where: { tenantId, id: productId },
      select: { id: true },
    });
    return found !== null;
  }

  /**
   * Stores the pair once. `created: false` = it was already dismissed (also
   * when a concurrent request stored it first); null = one of the products
   * no longer exists (composite FK).
   */
  async dismiss(
    pair: CanonicalPair,
    ctx: ActorContext,
  ): Promise<{ id: string; created: boolean } | null> {
    const existing = await this.findPair(pair);
    if (existing) return { id: existing, created: false };
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.productLinkDismissal.create({
          data: { ...pair, createdById: ctx.actorId },
          select: { id: true },
        });
        await tx.productLinkEvent.create({
          data: pairEvent(pair, ctx, 'DISMISS', 'DISMISSED'),
        });
        return { id: row.id, created: true };
      });
    } catch (e) {
      const code = errorCode(e);
      if (code === 'P2002') {
        const raced = await this.findPair(pair);
        if (raced) return { id: raced, created: false };
      }
      if (code === 'P2003') return null;
      throw e;
    }
  }

  /** Dismissals of a product of `tenantId`, newest first. */
  async listForProduct(
    tenantId: string,
    productId: string,
  ): Promise<DismissalListRow[]> {
    const other = {
      select: { name: true, tenant: { select: { name: true } } },
    } as const;
    const by = { select: { id: true, name: true } } as const;
    const [asA, asB] = await Promise.all([
      this.prisma.productLinkDismissal.findMany({
        where: { tenantAId: tenantId, productAId: productId },
        include: { productB: other, createdBy: by },
      }),
      this.prisma.productLinkDismissal.findMany({
        where: { tenantBId: tenantId, productBId: productId },
        include: { productA: other, createdBy: by },
      }),
    ]);
    const rows: DismissalListRow[] = [
      ...asA.map((d) => ({
        id: d.id,
        otherTenantId: d.tenantBId,
        otherTenantName: d.productB.tenant.name,
        otherProductId: d.productBId,
        otherProductName: d.productB.name,
        by: d.createdBy
          ? { userId: d.createdBy.id, name: d.createdBy.name }
          : null,
        at: d.createdAt,
      })),
      ...asB.map((d) => ({
        id: d.id,
        otherTenantId: d.tenantAId,
        otherTenantName: d.productA.tenant.name,
        otherProductId: d.productAId,
        otherProductName: d.productA.name,
        by: d.createdBy
          ? { userId: d.createdBy.id, name: d.createdBy.name }
          : null,
        at: d.createdAt,
      })),
    ];
    return rows.sort(
      (x, y) =>
        y.at.getTime() - x.at.getTime() ||
        (x.id < y.id ? -1 : x.id > y.id ? 1 : 0),
    );
  }

  /** The dismissal `id` when one of its sides is in `tenantId`. */
  async findInvolving(
    id: string,
    tenantId: string,
  ): Promise<StoredDismissal | null> {
    return this.prisma.productLinkDismissal.findFirst({
      where: { id, OR: [{ tenantAId: tenantId }, { tenantBId: tenantId }] },
      select: {
        id: true,
        tenantAId: true,
        productAId: true,
        tenantBId: true,
        productBId: true,
      },
    });
  }

  /** Deletes it with its UNDISMISS event; false when it was already gone. */
  async undo(d: StoredDismissal, ctx: ActorContext): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.productLinkDismissal.deleteMany({
        where: { id: d.id, tenantAId: d.tenantAId, tenantBId: d.tenantBId },
      });
      if (count === 0) return false;
      await tx.productLinkEvent.create({
        data: pairEvent(d, ctx, 'UNDISMISS', 'UNDISMISSED'),
      });
      return true;
    });
  }

  private async findPair(pair: CanonicalPair): Promise<string | null> {
    const row = await this.prisma.productLinkDismissal.findFirst({
      where: pair,
      select: { id: true },
    });
    return row?.id ?? null;
  }
}
