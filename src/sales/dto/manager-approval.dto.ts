/**
 * pos-manager-approval / T1 (S2 + L4) — shared fields of the manual price
 * routes (PATCH /sales/drafts/:id/items/:itemId/price,
 * PATCH /sales/drafts/:id/items/:itemId/discount, PATCH /sales/drafts/:id/discount).
 *
 *   reason    optional, trimmed, 3–200 chars; stored on the audit row of every
 *             manual change, mandatory when an approval is required
 *             (APPROVAL_REASON_REQUIRED).
 *   approval  optional `{ approverUserId, pin }`; only read when the change
 *             lowers the line more than the sucursal threshold.
 *
 * Validation messages are fixed strings and the global pipe hides values, so
 * the PIN is never echoed back.
 */
import { Transform, Type, type TransformFnParams } from 'class-transformer';
import {
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { APPROVAL_PIN_PATTERN } from '../../auth/domain/value-objects/hashed-pin.value-object';

/**
 * Verify fix (L8) — highest manual unit price accepted (1,000,000.00 MXN).
 * Keeps prices far inside INT4 and the audit percent inside DECIMAL(12,2).
 */
export const MAX_MANUAL_PRICE_CENTS = 100_000_000;

export const MANUAL_PRICE_REASON_MIN = 3;
export const MANUAL_PRICE_REASON_MAX = 200;

export const trimReason = ({ value }: TransformFnParams): unknown =>
  typeof value === 'string' ? value.trim() : value;

export class ManagerApprovalDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  approverUserId!: string;

  @IsString({ message: 'approval.pin must be 4 to 6 digits' })
  @Matches(APPROVAL_PIN_PATTERN, {
    message: 'approval.pin must be 4 to 6 digits',
  })
  pin!: string;
}

/**
 * Verify fix (L8) — the same optional `reason` + `approval` pair for routes
 * that do not change a price themselves but re-check a manual one:
 * `PATCH /sales/drafts/:id/items/:itemId` (quantity on a custom-price or
 * manually discounted line) and `POST /quotations/:id/convert-to-sale`.
 */
export class ManualPriceApprovalFieldsDto {
  @IsOptional()
  @Transform(trimReason)
  @IsString()
  @Length(MANUAL_PRICE_REASON_MIN, MANUAL_PRICE_REASON_MAX)
  reason?: string;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ManagerApprovalDto)
  approval?: ManagerApprovalDto;
}
