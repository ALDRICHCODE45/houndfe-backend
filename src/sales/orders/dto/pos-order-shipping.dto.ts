/**
 * pos-orders-shipping / T2 — request bodies of the order shipping routes
 * (contract §2.1–§2.5, §11.1, §11.3). Shape errors are the standard 400;
 * the business codes of contract §10.5 (charge ≥ 0, reason 3–200, …) are
 * checked by the service, so those fields only need `@Allow()` here.
 */
import { Type } from 'class-transformer';
import {
  Allow,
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
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class SetFulfillmentDto {
  @IsIn(['CARRIER', 'OWN_ROUTE', 'STORE_PICKUP'])
  method!: 'CARRIER' | 'OWN_ROUTE' | 'STORE_PICKUP';

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  shippingAddressId?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Matches(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, {
    message: 'pickupBy must be a date YYYY-MM-DD',
  })
  pickupBy?: string | null;
}

export class PackageOverrideDto {
  @IsInt()
  @Min(1)
  @Max(1000)
  lengthCm!: number;

  @IsInt()
  @Min(1)
  @Max(1000)
  widthCm!: number;

  @IsInt()
  @Min(1)
  @Max(1000)
  heightCm!: number;

  @IsInt()
  @Min(1)
  @Max(1_500_000)
  weightGrams!: number;
}

export class QuoteShippingDto {
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(0)
  @Max(1_000_000_000)
  declaredValueCents?: number | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @ValidateNested()
  @Type(() => PackageOverrideDto)
  packageOverride?: PackageOverrideDto | null;

  /** 3–200 chars when packageOverride is sent (checked by the service). */
  @Allow()
  packageOverrideReason?: unknown;

  /**
   * ENVIOS-18 — price only the own route (zone charge): no packaging, no
   * origin, no provider call. 422 DELIVERY_METHOD_NOT_ALLOWED without an own
   * route for the zone.
   */
  @IsOptional()
  @IsBoolean()
  ownRouteOnly?: boolean;
}

export class InsuranceSelectionDto {
  @IsBoolean()
  enabled!: boolean;

  @IsBoolean()
  chargeToCustomer!: boolean;
}

export class ShippingSelectionDto {
  @IsString()
  @MaxLength(100)
  quoteId!: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(50)
  optionId?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsBoolean()
  ownRoute?: boolean | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @ValidateNested()
  @Type(() => InsuranceSelectionDto)
  insurance?: InsuranceSelectionDto | null;

  /**
   * L18 — confirmed carrier orders only: why the option changes, 3–200
   * chars (422 ADJUSTMENT_REASON_REQUIRED otherwise). Ignored on drafts.
   */
  @Allow()
  reason?: unknown;
}

export class ShippingChargeDto {
  /**
   * Whole cents ≥ 0 (422 SHIPPING_CHARGE_INVALID otherwise). Exclusive with
   * `preset` (400 SHIPPING_CHARGE_PRESET_INVALID when both or neither).
   */
  @Allow()
  chargeCents?: unknown;

  /**
   * shipping-support-policy / T2 (contract §5.2): FREE | PERCENT | AMOUNT |
   * DEFAULT, validated by the service (400 SHIPPING_CHARGE_PRESET_INVALID).
   */
  @Allow()
  preset?: unknown;

  /** T2 — PERCENT 1–100, AMOUNT cents ≥ 0; absent for FREE / DEFAULT. */
  @Allow()
  value?: unknown;

  /** 3–200 chars (422 ADJUSTMENT_REASON_REQUIRED otherwise). */
  @Allow()
  reason!: unknown;
}
