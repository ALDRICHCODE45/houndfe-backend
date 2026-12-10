/**
 * bot-sale-cancel / T3 (S10; doc 74 §3, §5.5) — a refund destination on the
 * staff routes (`POST /sales/:id/cancel` `refundDestination`, `PATCH
 * /sales/refunds/:id/destination`). Same rules as the bot's: `BANK_TRANSFER`
 * needs `clabe` (checked by the service → 422 CLABE_INVALID) and `holderName`
 * (2–120 characters after trimming, else 400); `STORE_CREDIT` carries nothing
 * (T4: the remainder goes to the customer's store credit at once). Unknown
 * members are 400.
 */
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsString,
  Length,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

export class RefundDestinationDto {
  @IsIn(['BANK_TRANSFER', 'STORE_CREDIT'])
  type: 'BANK_TRANSFER' | 'STORE_CREDIT';

  @ValidateIf((dto: RefundDestinationDto) => dto.type === 'BANK_TRANSFER')
  @IsString()
  clabe?: string;

  @ValidateIf((dto: RefundDestinationDto) => dto.type === 'BANK_TRANSFER')
  @Transform(trim)
  @IsString()
  @Length(2, 120)
  holderName?: string;
}

/** `PATCH /sales/refunds/:refundId/destination` (doc 74 §5.5). */
export class PatchRefundDestinationDto {
  @IsInt()
  @Min(1)
  expectedVersion: number;

  /** 1–500 characters after trimming (history row). */
  @Transform(trim)
  @IsString()
  @Length(1, 500)
  reason: string;

  @ValidateNested()
  @Type(() => RefundDestinationDto)
  destination: RefundDestinationDto;
}
