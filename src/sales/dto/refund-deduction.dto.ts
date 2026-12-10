/**
 * bot-sale-cancel / T2 (S12, owner L6; doc 74 §3.2, §5.4) — the deduction
 * items staff may send: on `POST /sales/:id/cancel` (`deductions[]`,
 * `removedDeductions[]`) and on `PATCH /sales/refunds/:id/deductions`.
 * Only the shape is checked here (unknown keys are 400 by the global pipe);
 * the domain (`resolveDeductions`) checks the kind-specific rules (MANUAL
 * amount ≥ 1, PERCENT 0.01–100 with 2 decimals), the permission and the
 * reasons, and recomputes SHIPPING / PERCENT amounts.
 */
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  DEDUCTION_NOTE_MAX,
  DEDUCTION_REASON_MAX,
  MAX_REFUND_DEDUCTIONS,
  REFUND_DEDUCTION_KINDS,
  type RefundDeductionKind,
} from '../domain/refund-deductions';

export class RefundDeductionItemDto {
  @IsIn(REFUND_DEDUCTION_KINDS)
  kind!: RefundDeductionKind;

  /** MANUAL only; ignored (recomputed) for SHIPPING / PERCENT. */
  @IsOptional()
  @IsInt()
  @Min(0)
  amountCents?: number;

  /** PERCENT only. */
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  percent?: number;

  @IsOptional()
  @IsString()
  @MaxLength(DEDUCTION_REASON_MAX)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(DEDUCTION_NOTE_MAX)
  note?: string;
}

export class RemovedRefundDeductionDto {
  @IsIn(REFUND_DEDUCTION_KINDS)
  kind!: RefundDeductionKind;

  @IsOptional()
  @IsString()
  @MaxLength(DEDUCTION_REASON_MAX)
  reason?: string;
}

/** `PATCH /sales/refunds/:refundId/deductions` (doc 74 §5.4). */
export class PatchRefundDeductionsDto {
  @IsInt()
  @Min(1)
  expectedVersion!: number;

  // Blank / missing is answered by the service (400
  // REFUND_DEDUCTION_REASON_REQUIRED); only the type is checked here.
  @IsString()
  @MaxLength(DEDUCTION_REASON_MAX)
  reason!: string;

  @IsArray()
  @ArrayMaxSize(MAX_REFUND_DEDUCTIONS)
  @ValidateNested({ each: true })
  @Type(() => RefundDeductionItemDto)
  deductions!: RefundDeductionItemDto[];

  /**
   * bot-sale-cancel / T3 (FE request; doc 74 §5.4) — optional, for symmetry
   * with the cancel / approve: each item names a deduction present before
   * the PATCH and absent from `deductions` (else 400
   * REFUND_DEDUCTION_INVALID), with its own reason (else 400
   * REFUND_DEDUCTION_REASON_REQUIRED), recorded per item in the history.
   * Omitted = the plain full replacement.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_REFUND_DEDUCTIONS)
  @ValidateNested({ each: true })
  @Type(() => RemovedRefundDeductionDto)
  removedDeductions?: RemovedRefundDeductionDto[];
}
