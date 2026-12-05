import { IsInt, Max, Min } from 'class-validator';
import {
  MAX_MANUAL_PRICE_CENTS,
  ManualPriceApprovalFieldsDto,
} from '../../sales/dto/manager-approval.dto';

/**
 * Body for `PATCH /quotations/drafts/:id/items/:itemId/price`.
 *
 * WU3 — Override the unit price of an existing item in a DRAFT
 * quotation. The service sets `priceSource = 'CUSTOM'` so subsequent
 * recomputes skip the line (sticky). The unit price is an integer
 * (cents) — `@Min(1)` rejects zero/negative prices; `@Max` caps it like
 * the POS manual price (pos-manager-approval L8, 100,000,000 cents).
 *
 * audit D17 / COT-07 — the same optional `reason` + `approval
 * { approverUserId, pin }` pair as the POS manual price routes: required
 * (422 APPROVAL_REQUIRED / APPROVAL_REASON_REQUIRED) only when the new price
 * lowers the line more than the sucursal approval threshold.
 */
export class OverrideQuotationItemPriceDto extends ManualPriceApprovalFieldsDto {
  @IsInt()
  @Min(1)
  @Max(MAX_MANUAL_PRICE_CENTS)
  unitPriceCents!: number;
}
