import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import type { SaleCancelReason } from '../domain/sale.entity';
import { MAX_REFUND_DEDUCTIONS } from '../domain/refund-deductions';
import {
  RefundDeductionItemDto,
  RemovedRefundDeductionDto,
} from './refund-deduction.dto';
import { RefundDestinationDto } from './refund-destination.dto';

/** audit-fixes D8 — longest free-text note stored next to the reason. */
export const CANCEL_NOTE_MAX_LENGTH = 500;

/** Trim a string note; a blank one is no note. Non-strings pass through so
 *  `@IsString` rejects them. */
const trimNote = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

export class CancelSaleDto {
  @IsEnum([
    'CUSTOMER_REQUEST',
    'ORDER_ERROR',
    'OUT_OF_STOCK',
    'DUPLICATE_SALE',
    'OTHER',
  ])
  reason: SaleCancelReason;

  /**
   * audit-fixes D8 — optional free text typed beside `reason` (e.g. for
   * `OTHER`). Trimmed; blank = none; at most 500 characters. Stored on
   * `sales.cancelNote` and returned by `GET /sales/:id`.
   */
  @IsOptional()
  @Transform(trimNote)
  @IsString()
  @MaxLength(CANCEL_NOTE_MAX_LENGTH)
  cancelNote?: string;

  /**
   * bot-sale-cancel / T2 (S12, doc 74 §3.2) — optional. Omitted = the
   * branch policy's expected deductions as they are. A different list needs
   * `update:RefundDeduction` (403 REFUND_DEDUCTION_FORBIDDEN) and a `reason`
   * on every changed / added item (400 REFUND_DEDUCTION_REASON_REQUIRED).
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_REFUND_DEDUCTIONS)
  @ValidateNested({ each: true })
  @Type(() => RefundDeductionItemDto)
  deductions?: RefundDeductionItemDto[];

  /**
   * Expected items the caller removes, each with its reason (a removal
   * without one is 400 REFUND_DEDUCTION_REASON_REQUIRED). Without
   * `deductions`, the expected list minus these kinds is applied.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_REFUND_DEDUCTIONS)
  @ValidateNested({ each: true })
  @Type(() => RemovedRefundDeductionDto)
  removedDeductions?: RemovedRefundDeductionDto[];

  /**
   * bot-sale-cancel / T3 (S10, doc 74 §3) — optional: where the refund goes
   * (`BANK_TRANSFER` with CLABE + holder; `STORE_CREDIT`, T4: settled into
   * the customer's store credit at once, 422 STORE_CREDIT_CUSTOMER_REQUIRED
   * without customer). Omitted = no destination (paid at the
   * counter, as before). Not part of the cancel's idempotency hash.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => RefundDestinationDto)
  refundDestination?: RefundDestinationDto;
}
