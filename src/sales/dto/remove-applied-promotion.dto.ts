/**
 * Work Unit 6 — DELETE /sales/drafts/:id/promotions/:promotionId
 *
 * Removes an applied promotion from the current draft: an opted-in MANUAL
 * promotion is opted out (empty body, `update:Sale` only — unchanged); an
 * AUTOMATIC promotion is added to the per-draft veto set.
 *
 * pos-manager-approval / T2 (S4) — removing an AUTOMATIC promotion also
 * needs `delete:SalePromotion` and a `reason` (trimmed, 3–200 chars). The
 * field is optional here so the manual opt-out keeps its empty body; the
 * service answers `422 PROMOTION_EXCLUSION_REASON_REQUIRED` when an
 * automatic promotion is removed without it.
 */
import { Transform } from 'class-transformer';
import { IsOptional, IsString, Length } from 'class-validator';
import {
  MANUAL_PRICE_REASON_MAX,
  MANUAL_PRICE_REASON_MIN,
  trimReason,
} from './manager-approval.dto';

export class RemoveAppliedPromotionDto {
  @IsOptional()
  @Transform(trimReason)
  @IsString()
  @Length(MANUAL_PRICE_REASON_MIN, MANUAL_PRICE_REASON_MAX)
  reason?: string;
}
