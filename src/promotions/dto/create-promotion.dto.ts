import {
  IsString,
  IsBoolean,
  IsOptional,
  IsEnum,
  IsInt,
  Min,
  Max,
  MaxLength,
  IsArray,
  ValidateNested,
  IsDateString,
  IsUUID,
} from 'class-validator';
import { Type } from 'class-transformer';
import { MAX_PRODUCT_UNITS } from '../domain/promotion.entity';

// ============================================================
// Enum definitions (mirror domain types)
// ============================================================
export enum PromotionTypeEnum {
  PRODUCT_DISCOUNT = 'PRODUCT_DISCOUNT',
  ORDER_DISCOUNT = 'ORDER_DISCOUNT',
  BUY_X_GET_Y = 'BUY_X_GET_Y',
  ADVANCED = 'ADVANCED',
}

export enum PromotionMethodEnum {
  AUTOMATIC = 'AUTOMATIC',
  MANUAL = 'MANUAL',
}

export enum DiscountTypeEnum {
  PERCENTAGE = 'PERCENTAGE',
  FIXED = 'FIXED',
}

export enum PromotionTargetTypeEnum {
  CATEGORIES = 'CATEGORIES',
  BRANDS = 'BRANDS',
  PRODUCTS = 'PRODUCTS',
  VARIANTS = 'VARIANTS',
}

export enum CustomerScopeEnum {
  ALL = 'ALL',
  REGISTERED_ONLY = 'REGISTERED_ONLY',
  SPECIFIC = 'SPECIFIC',
}

export enum DayOfWeekEnum {
  MONDAY = 'MONDAY',
  TUESDAY = 'TUESDAY',
  WEDNESDAY = 'WEDNESDAY',
  THURSDAY = 'THURSDAY',
  FRIDAY = 'FRIDAY',
  SATURDAY = 'SATURDAY',
  SUNDAY = 'SUNDAY',
}

// ============================================================
// Nested DTOs for target items
// ============================================================
export class TargetItemDto {
  @IsEnum(PromotionTargetTypeEnum)
  targetType: PromotionTargetTypeEnum;

  @IsString()
  targetId: string;

  /**
   * bulk-selling L4 (9b-b) — optional pack target: a bulk presentation of
   * the product `targetId` (target type PRODUCTS; BUY_X_GET_Y / ADVANCED
   * only). The promotion then counts / rewards only lines of that pack.
   */
  @IsOptional()
  @IsUUID()
  presentationId?: string;
}

export class BuyTargetItemDto {
  @IsString()
  targetId: string;

  /**
   * bulk-selling L4 (9b-b) — optional pack target: a bulk presentation of
   * the product `targetId` (target type PRODUCTS; BUY_X_GET_Y / ADVANCED
   * only). The promotion then counts / rewards only lines of that pack.
   */
  @IsOptional()
  @IsUUID()
  presentationId?: string;
}

export class GetTargetItemDto {
  @IsString()
  targetId: string;

  /**
   * bulk-selling L4 (9b-b) — optional pack target: a bulk presentation of
   * the product `targetId` (target type PRODUCTS; BUY_X_GET_Y / ADVANCED
   * only). The promotion then counts / rewards only lines of that pack.
   */
  @IsOptional()
  @IsUUID()
  presentationId?: string;
}

// ============================================================
// Main create DTO
// ============================================================
export class CreatePromotionDto {
  // ── Shared required ──

  @IsString()
  @MaxLength(200)
  title: string;

  @IsEnum(PromotionTypeEnum)
  type: PromotionTypeEnum;

  @IsEnum(PromotionMethodEnum)
  method: PromotionMethodEnum;

  @IsOptional()
  @IsBoolean()
  botEligible?: boolean;

  // ── Dates (optional) ──

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;

  // ── Customer scope ──

  @IsOptional()
  @IsEnum(CustomerScopeEnum)
  customerScope?: CustomerScopeEnum;

  // ── PRODUCT_DISCOUNT + ORDER_DISCOUNT ──

  @IsOptional()
  @IsEnum(DiscountTypeEnum)
  discountType?: DiscountTypeEnum;

  @IsOptional()
  @IsInt()
  @Min(0)
  discountValue?: number;

  // ── ORDER_DISCOUNT only ──

  @IsOptional()
  @IsInt()
  @Min(0)
  minPurchaseAmountCents?: number;

  // ── PRODUCT_DISCOUNT + BUY_X_GET_Y ──

  @IsOptional()
  @IsEnum(PromotionTargetTypeEnum)
  appliesTo?: PromotionTargetTypeEnum;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TargetItemDto)
  targetItems?: TargetItemDto[];

  // ── BUY_X_GET_Y + ADVANCED ──

  @IsOptional()
  @IsInt()
  @Min(1)
  buyQuantity?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  getQuantity?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  getDiscountPercent?: number;

  // ── ADVANCED only ──

  @IsOptional()
  @IsEnum(PromotionTargetTypeEnum)
  buyTargetType?: PromotionTargetTypeEnum;

  @IsOptional()
  @IsEnum(PromotionTargetTypeEnum)
  getTargetType?: PromotionTargetTypeEnum;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BuyTargetItemDto)
  buyTargetItems?: BuyTargetItemDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => GetTargetItemDto)
  getTargetItems?: GetTargetItemDto[];

  // ── Capacity (all promotion types, optional) ──

  /**
   * Strict product-unit cap. Omit or send `null` for unlimited; when
   * present as a number it must be an integer in
   * `1..MAX_PRODUCT_UNITS`. `consumedProductUnits` is intentionally NOT
   * a request field — the claim ledger owns it, and the global
   * `forbidNonWhitelisted` pipe rejects any payload that tries to set it.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_PRODUCT_UNITS)
  maxProductUnits?: number | null;

  // ── Conditions ──

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  customerIds?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  priceListIds?: string[];

  @IsOptional()
  @IsArray()
  @IsEnum(DayOfWeekEnum, { each: true })
  daysOfWeek?: DayOfWeekEnum[];
}
