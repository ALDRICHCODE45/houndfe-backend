import { Transform, Type } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { SaleCancelReason } from '../../../sales/domain/sale.entity';

/**
 * bot-sale-cancel / T1 (bot contract §4.3) — `refundDestination` is accepted
 * and validated from T1 (it is stored and required from T3): `type`
 * `BANK_TRANSFER` (`clabe` 18 digits, checked by the service → 422
 * CLABE_INVALID; `holderName` 2–120 characters after trimming) or
 * `STORE_CREDIT` (T4; before → 422 STORE_CREDIT_NOT_AVAILABLE). Unknown
 * members are 400 (the global pipe forbids them).
 */
export class CancelBotSaleRefundDestinationDto {
  @IsIn(['BANK_TRANSFER', 'STORE_CREDIT'])
  type: 'BANK_TRANSFER' | 'STORE_CREDIT';

  @ValidateIf(
    (dto: CancelBotSaleRefundDestinationDto) => dto.type === 'BANK_TRANSFER',
  )
  @IsString()
  clabe?: string;

  @ValidateIf(
    (dto: CancelBotSaleRefundDestinationDto) => dto.type === 'BANK_TRANSFER',
  )
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(2, 120)
  holderName?: string;
}

export class CancelBotSaleRequestDto {
  /** S1 — required: the cancel only reaches the sales of this customer. */
  @IsString()
  @Matches(/^[0-9]{1,10}$/)
  phoneCountryCode: string;

  @IsString()
  @Matches(/^[0-9]{1,20}$/)
  phone: string;

  @IsEnum([
    'CUSTOMER_REQUEST',
    'ORDER_ERROR',
    'OUT_OF_STOCK',
    'DUPLICATE_SALE',
    'OTHER',
  ])
  reason: SaleCancelReason;

  /** S1 — optional: omitted = the sale's cashier (`Sale.userId`). */
  @IsOptional()
  @IsUUID()
  cashierUserId?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => CancelBotSaleRefundDestinationDto)
  refundDestination?: CancelBotSaleRefundDestinationDto;
}
