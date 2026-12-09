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

/** bulk-selling / T2 — decimal kg / l with at most 3 decimals ("0.4"). */
export const KG_TEXT = /^(0|[1-9][0-9]*)(\.[0-9]{1,3})?$/;

export class AddItemDto {
  @IsString()
  productId: string;

  @IsOptional()
  @IsString()
  variantId?: string | null;

  /**
   * Whole number: units (ordinary product), grams / millilitres (bulk
   * product) or packs (presentation line). bulk-selling / T2 — optional
   * because a bulk product may send `quantityKg` or `amountCents` instead;
   * exactly one of the three is required (400 QUANTITY_REQUIRED /
   * QUANTITY_AMBIGUOUS). A fraction is 400 (it used to fail later).
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_INT_QUANTITY)
  quantity?: number;

  /** bulk-selling / T2 (S4) — decimal kg / l of a bulk product ("0.4"). */
  @IsOptional()
  @IsString()
  @Matches(KG_TEXT, {
    message: 'quantityKg must be a decimal with at most 3 decimals',
  })
  quantityKg?: string;

  /**
   * bulk-selling / T2 (S4) — «$20 de croqueta»: grams = floor(amount × 1000
   * / price per kg).
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_INT_QUANTITY)
  amountCents?: number;

  /**
   * bulk-selling / T2 (S5) — sell a presentation of the bulk product:
   * `quantity` = packs; the line draws packs × base quantity from the parent.
   */
  @IsOptional()
  @IsUUID()
  presentationId?: string;

  /**
   * customer-pets / T3 (contract §4.2) — the pet this line is for. Absent: the
   * line keeps whatever pet it has; a uuid assigns it (new or stacked line);
   * `null` clears it.
   */
  @IsOptional()
  @IsUUID()
  petId?: string | null;
}
