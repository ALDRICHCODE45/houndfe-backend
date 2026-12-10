/**
 * bot-sale-cancel / T4 (S11, owner L5; doc 74 §8.1, §8.2) — the staff routes
 * of a customer's store credit:
 *
 *   movements    newest first (insertion order `seq`), `limit` 1–50 (20),
 *                opaque cursor (`nextCursor`, null on the last page).
 *   adjustments  ± amount with a mandatory reason (MANUAL_ADJUST, actor =
 *                the user). `Idempotency-Key` (required): the slot lives in
 *                `sale_idempotency` (operation `store_credit_adjustment`),
 *                taken INSIDE the transaction — a replay with the same body
 *                answers the stored response, another body → 409
 *                IDEMPOTENCY_KEY_CONFLICT, any refusal (422
 *                STORE_CREDIT_INSUFFICIENT {availableCents}) rolls the slot
 *                back. A concurrent same-key request waits on the slot row
 *                and then replays.
 *
 * Unknown customer (or of another sucursal) → 404 CUSTOMER_NOT_FOUND.
 */
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  applyStoreCreditMovement,
  toMovementViews,
  type StoreCreditMovementView,
} from './store-credit-ledger';
import type {
  StoreCreditAdjustmentDto,
  StoreCreditMovementsQueryDto,
} from './store-credit.dto';

export const STORE_CREDIT_ADJUSTMENT_OPERATION = 'store_credit_adjustment';

export interface StoreCreditAdjustmentResponse {
  balanceCents: number;
  movement: StoreCreditMovementView;
}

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

  async adjust(
    customerId: string,
    actorUserId: string,
    dto: StoreCreditAdjustmentDto,
    idempotencyKey: string,
  ): Promise<StoreCreditAdjustmentResponse> {
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          customerId,
          actorUserId,
          amountCents: dto.amountCents,
          reason: dto.reason,
        }),
      )
      .digest('hex');
    return this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      const tenantId = this.tenantPrisma.getTenantId();
      await this.assertCustomer(customerId);
      const slot = await tx.saleIdempotency.createMany({
        data: [
          {
            tenantId,
            operation: STORE_CREDIT_ADJUSTMENT_OPERATION,
            key: idempotencyKey,
            requestHash,
            status: 'IN_FLIGHT',
          },
        ],
        skipDuplicates: true,
      });
      if (slot.count === 0) {
        const stored = await tx.saleIdempotency.findUniqueOrThrow({
          where: {
            tenantId_operation_key: {
              tenantId,
              operation: STORE_CREDIT_ADJUSTMENT_OPERATION,
              key: idempotencyKey,
            },
          },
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
        return stored.responseJson as unknown as StoreCreditAdjustmentResponse;
      }
      const row = await applyStoreCreditMovement(tx, tenantId, {
        customerId,
        type: 'MANUAL_ADJUST',
        amountCents: dto.amountCents,
        reason: dto.reason,
        byUserId: actorUserId,
      });
      const [movement] = await toMovementViews(tx, tenantId, [row]);
      const response: StoreCreditAdjustmentResponse = {
        balanceCents: row.balanceAfterCents,
        movement,
      };
      await tx.saleIdempotency.update({
        where: {
          tenantId_operation_key: {
            tenantId,
            operation: STORE_CREDIT_ADJUSTMENT_OPERATION,
            key: idempotencyKey,
          },
        },
        data: {
          status: 'SUCCEEDED',
          responseJson: response as unknown as Prisma.InputJsonValue,
        },
      });
      return response;
    });
  }
}
