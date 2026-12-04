import { Transform, Type } from 'class-transformer';
import {
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import {
  MAX_MANUAL_PRICE_CENTS,
  MANUAL_PRICE_REASON_MAX,
  MANUAL_PRICE_REASON_MIN,
  ManagerApprovalDto,
  trimReason,
} from './manager-approval.dto';
export class OverrideItemPriceDto {
  @ValidateIf((o: OverrideItemPriceDto) => o.customPriceCents === undefined)
  @IsUUID()
  @IsOptional()
  priceListId?: string;

  @ValidateIf((o: OverrideItemPriceDto) => o.priceListId === undefined)
  @IsInt()
  @Min(1)
  @Max(MAX_MANUAL_PRICE_CENTS)
  @IsOptional()
  customPriceCents?: number;

  /** pos-manager-approval / L4 — audited reason (mandatory with approval). */
  @IsOptional()
  @Transform(trimReason)
  @IsString()
  @Length(MANUAL_PRICE_REASON_MIN, MANUAL_PRICE_REASON_MAX)
  reason?: string;

  /** pos-manager-approval / S2 — `{ approverUserId, pin }` beyond the threshold. */
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ManagerApprovalDto)
  approval?: ManagerApprovalDto;
}
