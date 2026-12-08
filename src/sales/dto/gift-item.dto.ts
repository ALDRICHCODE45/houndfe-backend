/**
 * zero-price-lines / S4 — body of `POST /sales/drafts/:id/items/:itemId/gift`
 * («Regalar»). `approval` is mandatory (same shape and verification as every
 * manager approval: `validate:PriceOverride` + PIN with lockout); `reason`
 * is optional (trimmed, 3–200 chars when sent).
 */
import { Transform, Type } from 'class-transformer';
import {
  IsDefined,
  IsObject,
  IsOptional,
  IsString,
  Length,
  ValidateNested,
} from 'class-validator';
import {
  MANUAL_PRICE_REASON_MAX,
  MANUAL_PRICE_REASON_MIN,
  ManagerApprovalDto,
  trimReason,
} from './manager-approval.dto';

export class GiftItemDto {
  @IsDefined({ message: 'approval is required' })
  @IsObject()
  @ValidateNested()
  @Type(() => ManagerApprovalDto)
  approval!: ManagerApprovalDto;

  @IsOptional()
  @Transform(trimReason)
  @IsString()
  @Length(MANUAL_PRICE_REASON_MIN, MANUAL_PRICE_REASON_MAX)
  reason?: string;
}
