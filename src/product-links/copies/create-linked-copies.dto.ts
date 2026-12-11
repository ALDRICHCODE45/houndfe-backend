/**
 * linked-products / T3 (doc 75 §4.2) — body of POST /product-links/copies
 * («Copiar a», also in bulk): per source product of the session branch, the
 * same target shape as `alsoCreateIn` (variants by `ref.sourceVariantId`).
 */
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import { AlsoCreateInTargetDto } from '../../products/dto/also-create-in.dto';

export class LinkedCopyItemDto {
  @IsUUID()
  sourceProductId: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => AlsoCreateInTargetDto)
  targets: AlsoCreateInTargetDto[];
}

export class CreateLinkedCopiesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => LinkedCopyItemDto)
  items: LinkedCopyItemDto[];
}
