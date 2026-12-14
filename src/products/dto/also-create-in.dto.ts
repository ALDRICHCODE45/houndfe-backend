/**
 * linked-products / T3 (S2, S3, S5, doc 75 §4.1-§4.2) — one target branch of
 * a copy: `alsoCreateIn[]` on POST /products and `targets[]` on
 * POST /product-links/copies share this shape.
 *
 * `overrides` is any CreateProductDto field except the stock and the variant
 * structure; it is a free object here and is validated field by field by
 * `assertCopyTargets` (src/product-links/copies/linked-copy-payload.ts), so
 * `quantity` / `lots` inside it answer 400 `LINKED_STOCK_NOT_PROPAGATED`
 * instead of a generic whitelist error. Per-variant `overrides.quantity` /
 * `.lots` are declared with `@Allow()` for the same reason.
 *
 * Lot DTO references are lazy (`@Type(() => …)`): create-product.dto.ts
 * imports this file for `alsoCreateIn`.
 */
import { Type } from 'class-transformer';
import {
  Allow,
  ArrayMaxSize,
  IsArray,
  IsDefined,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { CreateLotInlineDto } from './create-product.dto';

/** Exactly one of both (checked by assertCopyTargets). */
export class LinkedVariantRefDto {
  /** Position in the POST /products body `variants` (alsoCreateIn only). */
  @IsOptional()
  @IsInt()
  @Min(0)
  index?: number;

  /** A variant of the source product (copies of existing products). */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  sourceVariantId?: string;
}

/** Per-variant fields a branch may change (the structure is the source's). */
export class LinkedVariantOverridesDto {
  @IsOptional()
  @IsString()
  sku?: string;

  @IsOptional()
  @IsString()
  barcode?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  minQuantity?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  purchaseNetCostCents?: number | null;

  /** The variant's PUBLICO price in that branch. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  priceCents?: number;

  /** Never propagated: 400 LINKED_STOCK_NOT_PROPAGATED. */
  @Allow()
  quantity?: unknown;

  /** Never propagated: 400 LINKED_STOCK_NOT_PROPAGATED. */
  @Allow()
  lots?: unknown;
}

export class LinkedVariantTargetDto {
  @IsDefined()
  @ValidateNested()
  @Type(() => LinkedVariantRefDto)
  ref: LinkedVariantRefDto;

  /** Initial stock of that variant in that branch; empty / null = 0. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  initialStock?: number | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => LinkedVariantOverridesDto)
  overrides?: LinkedVariantOverridesDto;
}

export class AlsoCreateInTargetDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  tenantId: string;

  /** SAME = everything but the stock; CUSTOM = SAME + `overrides`. */
  @IsIn(['SAME', 'CUSTOM'])
  mode: 'SAME' | 'CUSTOM';

  @IsOptional()
  @IsObject()
  overrides?: Record<string, unknown>;

  /** Products without variants or lots; empty / null = 0. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  initialStock?: number | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => LinkedVariantTargetDto)
  variants?: LinkedVariantTargetDto[];

  /** Lot-tracked products: the branch's initial stock, as in the alta. */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateLotInlineDto)
  lots?: CreateLotInlineDto[];
}
