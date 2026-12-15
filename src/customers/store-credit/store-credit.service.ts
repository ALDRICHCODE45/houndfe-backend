/**
 * bot-sale-cancel / T4 (S11, owner L5; doc 74 §8.1–§8.3) — the staff routes
 * of a customer's store credit:
 *
 *   movements    newest first (insertion order `seq`), `limit` 1–50 (20),
 *                opaque cursor (`nextCursor`, null on the last page).
 *   adjustments  ± amount with a mandatory reason (MANUAL_ADJUST, actor =
 *                the user).
 *   payouts      store credit converted into a bank transfer: the balance is
 *                debited (PAYOUT_TO_TRANSFER) and a PENDING refund is created
 *                (origin STORE_CREDIT_PAYOUT, no sale, the customer on the
 *                refund, destination BANK_TRANSFER, CREATED history row with
 *                the reason). It is listed, revealed and settled like any
 *                refund (doc 74 §5); it never produces `refund.settled`.
 *
 * Both writes take an `Idempotency-Key` (required): the slot lives in
 * `sale_idempotency` (operations `store_credit_adjustment` /
 * `store_credit_payout`), taken INSIDE the transaction — a replay with the
 * same body answers the stored response, another body → 409
 * IDEMPOTENCY_KEY_CONFLICT, any refusal (422 STORE_CREDIT_INSUFFICIENT
 * {availableCents}, 422 CLABE_INVALID) rolls the slot back. A concurrent
 * same-key request waits on the slot row and then replays. Lock order:
 * customer row (ledger) → refund insert.
 *
 * Unknown customer (or of another sucursal) → 404 CUSTOMER_NOT_FOUND.
 * move-user-customer / T10 (doc 80 §4.4) — a customer archived by a move →
 * 409 CUSTOMER_MOVED {movedTo}, read on the customer row under the ledger
 * lock (so it serializes with the move, which takes it FOR UPDATE); the
 * idempotency slot rolls back with it.
 */
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { PermissionCheck } from '../../chatbot-requests/domain/resolve-permissions';
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  historyDestination,
  normalizeRefundDestination,
  type StoredBankDestination,
} from '../../sales/domain/refund-destination';
import {
  loadRefundView,
  type RefundView,
} from '../../sales/refunds/refund-view';
import {
  applyStoreCreditMovement,
  lockStoreCreditBalanceNotMoved,
  storeCreditInsufficient,
  toMovementViews,
  type StoreCreditMovementView,
} from './store-credit-ledger';
import type {
  StoreCreditAdjustmentDto,
  StoreCreditMovementsQueryDto,
  StoreCreditPayoutDto,
} from './store-credit.dto';

export const STORE_CREDIT_ADJUSTMENT_OPERATION = 'store_credit_adjustment';
export const STORE_CREDIT_PAYOUT_OPERATION = 'store_credit_payout';

export interface StoreCreditAdjustmentResponse {
  balanceCents: number;
  movement: StoreCreditMovementView;
}

export interface StoreCreditPayoutResponse extends StoreCreditAdjustmentResponse {
  refund: RefundView;
}

type TenantClient = ReturnType<TenantPrismaService['getClient']>;

const customerNotFound = () =>
  new NotFoundException({
    statusCode: 404,
    error: 'CUSTOMER_NOT_FOUND',
    message: 'CUSTOMER_NOT_FOUND',
  });

const encodeCursor = (seq: number) =>
  Buffer.from(`seq:${seq}`, 'utf8').toString('base64url');

function decodeCursor(cursor: string): number {
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  const match = /^seq:(\d{1,10})$/.exec(decoded);
  if (!match) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'INVALID_CURSOR',
      message: 'INVALID_CURSOR',
    });
  }
  return Number(match[1]);
}

const hashOf = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

@Injectable()
export class StoreCreditService {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  private async assertCustomer(customerId: string): Promise<void> {
    const found = await this.tenantPrisma.getClient().customer.findFirst({
      where: { id: customerId, tenantId: this.tenantPrisma.getTenantId() },
      select: { id: true },
    });
    if (!found) throw customerNotFound();
  }

  async movements(
    customerId: string,
    query: StoreCreditMovementsQueryDto,
  ): Promise<{ items: StoreCreditMovementView[]; nextCursor: string | null }> {
    const limit = query.limit ?? 20;
    const before = query.cursor ? decodeCursor(query.cursor) : null;
    await this.assertCustomer(customerId);
    const tx = this.tenantPrisma.getClient();
    const tenantId = this.tenantPrisma.getTenantId();
    const rows = await tx.customerStoreCreditMovement.findMany({
      where: {
        tenantId,
        customerId,
        ...(before !== null ? { seq: { lt: before } } : {}),
      },
      orderBy: { seq: 'desc' },
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      items: await toMovementViews(tx, tenantId, page),
      nextCursor:
        rows.length > limit ? encodeCursor(page[page.length - 1].seq) : null,
    };
  }

  /**
   * Runs `work` once per (operation, key) inside one transaction: the slot
   * row is inserted first (a concurrent same key waits on it), a stored
   * success replays, another request hash → 409 IDEMPOTENCY_KEY_CONFLICT.
   */
  private idempotent<T>(
    operation: string,
    key: string,
    requestHash: string,
    customerId: string,
    work: (tx: TenantClient, tenantId: string) => Promise<T>,
  ): Promise<T> {
    return this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      const tenantId = this.tenantPrisma.getTenantId();
      await this.assertCustomer(customerId);
      const identity = { tenantId, operation, key };
      const slot = await tx.saleIdempotency.createMany({
        data: [{ ...identity, requestHash, status: 'IN_FLIGHT' }],
        skipDuplicates: true,
      });
      if (slot.count === 0) {
        const stored = await tx.saleIdempotency.findUniqueOrThrow({
          where: { tenantId_operation_key: identity },
        });
        if (stored.requestHash !== requestHash) {
          throw new BusinessRuleViolationError(
            'IDEMPOTENCY_KEY_CONFLICT',
            'IDEMPOTENCY_KEY_CONFLICT',
          );
        }
        if (stored.status !== 'SUCCEEDED' || !stored.responseJson) {
          throw new BusinessRuleViolationError(
            'IDEMPOTENCY_KEY_IN_FLIGHT',
            'IDEMPOTENCY_KEY_IN_FLIGHT',
          );
        }
        // SAFETY: written below by this same operation, as this response.
        return stored.responseJson as unknown as T;
      }
      const response = await work(tx, tenantId);
      await tx.saleIdempotency.update({
        where: { tenantId_operation_key: identity },
        data: {
          status: 'SUCCEEDED',
          responseJson: response as unknown as Prisma.InputJsonValue,
        },
      });
      return response;
    });
  }

  async adjust(
    customerId: string,
    actorUserId: string,
    dto: StoreCreditAdjustmentDto,
    idempotencyKey: string,
  ): Promise<StoreCreditAdjustmentResponse> {
    const requestHash = hashOf({
      customerId,
      actorUserId,
      amountCents: dto.amountCents,
      reason: dto.reason,
    });
    return this.idempotent(
      STORE_CREDIT_ADJUSTMENT_OPERATION,
      idempotencyKey,
      requestHash,
      customerId,
      async (tx, tenantId) => {
        // move-user-customer / T10 — 409 CUSTOMER_MOVED on the locked row
        // (the ledger's lock, taken again below as a no-op).
        await lockStoreCreditBalanceNotMoved(tx, tenantId, customerId);
        const row = await applyStoreCreditMovement(tx, tenantId, {
          customerId,
          type: 'MANUAL_ADJUST',
          amountCents: dto.amountCents,
          reason: dto.reason,
          byUserId: actorUserId,
        });
        const [movement] = await toMovementViews(tx, tenantId, [row]);
        return { balanceCents: row.balanceAfterCents, movement };
      },
    );
  }

  async payout(
    customerId: string,
    actorUserId: string,
    dto: StoreCreditPayoutDto,
    idempotencyKey: string,
    ability: PermissionCheck,
  ): Promise<StoreCreditPayoutResponse> {
    // 422 CLABE_INVALID before anything (no slot, nothing written).
    const destination = normalizeRefundDestination(
      dto.destination,
    ) as StoredBankDestination;
    const requestHash = hashOf({
      customerId,
      actorUserId,
      amountCents: dto.amountCents,
      reason: dto.reason,
      destination: {
        type: destination.type,
        clabe: destination.clabe,
        holderName: destination.holderName,
      },
    });
    return this.idempotent(
      STORE_CREDIT_PAYOUT_OPERATION,
      idempotencyKey,
      requestHash,
      customerId,
      async (tx, tenantId) => {
        // Customer row first (the ledger lock), then the refund insert.
        // move-user-customer / T10 — 409 CUSTOMER_MOVED on that locked row.
        const available =
          (await lockStoreCreditBalanceNotMoved(tx, tenantId, customerId)) ?? 0;
        if (dto.amountCents > available) {
          throw storeCreditInsufficient(available);
        }
        const actor = await tx.user.findUnique({
          where: { id: actorUserId },
          select: { name: true },
        });
        const refund = await tx.saleRefund.create({
          data: {
            tenantId,
            origin: 'STORE_CREDIT_PAYOUT',
            saleId: null,
            customerId,
            salePaymentId: null,
            // Legacy columns of the doc 06 reads: a transfer, reason OTHER.
            method: 'TRANSFER',
            reason: 'OTHER',
            amountCents: dto.amountCents,
            grossCents: dto.amountCents,
            deductions: [],
            destinationType: 'BANK_TRANSFER',
            destinationClabe: destination.clabe,
            destinationHolderName: destination.holderName,
          },
          select: { id: true },
        });
        await tx.saleRefundEvent.create({
          data: {
            tenantId,
            saleRefundId: refund.id,
            action: 'CREATED',
            actorUserId,
            actorName: actor?.name ?? null,
            reason: dto.reason,
            after: {
              origin: 'STORE_CREDIT_PAYOUT',
              grossCents: dto.amountCents,
              netCents: dto.amountCents,
              deductions: [],
              destination: historyDestination({
                type: 'BANK_TRANSFER',
                clabe: destination.clabe,
                holderName: destination.holderName,
              }),
            },
          },
        });
        const row = await applyStoreCreditMovement(tx, tenantId, {
          customerId,
          type: 'PAYOUT_TO_TRANSFER',
          amountCents: -dto.amountCents,
          refundId: refund.id,
          reason: dto.reason,
          byUserId: actorUserId,
        });
        const [movement] = await toMovementViews(tx, tenantId, [row]);
        const view = await loadRefundView(tx, tenantId, refund.id, ability);
        if (!view) throw new Error('payout refund vanished in its transaction');
        return { balanceCents: row.balanceAfterCents, movement, refund: view };
      },
    );
  }
}
