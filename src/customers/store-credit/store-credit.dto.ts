/**
 * bot-sale-cancel / T4 (S11, owner L5; doc 74 §8.1, §8.2) — request DTOs of
 * the store credit routes.
 */
import { Transform, Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  NotEquals,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** `POST /customers/:id/store-credit/adjustments` — ± amount, reason 1–500. */
export class StoreCreditAdjustmentDto {
  @IsInt()
  @NotEquals(0)
  @Min(-2_147_483_647)
  @Max(2_147_483_647)
  amountCents!: number;

  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}

/** `GET /customers/:id/store-credit/movements?cursor=&limit=` (1–50, 20). */
export class StoreCreditMovementsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}
