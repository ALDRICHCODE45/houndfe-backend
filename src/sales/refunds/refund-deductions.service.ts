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
 * T3 (FE request) — optional `removedDeductions[]` {kind, reason}: each must
 * name a kind present before the PATCH and absent from the new list (else
 * 400 REFUND_DEDUCTION_INVALID {removedKind}; one item per kind), with its
 * own reason (blank → 400 REFUND_DEDUCTION_REASON_REQUIRED). The history row
 * records them per item (`after.removed[]` {kind, amountCents, percent,
 * reason}). Omitted = the plain full replacement, unchanged.
 *
 * The refund row is locked (`FOR UPDATE`, like a settlement) and the change
 * writes `amountCents` (= the new net), `deductions`, `version + 1` and one
 * DEDUCTIONS_CHANGED history row in one transaction. Unchanged items keep
 * their metadata (who / when / why).
 *
 * T4 (T3 verifier follow-up) — a new net equal to what was already returned
 * (> 0) leaves the refund SETTLED: for a bot sale the bot gets
 * `refund.settled` (once per refund), exactly as when the last settlement
 * reaches zero.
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
  type RemovedDeduction,
  type RequestedDeduction,
} from '../domain/refund-deductions';
import {
  deductionHttpError,
  readShippingChargeCents,
  refundHttpError,
} from './cancel-refund-policy';
import type { PermissionCheck } from '../../chatbot-requests/domain/resolve-permissions';
import { loadRefundView, type RefundView } from './refund-view';
import { enqueueRefundSettledIfBotSale } from './refund-settled-feed';

export interface PatchRefundDeductionsInput {
  refundId: string;
  actorUserId: string;
  expectedVersion: number;
  reason: string;
  deductions: RequestedDeduction[];
  /** T3 (FE request) — removed items with their own reason (optional). */
  removedDeductions?: RemovedDeduction[];
  /** T3 — the caller's ability (the customer phone of the refund view). */
  ability: PermissionCheck;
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
      // T4 (doc 74 §8.3) — a store credit payout has no sale and no
      // cancellation policy: nothing to deduct.
      if (refund.saleId === null || refund.origin === 'STORE_CREDIT_PAYOUT') {
        throw refundHttpError(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'REFUND_DEDUCTIONS_NOT_APPLICABLE',
        );
      }
      const saleId = refund.saleId;
      const grossCents = refund.grossCents ?? refund.amountCents;
      const current = readAppliedDeductions(refund.deductions);
      const actor = await tx.user.findUnique({
        where: { id: input.actorUserId },
        select: { id: true, name: true },
      });
      const removed = input.removedDeductions ?? [];
      let next: AppliedDeduction[];
      try {
        next = resolveDeductions({
          baseline: current,
          requested: input.deductions,
          removed,
          defaultReason: reason,
          facts: {
            paidCents: grossCents,
            shippingChargeCents: await readShippingChargeCents(
              tx,
              tenantId,
              saleId,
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
      const removedItems = removed.map((item) => {
        const removedReason = (item.reason ?? '').trim();
        if (removedReason.length === 0) {
          throw refundHttpError(
            HttpStatus.BAD_REQUEST,
            'REFUND_DEDUCTION_REASON_REQUIRED',
          );
        }
        const before = current.find((d) => d.kind === item.kind);
        const repeated =
          removed.filter((other) => other.kind === item.kind).length > 1;
        if (!before || repeated || next.some((d) => d.kind === item.kind)) {
          throw refundHttpError(
            HttpStatus.BAD_REQUEST,
            'REFUND_DEDUCTION_INVALID',
            { removedKind: item.kind },
          );
        }
        return {
          kind: before.kind,
          amountCents: before.amountCents,
          percent: before.percent ?? null,
          reason: removedReason,
        };
      });
      const netCents = grossCents - sumDeductions(next);
      if (netCents < refund.settledCents) {
        throw refundHttpError(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'REFUND_NET_BELOW_SETTLED',
          { settledCents: refund.settledCents },
        );
      }
      await tx.saleRefund.update({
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
            ...(removedItems.length > 0 ? { removed: removedItems } : {}),
          },
        },
      });
      // T4 (T3 verifier follow-up) — the edit itself settled it.
      if (refund.settledCents > 0 && netCents === refund.settledCents) {
        await enqueueRefundSettledIfBotSale(tx, tenantId, refund.id);
      }
      // T3 — the full refund object of doc 74 §5.1.
      const view = await loadRefundView(tx, tenantId, refund.id, input.ability);
      if (!view) throw new Error('refund vanished under its row lock');
      return view;
    });
  }
}
