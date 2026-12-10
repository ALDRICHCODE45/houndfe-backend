/**
 * bot-sale-cancel / T2 (S9, S12) — what a cancellation reads of the branch
 * and of the sale to compute the expected deductions and the approval mode,
 * on the caller's (transaction) client, plus the HTTP shape of a refused
 * deduction on the staff routes.
 *
 * The policy is read inside the cancel's transaction, so the deductions are
 * those of the settings in force when the cancellation runs (an approval
 * applies the policy of the approval moment, doc 74 §4.2).
 */
import { HttpException, HttpStatus } from '@nestjs/common';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  DEFAULT_POS_SETTINGS,
  type BotCancelSettings,
} from '../../pos-settings/domain/pos-settings';
import {
  RefundDeductionError,
  expectedDeductions,
  sumDeductions,
  type ExpectedDeduction,
  type RefundDeductionPolicy,
} from '../domain/refund-deductions';

type TenantClient = ReturnType<TenantPrismaService['getClient']>;

/** The four T2 keys of the branch (defaults without a settings row). */
export async function readBotCancelSettings(
  tx: TenantClient,
  tenantId: string,
): Promise<BotCancelSettings> {
  const row = await tx.tenantPosSettings.findUnique({
    where: { tenantId },
    select: {
      botCancelMode: true,
      botCancelApprovalThresholdCents: true,
      botCancelApprovalReminderHours: true,
      refundDeductionType: true,
      refundDeductionPercent: true,
    },
  });
  if (!row) {
    return {
      botCancelMode: DEFAULT_POS_SETTINGS.botCancelMode,
      botCancelApprovalThresholdCents: null,
      botCancelApprovalReminderHours:
        DEFAULT_POS_SETTINGS.botCancelApprovalReminderHours,
      refundDeductionPolicy: { ...DEFAULT_POS_SETTINGS.refundDeductionPolicy },
    };
  }
  return {
    botCancelMode: row.botCancelMode,
    botCancelApprovalThresholdCents: row.botCancelApprovalThresholdCents,
    botCancelApprovalReminderHours: row.botCancelApprovalReminderHours,
    refundDeductionPolicy: {
      type: row.refundDeductionType,
      percent:
        row.refundDeductionType === 'PERCENT' &&
        row.refundDeductionPercent !== null
          ? Number(row.refundDeductionPercent)
          : null,
    },
  };
}

/** The sale's charged shipping (`sales.shippingChargeCents`, 0 if none). */
export async function readShippingChargeCents(
  tx: TenantClient,
  tenantId: string,
  saleId: string,
): Promise<number> {
  const row = await tx.sale.findFirst({
    where: { tenantId, id: saleId },
    select: { shippingChargeCents: true },
  });
  return row?.shippingChargeCents ?? 0;
}

export interface RefundPreview {
  paidCents: number;
  expectedDeductions: ExpectedDeduction[];
  expectedNetCents: number;
  policy: RefundDeductionPolicy;
}

/** The expected deductions of cancelling now (`paidCents` = the gross). */
export async function computeRefundPreview(
  tx: TenantClient,
  tenantId: string,
  saleId: string,
  paidCents: number,
  settings?: BotCancelSettings,
): Promise<RefundPreview> {
  // T2 verifier follow-up — the gross is exactly what `Sale.cancel` refunds
  // (`refundedCents = max(paidCents, 0)`), for every origin, so the preview
  // (cancel-preview, the 202 refundPreview, the inbox decision) is what the
  // cancellation writes.
  paidCents = Math.max(0, paidCents);
  const policy = (settings ?? (await readBotCancelSettings(tx, tenantId)))
    .refundDeductionPolicy;
  const expected = expectedDeductions(policy, {
    paidCents,
    shippingChargeCents:
      paidCents > 0 ? await readShippingChargeCents(tx, tenantId, saleId) : 0,
  });
  return {
    paidCents,
    expectedDeductions: expected,
    expectedNetCents: Math.max(0, paidCents - sumDeductions(expected)),
    policy,
  };
}

const DEDUCTION_STATUS: Record<RefundDeductionError['code'], HttpStatus> = {
  REFUND_DEDUCTION_FORBIDDEN: HttpStatus.FORBIDDEN,
  REFUND_DEDUCTION_REASON_REQUIRED: HttpStatus.BAD_REQUEST,
  REFUND_DEDUCTION_INVALID: HttpStatus.BAD_REQUEST,
  DEDUCTIONS_EXCEED_GROSS: HttpStatus.UNPROCESSABLE_ENTITY,
};

/** The HTTP status of a refused deduction (staff routes and the inbox). */
export const deductionErrorStatus = (error: RefundDeductionError) =>
  DEDUCTION_STATUS[error.code];

/**
 * A refused refund operation on the staff `/sales` routes: the code-only
 * envelope (`{statusCode, error, message}`, `error === message`) plus its
 * details (`grossCents` of DEDUCTIONS_EXCEED_GROSS, `currentVersion` of
 * VERSION_CONFLICT, …). bot-sale-cancel / T3 — every detail goes under
 * `details`; it stays mirrored at the root for the T2 readers.
 */
export function refundHttpError(
  status: HttpStatus,
  code: string,
  details: Record<string, unknown> = {},
): HttpException {
  return new HttpException(
    {
      statusCode: status,
      error: code,
      message: code,
      ...details,
      ...(Object.keys(details).length > 0 ? { details } : {}),
    },
    status,
  );
}

export const deductionHttpError = (error: RefundDeductionError) =>
  refundHttpError(deductionErrorStatus(error), error.code, error.details);
