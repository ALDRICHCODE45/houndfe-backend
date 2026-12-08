/**
 * multi-axis-variants / T2 (S5) — axis editing on an existing product.
 * Name length mirrors `CreateProductAxisInlineDto` (50) and value length
 * mirrors `VariantOptionValueDto` (100); uniqueness, the 20-axis cap and the
 * "a value for every variant" rule are service rules with their own codes.
 */
import 'reflect-metadata';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { MAX_PRODUCT_AXES } from '../domain/variant-axes';

/** The value one existing variant takes on the new axis. */
export class NewAxisVariantValueDto {
  @IsUUID()
  variantId: string;

  @IsString()
  @MaxLength(100)
  value: string;
}

/** POST /products/:id/axes — the axis goes last; one value per variant. */
export class AddProductAxisDto {
  @IsString()
  @MaxLength(50)
  name: string;

  /** Required (non-empty) as soon as the product has variants. */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => NewAxisVariantValueDto)
  values?: NewAxisVariantValueDto[];
}

/** PATCH /products/:id/axes/:axisId. */
export class RenameProductAxisDto {
  @IsString()
  @MaxLength(50)
  name: string;
}

/** PUT /products/:id/axes/order — every axis id exactly once, new order. */
export class ReorderProductAxesDto {
  @IsArray()
  @ArrayMaxSize(MAX_PRODUCT_AXES + 1)
  @IsUUID('all', { each: true })
  axisIds: string[];
}
