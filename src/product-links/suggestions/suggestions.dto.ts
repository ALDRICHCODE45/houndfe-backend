/**
 * linked-products / T9 (doc 75 §6.1, §6.5) — query / body shapes of the
 * suggestion and dismissal routes. Validated by the global pipe (400 before
 * anything is read or written).
 */
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDefined,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export const MAX_DISMISS_PAIRS = 200;

const toBoolean = ({ value }: { value: unknown }) =>
  value === 'true' ? true : value === 'false' ? false : value;

const toList = ({ value }: { value: unknown }) =>
  typeof value === 'string'
    ? value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : value;

export class SuggestionsQueryDto {
  /** Comma separated; omitted = every branch where you can read products. */
  @IsOptional()
  @Transform(toList)
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  tenantIds?: string[];

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  includePossible?: boolean;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  includeDismissed?: boolean;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  onlyUnlinked?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class PairSideDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  tenantId: string;

  @IsUUID()
  productId: string;
}

export class DismissPairDto {
  @IsDefined()
  @ValidateNested()
  @Type(() => PairSideDto)
  a: PairSideDto;

  @IsDefined()
  @ValidateNested()
  @Type(() => PairSideDto)
  b: PairSideDto;
}

export class DismissPairsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_DISMISS_PAIRS)
  @ValidateNested({ each: true })
  @Type(() => DismissPairDto)
  pairs: DismissPairDto[];
}

export class ListDismissalsQueryDto {
  @IsUUID()
  productId: string;
}
