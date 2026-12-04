import { IsNumber, Min } from 'class-validator';
import { ManualPriceApprovalFieldsDto } from './manager-approval.dto';

/**
 * `PATCH /sales/drafts/:id/items/:itemId`. pos-manager-approval (L8): on a
 * custom-price or manually discounted line the new quantity re-runs the
 * manual price gate against the new tier reference, so the optional
 * `reason` + `approval` of the manual price routes are accepted here too.
 */
export class UpdateItemQuantityDto extends ManualPriceApprovalFieldsDto {
  @IsNumber()
  @Min(1)
  quantity: number;
}
