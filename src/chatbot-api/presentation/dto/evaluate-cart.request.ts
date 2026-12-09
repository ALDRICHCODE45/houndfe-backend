import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNumber,
  IsOptional,
  IsUUID,
  Max,
  Min,
  Matches,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class EvaluateCartItemRequestDto {
  @IsUUID()
  productId!: string;

  @IsOptional()
  @IsUUID()
  variantId?: string;

  @Type(() => Number)
  /**
   * bulk-selling / T3 (S8): whole units, or kg / l with up to 3 decimals for
   * a bulk product («0.75» = 750 g). A fraction for any other product is
   * 400 QUANTITY_INVALID.
   */
  @IsNumber({ maxDecimalPlaces: 3, allowNaN: false, allowInfinity: false })
  @Min(0.001)
  @Max(2_147_483)
  quantity!: number;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  unitPriceCents!: number;
}

export class EvaluateCartRequestDto {
  @ValidateIf(hasCustomerPhone)
  @Matches(/^[0-9]{1,10}$/)
  phoneCountryCode?: string;

  @ValidateIf(hasCustomerPhone)
  @Matches(/^[0-9]{1,20}$/)
  phone?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => EvaluateCartItemRequestDto)
  items!: EvaluateCartItemRequestDto[];
}

function hasCustomerPhone(input: EvaluateCartRequestDto): boolean {
  return input.phoneCountryCode !== undefined || input.phone !== undefined;
}
