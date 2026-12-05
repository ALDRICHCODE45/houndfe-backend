import { Transform } from 'class-transformer';
import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';
import type { SaleCancelReason } from '../domain/sale.entity';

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
}
