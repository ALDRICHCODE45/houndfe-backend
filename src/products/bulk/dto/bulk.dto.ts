/**
 * bulk-selling / T1 — bodies of POST /products/:id/bulk (S2) and the
 * presentation routes (S5). The global pipe forbids unknown keys (400).
 *
 * Presentation quantity: exactly one of `baseQuantity` (integer base units:
 * grams / millilitres) or `baseQuantityKg` (decimal kg / l text, up to 3
 * decimals, e.g. "0.4"); the service enforces "exactly one" on create.
 */
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { MAX_INT_QUANTITY } from '../../domain/bulk-quantity';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Decimal kg / l with at most 3 decimals ("0.4", "1.250"). */
const KG_TEXT = /^(0|[1-9][0-9]*)(\.[0-9]{1,3})?$/;

export class ConvertBulkDto {
  @IsBoolean()
  soldInBulk!: boolean;

  /** Optional optimistic check against the product's `stockVersion`. */
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedVersion?: number;
}

export class CreatePresentationDto {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  name!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_INT_QUANTITY)
  baseQuantity?: number;

  @IsOptional()
  @IsString()
  @Matches(KG_TEXT, {
    message: 'baseQuantityKg must be a decimal with at most 3 decimals',
  })
  baseQuantityKg?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  @Max(MAX_INT_QUANTITY)
  fixedPriceCents?: number | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(64)
  sku?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  barcode?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  variantId?: string | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_INT_QUANTITY)
  position?: number;
}

export class UpdatePresentationDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  name?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_INT_QUANTITY)
  baseQuantity?: number;

  @IsOptional()
  @IsString()
  @Matches(KG_TEXT, {
    message: 'baseQuantityKg must be a decimal with at most 3 decimals',
  })
  baseQuantityKg?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  @Max(MAX_INT_QUANTITY)
  fixedPriceCents?: number | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(64)
  sku?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  barcode?: string | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_INT_QUANTITY)
  position?: number;

  /** `false` restores an archived presentation; `true` archives it. */
  @IsOptional()
  @IsBoolean()
  archived?: boolean;
}

export class ListPresentationsQueryDto {
  @IsOptional()
  @IsIn(['exclude', 'include', 'only'])
  archived?: 'exclude' | 'include' | 'only';
}
