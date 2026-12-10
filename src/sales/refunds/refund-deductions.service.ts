/**
 * bot-sale-cancel / T2 (S12, owner L6; doc 74 §5.4) —
 * `PATCH /sales/refunds/:refundId/deductions`: staff holding
 * `update:RefundDeduction` (route gate) replace the applied deductions of a
 * refund before it is settled, with a mandatory reason.
 *
 *   - `expectedVersion` stale → 409 VERSION_CONFLICT {currentVersion};
 *   - settled (something paid back and nothing left) → 409
 *     REFUND_ALREADY_SETTLED;
 *   - `reason` 1–500 (blank → 400 REFUND_DEDUCTION_REASON_REQUIRED); it is the
 *     reason of every changed / added item and of the history row;
 *   - SHIPPING / PERCENT amounts are recomputed by the server (the sale's
 *     shipping charge, `percent` % of the gross, half-up); MANUAL carries its
 *     own `amountCents` (≥ 1) and optional `note` (≤ 200);
 *   - Σ > gross → 422 DEDUCTIONS_EXCEED_GROSS {grossCents}; the new net below
 *     what was already returned → 422 REFUND_NET_BELOW_SETTLED {settledCents}.
 *
 * The refund row is locked (`FOR UPDATE`, like a settlement) and the change
 * writes `amountCents` (= the new net), `deductions`, `version + 1` and one
 * DEDUCTIONS_CHANGED history row in one transaction. Unchanged items keep
 * their metadata (who / when / why).
 */
import { Injectable } from '@nestjs/common';
import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  RefundDeductionError,
  readAppliedDeductions,
  resolveDeductions,
  sumDeductions,
  type AppliedDeduction,
  type RequestedDeduction,
} from '../domain/refund-deductions';
import {
  deductionHttpError,
  readShippingChargeCents,
  refundHttpError,
} from './cancel-refund-policy';
import { refundView, type RefundView } from './refund-view';

export interface PatchRefundDeductionsInput {
  refundId: string;
  actorUserId: string;
  expectedVersion: number;
  reason: string;
  deductions: RequestedDeduction[];
}

@Injectable()
export class RefundDeductionsService {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  async patchDeductions(
    input: PatchRefundDeductionsInput,
  ): Promise<RefundView> {
    const reason = input.reason.trim();
    if (reason.length === 0 || reason.length > 500) {
      throw refundHttpError(
        HttpStatus.BAD_REQUEST,
        'REFUND_DEDUCTION_REASON_REQUIRED',
      );
    }
    return this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      const tenantId = this.tenantPrisma.getTenantId();
      const [locked] = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT "id" FROM "sale_refunds"
        WHERE "tenantId" = ${tenantId} AND "id" = ${input.refundId}
        FOR UPDATE`);
      if (!locked) {
        throw refundHttpError(HttpStatus.NOT_FOUND, 'REFUND_NOT_FOUND');
      }
      const refund = await tx.saleRefund.findFirstOrThrow({
        where: { tenantId, id: input.refundId },
      });
      if (refund.version !== input.expectedVersion) {
        throw refundHttpError(HttpStatus.CONFLICT, 'VERSION_CONFLICT', {
          currentVersion: refund.version,
        });
      }
      if (
        refund.settledCents > 0 &&
        refund.settledCents >= refund.amountCents
      ) {
        throw refundHttpError(HttpStatus.CONFLICT, 'REFUND_ALREADY_SETTLED');
      }
      const grossCents = refund.grossCents ?? refund.amountCents;
      const current = readAppliedDeductions(refund.deductions);
      const actor = await tx.user.findUnique({
        where: { id: input.actorUserId },
        select: { id: true, name: true },
      });
      let next: AppliedDeduction[];
      try {
        next = resolveDeductions({
          baseline: current,
          requested: input.deductions,
          defaultReason: reason,
          facts: {
            paidCents: grossCents,
            shippingChargeCents: await readShippingChargeCents(
              tx,
              tenantId,
              refund.saleId,
            ),
          },
          canEdit: true,
          actor: actor ? { id: actor.id, name: actor.name } : null,
          now: new Date(),
        }).deductions;
      } catch (error) {
        if (error instanceof RefundDeductionError) {
          throw deductionHttpError(error);
        }
        throw error;
      }
      const netCents = grossCents - sumDeductions(next);
      if (netCents < refund.settledCents) {
        throw refundHttpError(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'REFUND_NET_BELOW_SETTLED',
          { settledCents: refund.settledCents },
        );
      }
      const updated = await tx.saleRefund.update({
        where: { id: refund.id, tenantId },
        data: {
          amountCents: netCents,
          grossCents,
          deductions: next as unknown as Prisma.InputJsonArray,
          version: refund.version + 1,
        },
      });
      await tx.saleRefundEvent.create({
        data: {
          tenantId,
          saleRefundId: refund.id,
          action: 'DEDUCTIONS_CHANGED',
          actorUserId: actor?.id ?? input.actorUserId,
          actorName: actor?.name ?? null,
          reason,
          before: {
            deductions: current.map(({ kind, amountCents, percent }) => ({
              kind,
              amountCents,
              percent,
            })),
            netCents: refund.amountCents,
          },
          after: {
            deductions: next.map(({ kind, amountCents, percent }) => ({
              kind,
              amountCents,
              percent,
            })),
            netCents,
          },
        },
      });
      return refundView(updated);
    });
  }
}
