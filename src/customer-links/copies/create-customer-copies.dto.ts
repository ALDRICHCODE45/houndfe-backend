/**
 * linked-customers / T3 (doc 76 §4.1) — body of POST /customer-links/copies
 * («Copiar a», also in bulk): per source customer of the session branch, the
 * target branches with what to copy and what to do with a duplicate there.
 */
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { MAX_COPY_ITEMS, MAX_COPY_TARGETS } from './customer-copy-payload';
import { ON_DUPLICATE, type OnDuplicate } from './customer-copy.types';

export class CustomerCopyIncludeDto {
  @IsOptional()
  @IsBoolean()
  data?: boolean;

  @IsOptional()
  @IsBoolean()
  fiscal?: boolean;

  @IsOptional()
  @IsBoolean()
  commercial?: boolean;

  @IsOptional()
  @IsBoolean()
  notes?: boolean;

  @IsOptional()
  @IsBoolean()
  addresses?: boolean;

  @IsOptional()
  @IsBoolean()
  pets?: boolean;
}

export class CustomerCopyTargetDto {
  @IsString()
  @MinLength(1)
  tenantId: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => CustomerCopyIncludeDto)
  include?: CustomerCopyIncludeDto;

  @IsOptional()
  @IsIn(ON_DUPLICATE)
  onDuplicate?: OnDuplicate;
}

export class CustomerCopyItemDto {
  @IsUUID()
  sourceCustomerId: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_COPY_TARGETS)
  @ValidateNested({ each: true })
  @Type(() => CustomerCopyTargetDto)
  targets: CustomerCopyTargetDto[];
}

export class CreateCustomerCopiesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_COPY_ITEMS)
  @ValidateNested({ each: true })
  @Type(() => CustomerCopyItemDto)
  items: CustomerCopyItemDto[];
}
