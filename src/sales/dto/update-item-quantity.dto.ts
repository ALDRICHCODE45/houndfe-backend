import {
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { MAX_INT_QUANTITY } from '../../products/domain/bulk-quantity';
import { KG_TEXT } from './add-item.dto';
import { ManualPriceApprovalFieldsDto } from './manager-approval.dto';

/**
 * `PATCH /sales/drafts/:id/items/:itemId`. pos-manager-approval (L8): on a
 * custom-price or manually discounted line the new quantity re-runs the
 * manual price gate against the new tier reference, so the optional
 * `reason` + `approval` of the manual price routes are accepted here too.
 *
 * bulk-selling / T2 (S4) — exactly one of `quantity` (whole units, grams of a
 * bulk product or packs of a presentation line), `quantityKg` or
 * `amountCents` (bulk by-weight lines only).
 */
export class UpdateItemQuantityDto extends ManualPriceApprovalFieldsDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_INT_QUANTITY)
  quantity?: number;

  @IsOptional()
  @IsString()
  @Matches(KG_TEXT, {
    message: 'quantityKg must be a decimal with at most 3 decimals',
  })
  quantityKg?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_INT_QUANTITY)
  amountCents?: number;
}
