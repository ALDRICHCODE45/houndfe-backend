import {
  IsArray,
  IsNumber,
  IsOptional,
  IsUUID,
  Max,
  Min,
  ValidateNested,
  ArrayMinSize,
} from 'class-validator';
import { Type } from 'class-transformer';

export class CartItemDto {
  @IsUUID()
  productId: string;

  @IsOptional()
  @IsUUID()
  variantId?: string;

  /**
   * bulk-selling / T3 (S8): whole units for ordinary products (a fraction is
   * the per-item `QUANTITY_INVALID` blocking code); kg / l with up to 3
   * decimals for a bulk product («0.75» = 750 g).
   */
  @IsNumber({ maxDecimalPlaces: 3, allowNaN: false, allowInfinity: false })
  @Min(0.001)
  @Max(2_147_483)
  quantity: number;
}

export class ValidateCartBodyDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CartItemDto)
  @ArrayMinSize(1)
  items: CartItemDto[];

  /**
   * F2.WU7 slice 4 — optional explicit `GlobalPriceList.id`; omission means
   * the tenant catalog default. Legacy `customer`/client pricing fields are
   * rejected by the global whitelist + forbidNonWhitelisted pipe.
   */
  @IsOptional()
  @IsUUID()
  priceListId?: string;
}
