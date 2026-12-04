/**
 * pos-manager-approval / T2 (S4) —
 * POST /sales/drafts/:id/promotions/:promotionId/restore
 *
 * Re-applies a promotion removed from the draft (drops the veto). Optional
 * `reason` (trimmed, 3–200 chars) stored on the RESTORED audit row.
 */
import { Transform } from 'class-transformer';
import { IsOptional, IsString, Length } from 'class-validator';
import {
  MANUAL_PRICE_REASON_MAX,
  MANUAL_PRICE_REASON_MIN,
  trimReason,
} from './manager-approval.dto';

export class RestoreExcludedPromotionDto {
  @IsOptional()
  @Transform(trimReason)
  @IsString()
  @Length(MANUAL_PRICE_REASON_MIN, MANUAL_PRICE_REASON_MAX)
  reason?: string;
}
