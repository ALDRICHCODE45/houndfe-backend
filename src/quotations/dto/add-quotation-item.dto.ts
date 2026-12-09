import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { MAX_INT_QUANTITY } from '../../products/domain/bulk-quantity';
import { KG_TEXT } from '../../sales/dto/add-item.dto';

/**
 * Body for `POST /quotations/drafts/:id/items`.
 *
 * WU3 — Add an item to a DRAFT quotation. The service resolves the
 * product/variant via `ProductsService.getProductInfoForSale` and
 * snapshots the default PUBLICO price + display names. The
 * recompute pipeline (reprice + engine) re-resolves the price when
 * a price list is bound.
 *
 * No stock check — the spec requirement "Stock Checks Bypassed" is
 * enforced by the service's absence of `checkStockAvailability`.
 *
 * bulk-selling / T2 (S9) — same rules as the POS add-item: exactly one of
 * `quantity` (units, grams of a bulk product or packs of a presentation),
 * `quantityKg` or `amountCents` (bulk products only); `presentationId`
 * quotes packs of a presentation.
 */
export class AddQuotationItemDto {
  @IsString()
  productId!: string;

  @IsOptional()
  @IsString()
  variantId?: string | null;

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

  @IsOptional()
  @IsUUID()
  presentationId?: string;
}
