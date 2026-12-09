import {
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { MAX_INT_QUANTITY } from '../../products/domain/bulk-quantity';
import { KG_TEXT } from '../../sales/dto/add-item.dto';

/**
 * Body for `PATCH /quotations/drafts/:id/items/:itemId/quantity`.
 *
 * WU3 — Update the quantity of an existing item in a DRAFT quotation.
 * The entity's `updateItemQuantity` rejects `quantity < 1` (the spec
 * scenario "Quantity zero is rejected with 400" maps to a 400 via
 * `InvalidArgumentError` in the DomainExceptionFilter).
 *
 * bulk-selling / T2 (S9) — exactly one of `quantity`, `quantityKg` or
 * `amountCents` (the last two on bulk by-weight lines only).
 */
export class UpdateQuotationItemQuantityDto {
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
