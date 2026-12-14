/**
 * move-sale / T2 (doc 79 §4-§6) — the locks and the move-specific writes of
 * POST /sales/:id/move. Every method runs inside the move transaction
 * (MoveTenantScope.transaction) and names its tenant explicitly; the
 * tenant-scoped models are written from a scope of THAT tenant
 * (MoveTenantScope.run), so the tenant extension and the explicit filters
 * always agree.
 *
 * Lock order of a move (documented in sale-move-command.service.ts):
 *   1. advisory `sale-move:<origin>:<sale>` and the sale's cancel lock
 *      `sale-cancel:<origin>:<sale>` (the POS / bot cancel key);
 *   2. the origin sale row FOR UPDATE;
 *   3. the origin cash session(s) FOR UPDATE, then the target session;
 *   4. the customer rows FOR KEY SHARE, sorted by (tenant, id);
 *   5. the stock rows through the journal (products → lots → variants),
 *      tenant by tenant in (tenant, id) order.
 */
import { enqueueSaleMovedNotice } from '../../notifications/infrastructure/sale-moved-notice.writer';
import type { SaleMovedNoticeInput } from '../domain/move-notices';
import { Injectable } from '@nestjs/common';
import {
  Prisma,
  type SaleChannel,
  type SalePaymentMethod,
} from '@prisma/client';
import { lockSaleCancellation } from '../../chatbot-requests/infrastructure/sale-cancellation-requests';
import { OutboxWriterService } from '../../shared/outbox/outbox-writer.service';
import type { OutboxPayload } from '../../shared/outbox/outbox.types';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { salePeriod } from '../domain/move-preview';

export interface LockedSession {
  id: string;
  tenantId: string;
  status: string;
  frozenAt: Date | null;
  cashierUserId: string;
  registerName: string;
}

export interface StoredMove {
  id: string;
  originSaleId: string;
  targetSaleId: string | null;
  movedById: string;
  resolutionsJson: unknown;
}

/** The new sale of the target (doc 79 §1.2): already mapped. */
export interface TargetSaleInput {
  tenantId: string;
  userId: string;
  sellerUserId: string | null;
  customerId: string | null;
  register: string;
  /** The origin sale's channel (verify L3). */
  channel: SaleChannel;
  folio: string;
  confirmedAt: Date | null;
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  paidCents: number;
  changeDueCents: number;
  items: Array<Omit<Prisma.SaleItemCreateManyInput, 'saleId' | 'tenantId'>>;
  payments: Array<{
    originPaymentId: string;
    method: SalePaymentMethod;
    amountCents: number;
    reference: string | null;
    metadataJson: Prisma.InputJsonValue | null;
  }>;
}

const advisory = (key: string) =>
  Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`;

/** move-sale / T2 — outbox event of a committed move (one per branch). */
export const SALE_MOVED_EVENT = 'sale.moved';

@Injectable()
export class SaleMoveStore {
  /** Stateless writer (the generic outbox row shape). */
  private readonly outbox = new OutboxWriterService();

  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  private db() {
    if (!this.tenantPrisma.isInTransaction()) {
      throw new Error('SaleMoveStore runs only inside the move transaction');
    }
    return this.tenantPrisma.getClient();
  }

  /** Lock 1: one move of a sale at a time, and never with its cancel. */
  async lockMove(originTenantId: string, saleId: string): Promise<void> {
    const db = this.db();
    await db.$queryRaw(advisory(`sale-move:${originTenantId}:${saleId}`));
    await lockSaleCancellation(db, originTenantId, saleId);
  }

  /** The move recorded under an Idempotency-Key of the origin, if any. */
  async findByKey(
    originTenantId: string,
    idempotencyKey: string,
  ): Promise<StoredMove | null> {
    return this.db().saleMove.findUnique({
      where: {
        originTenantId_idempotencyKey: { originTenantId, idempotencyKey },
      },
      select: {
        id: true,
        originSaleId: true,
        targetSaleId: true,
        movedById: true,
        resolutionsJson: true,
      },
    });
  }

  /** Lock 2: the origin sale row; null when it is not in that tenant. */
  async lockSale(
    originTenantId: string,
    saleId: string,
  ): Promise<{ status: string; moved: boolean } | null> {
    const db = this.db();
    const rows = await db.$queryRaw<Array<{ status: string }>>(
      Prisma.sql`SELECT "status"::text AS "status" FROM "sales"
        WHERE "id" = ${saleId} AND "tenantId" = ${originTenantId} FOR UPDATE`,
    );
    if (!rows.length) return null;
    const moves = await db.saleMove.count({
      where: { originTenantId, originSaleId: saleId },
    });
    return { status: rows[0].status, moved: moves > 0 };
  }

  /**
   * The till movements of the sale's money in the origin: its payments
   * (`PAYMENT`), its change (`SALE`, sourceId = the sale) and — for a sale
   * that itself arrived by a move (verify H2) — the `SALE_MOVED_IN` rows of
   * its payments (the money that entered this branch with it; already net
   * of the change). A payment's row carries its session and amount.
   */
  async originMovements(
    originTenantId: string,
    saleId: string,
    paymentIds: string[],
  ): Promise<
    Array<{
      kind: string;
      sourceType: string;
      sourceId: string;
      sessionId: string;
      deltaCents: number;
    }>
  > {
    return this.db().$queryRaw<
      Array<{
        kind: string;
        sourceType: string;
        sourceId: string;
        sessionId: string;
        deltaCents: number;
      }>
    >(Prisma.sql`
      SELECT "kind"::text AS "kind", "sourceType", "sourceId", "sessionId",
             "deltaCents"
        FROM "cash_movements"
       WHERE "tenantId" = ${originTenantId}
         AND (("sourceType" = 'PAYMENT' AND "sourceId" = ANY(${paymentIds}::text[]))
           OR ("kind" = 'SALE_MOVED_IN' AND "sourceId" = ANY(${paymentIds}::text[]))
           OR ("sourceType" = 'SALE' AND "sourceId" = ${saleId}))
       ORDER BY "occurredAt", "id"`);
  }

  /** Lock 3: cash sessions of one tenant, in id order. */
  async lockSessions(
    tenantId: string,
    sessionIds: string[],
  ): Promise<LockedSession[]> {
    const ids = [...new Set(sessionIds)].sort();
    if (!ids.length) return [];
    return this.db().$queryRaw<LockedSession[]>(Prisma.sql`
      SELECT s."id", s."tenantId", s."status"::text AS "status", s."frozenAt",
             s."cashierUserId", r."name" AS "registerName"
        FROM "cash_sessions" s
        JOIN "cash_registers" r ON r."id" = s."registerId" AND r."tenantId" = s."tenantId"
       WHERE s."tenantId" = ${tenantId} AND s."id" = ANY(${ids}::text[])
       ORDER BY s."id"
       FOR UPDATE OF s`);
  }

  /**
   * Lock 4: the customers the move reads or references, FOR KEY SHARE (they
   * cannot be deleted under the move; compatible with the FOR NO KEY UPDATE
   * every credit / cancel path takes), sorted by (tenant, id).
   */
  async lockCustomers(
    refs: Array<{ tenantId: string; customerId: string }>,
  ): Promise<void> {
    const keys = [
      ...new Map(refs.map((r) => [`${r.tenantId}|${r.customerId}`, r])),
    ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [, r] of keys) {
      await this.db().$queryRaw(Prisma.sql`
        SELECT "id" FROM "customers"
         WHERE "id" = ${r.customerId} AND "tenantId" = ${r.tenantId}
         FOR KEY SHARE`);
    }
  }

  /**
   * The origin sale as charged (full lines and payments) — read from the
   * ORIGIN scope inside the move transaction, under the sale lock.
   */
  async originDetail(originTenantId: string, saleId: string) {
    return this.db().sale.findFirst({
      where: { tenantId: originTenantId, id: saleId },
      select: {
        sellerUserId: true,
        changeDueCents: true,
        channel: true,
        items: {
          where: { tenantId: originTenantId },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        },
        payments: {
          where: { tenantId: originTenantId },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            method: true,
            amountCents: true,
            reference: true,
            metadataJson: true,
          },
        },
      },
    });
  }

  /** The origin product has images (a move copy is made without them). */
  async hasImages(originTenantId: string, productId: string) {
    const count = await this.db().$queryRaw<Array<{ n: number }>>(
      Prisma.sql`SELECT COUNT(*)::int AS "n" FROM "product_images"
        WHERE "tenantId" = ${originTenantId} AND "productId" = ${productId}`,
    );
    return (count[0]?.n ?? 0) > 0;
  }

  /** A target product a line may land on (LINK_EXISTING). */
  async targetProduct(tenantId: string, productId: string) {
    return this.db().product.findFirst({
      where: { tenantId, id: productId },
      select: {
        id: true,
        name: true,
        archivedAt: true,
        useLotsAndExpirations: true,
        soldInBulk: true,
        hasVariants: true,
      },
    });
  }

  /** The variant paired with `originVariantId` in `targetTenantId`. */
  async linkedVariant(
    originTenantId: string,
    originVariantId: string,
    targetTenantId: string,
    targetProductId: string,
  ): Promise<string | null> {
    const db = this.db();
    const link = await db.productVariantLink.findFirst({
      where: { tenantId: originTenantId, variantId: originVariantId },
      select: { groupId: true, variantLinkKey: true },
    });
    if (!link) return null;
    const there = await db.productVariantLink.findFirst({
      where: {
        tenantId: targetTenantId,
        groupId: link.groupId,
        variantLinkKey: link.variantLinkKey,
      },
      select: { variantId: true },
    });
    if (!there) return null;
    const variant = await db.variant.findFirst({
      where: {
        tenantId: targetTenantId,
        id: there.variantId,
        productId: targetProductId,
      },
      select: { id: true },
    });
    return variant?.id ?? null;
  }

  /** A membership of the user in that branch (the seller is kept, §1.2). */
  async isMember(tenantId: string, userId: string): Promise<boolean> {
    const row = await this.db().tenantMembership.findFirst({
      where: { tenantId, userId },
      select: { id: true },
    });
    return row !== null;
  }

  /** `A-YYYYMM-NNNNNN` of the target (prisma-sale.repository allocateNextFolio). */
  async allocateFolio(tenantId: string, now: Date): Promise<string> {
    const period = salePeriod(now);
    const counter = await this.db().saleFolioCounter.upsert({
      where: { tenantId_period: { tenantId, period } },
      create: { tenantId, period, lastNumber: 1 },
      update: { lastNumber: { increment: 1 } },
    });
    return `A-${period}-${String(counter.lastNumber).padStart(6, '0')}`;
  }

  /** The new CONFIRMED sale of the target with its lines and payments. */
  async createTargetSale(
    input: TargetSaleInput,
  ): Promise<{ saleId: string; paymentIdOf: Map<string, string> }> {
    const db = this.db();
    const sale = await db.sale.create({
      data: {
        tenantId: input.tenantId,
        userId: input.userId,
        sellerUserId: input.sellerUserId,
        customerId: input.customerId,
        status: 'CONFIRMED',
        channel: input.channel,
        register: input.register,
        deliveryStatus: 'DELIVERED',
        subtotalCents: input.subtotalCents,
        discountCents: input.discountCents,
        totalCents: input.totalCents,
        paidCents: input.paidCents,
        debtCents: 0,
        changeDueCents: input.changeDueCents,
        paymentStatus: 'PAID',
        confirmedAt: input.confirmedAt,
        folio: input.folio,
        stockMode: 'AT_SALE',
      },
      select: { id: true },
    });
    if (input.items.length) {
      await db.saleItem.createMany({
        data: input.items.map((item) => ({
          ...item,
          saleId: sale.id,
          tenantId: input.tenantId,
        })),
      });
    }
    const paymentIdOf = new Map<string, string>();
    for (const p of input.payments) {
      const row = await db.salePayment.create({
        data: {
          tenantId: input.tenantId,
          saleId: sale.id,
          userId: input.userId,
          method: p.method,
          amountCents: p.amountCents,
          reference: p.reference,
          metadataJson: p.metadataJson ?? Prisma.JsonNull,
        },
        select: { id: true },
      });
      paymentIdOf.set(p.originPaymentId, row.id);
    }
    return { saleId: sale.id, paymentIdOf };
  }

  /** The origin becomes MOVED (only from CONFIRMED, under lock 2). */
  async markMoved(originTenantId: string, saleId: string): Promise<boolean> {
    const done = await this.db().sale.updateMany({
      where: { tenantId: originTenantId, id: saleId, status: 'CONFIRMED' },
      data: { status: 'MOVED' },
    });
    return done.count === 1;
  }

  async recordMove(data: Prisma.SaleMoveUncheckedCreateInput): Promise<void> {
    await this.db().saleMove.create({ data });
  }

  /**
   * `sale.moved` in the outbox of ONE branch (aggregate = that branch's
   * sale), in the move transaction: published only if the move commits.
   * The generic dispatcher emits it (no in-process listener: a no-op). The
   * SALE_MOVED staff notice (phase 4) rides its own durable row written in
   * the same transaction (`enqueueMovedNotice`).
   * Call from a scope of `tenantId`.
   */
  async publishMoved(
    tenantId: string,
    saleId: string,
    payload: OutboxPayload,
  ): Promise<void> {
    await this.outbox.publish(
      this.db() as unknown as Prisma.TransactionClient,
      tenantId,
      'Sale',
      saleId,
      SALE_MOVED_EVENT,
      payload,
    );
  }

  /**
   * move-sale / T4 (doc 79 §7) — the SALE_MOVED staff notice of ONE branch,
   * in the move transaction (written only if the move commits), next to its
   * `sale.moved` event. Delivered by the notice consumer (notifications).
   * Call from a scope of `tenantId`.
   */
  async enqueueMovedNotice(
    tenantId: string,
    notice: SaleMovedNoticeInput,
  ): Promise<void> {
    await enqueueSaleMovedNotice(
      this.db() as unknown as Prisma.TransactionClient,
      tenantId,
      notice,
    );
  }
}
