import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import {
  MANUAL_PRICE_REASON_MAX,
  MANUAL_PRICE_REASON_MIN,
  ManagerApprovalDto,
  trimReason,
} from './manager-approval.dto';
export class ApplyItemDiscountDto {
  @IsIn(['amount', 'percentage'])
  type!: 'amount' | 'percentage';

  @ValidateIf((o: ApplyItemDiscountDto) => o.type === 'amount')
  @IsInt()
  @Min(1)
  @IsOptional()
  amountCents?: number;

  @ValidateIf((o: ApplyItemDiscountDto) => o.type === 'percentage')
  @IsInt()
  @Min(1)
  @Max(99)
  @IsOptional()
  percent?: number;

  @IsOptional()
  @IsString()
  discountTitle?: string;

  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsIn(['replace', 'skip'])
  strategy?: 'replace' | 'skip';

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
