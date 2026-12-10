/**
 * bot-sale-cancel / T3 (doc 74 §5.2) — `GET /sales/refunds` query: the sales
 * pagination (`page` from 1, `limit` 1–100, default 20) and the filters. An
 * unknown value is 400.
 */
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
} from 'class-validator';

export const REFUND_LIST_STATUSES = [
  'OPEN',
  'PENDING',
  'PARTIALLY_SETTLED',
  'SETTLED',
  'ALL',
] as const;
export type RefundListStatus = (typeof REFUND_LIST_STATUSES)[number];

export const REFUND_LIST_DESTINATIONS = [
  'BANK_TRANSFER',
  'STORE_CREDIT',
  'NONE',
] as const;
export type RefundListDestination = (typeof REFUND_LIST_DESTINATIONS)[number];

export const REFUND_LIST_CHANNELS = ['BOT', 'POS', 'SYSTEM'] as const;
export type RefundListChannel = (typeof REFUND_LIST_CHANNELS)[number];

export class ListRefundsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;

  /** `OPEN` (default) = PENDING + PARTIALLY_SETTLED. */
  @IsOptional()
  @IsIn(REFUND_LIST_STATUSES)
  status: RefundListStatus = 'OPEN';

  /** `NONE` = refunds without destination. */
  @IsOptional()
  @IsIn(REFUND_LIST_DESTINATIONS)
  destination?: RefundListDestination;

  @IsOptional()
  @IsIn(REFUND_LIST_CHANNELS)
  canceledVia?: RefundListChannel;

  /** Folio, customer name or phone digits; 1–100 characters (trimmed). */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(1, 100)
  q?: string;
}
