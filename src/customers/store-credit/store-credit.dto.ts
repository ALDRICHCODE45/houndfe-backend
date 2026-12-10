/**
 * bot-sale-cancel / T4 (S11, owner L5; doc 74 §8.1, §8.2) — request DTOs of
 * the store credit routes.
 */
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  NotEquals,
  ValidateNested,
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

/** The bank account of a payout: BANK_TRANSFER only (CLABE checked → 422). */
export class StoreCreditPayoutDestinationDto {
  @IsIn(['BANK_TRANSFER'])
  type!: 'BANK_TRANSFER';

  @IsString()
  clabe!: string;

  @Transform(trim)
  @IsString()
  @Length(2, 120)
  holderName!: string;
}

/**
 * `POST /customers/:id/store-credit/payouts` (doc 74 §8.3) — amount ≥ 1,
 * reason 1–500, the customer's bank account.
 */
export class StoreCreditPayoutDto {
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  amountCents!: number;

  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @IsObject()
  @ValidateNested()
  @Type(() => StoreCreditPayoutDestinationDto)
  destination!: StoreCreditPayoutDestinationDto;
}
