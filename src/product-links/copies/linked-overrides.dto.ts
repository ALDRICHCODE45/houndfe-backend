/**
 * linked-products / T3 (doc 75 §4.1) — validation class of a target's
 * product-level `overrides`: any CreateProductDto field with its own rules,
 * except the stock (`quantity`, `lots`: 400 LINKED_STOCK_NOT_PROPAGATED,
 * checked before this class runs) and the variant structure (`axes`,
 * `variants`, `hasVariants`), which is always the source's. Lives outside
 * src/products/dto so create-product.dto.ts ↔ also-create-in.dto.ts never
 * evaluate a mapped type over a half-loaded class.
 */
import { OmitType, PartialType } from '@nestjs/mapped-types';
import { CreateProductDto } from '../../products/dto/create-product.dto';

export class LinkedProductOverridesDto extends PartialType(
  OmitType(CreateProductDto, [
    'quantity',
    'lots',
    'axes',
    'variants',
    'hasVariants',
    'alsoCreateIn',
  ] as const),
) {}
