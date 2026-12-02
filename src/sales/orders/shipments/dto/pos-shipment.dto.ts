/**
 * pos-orders-shipping / T4 — request bodies of the shipment routes
 * (contract §4.2, §4.3, §11.3). Shape errors are the standard 400; the
 * business rules (Carta Porte required by the provider, insurance details,
 * reconcile reason / tracking number) are checked by the service so they
 * answer the §10.5 codes.
 */
import { Transform, Type } from 'class-transformer';
import {
  Allow,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { LabelFormat } from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';

const LABEL_FORMAT_VALUES = ['thermal_4x6', 'letter'];

/**
 * A typed-in Carta Porte code is trimmed; a blank one means "not given"
 * (the origin defaults apply), never a 400. `null` stays `null`.
 */
const blankAsAbsent = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

export class CartaPorteDto {
  @Transform(blankAsAbsent)
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Matches(/^\d{8}$/, {
    message: 'satProductCode must be 8 digits (SAT catalog)',
  })
  satProductCode?: string | null;

  @Transform(blankAsAbsent)
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Matches(/^[A-Z0-9]{1,3}$/, {
    message: 'satUnitCode must be a SAT unit code (e.g. H87)',
  })
  satUnitCode?: string | null;

  /** Same rule as `defaultSkydropxPackageType` (1–10 A–Z / 0–9). */
  @Transform(blankAsAbsent)
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Matches(/^[A-Z0-9]{1,10}$/, {
    message: 'packageType must be 1–10 uppercase letters or digits',
  })
  packageType?: string | null;
}

/** Provider data only (§11.3): the declared value comes from the selection. */
export class ShipmentInsuranceDto {
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  @Max(99_999_999)
  commodityId?: number | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(255)
  commodityDescription?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsIn(['sender', 'recipient'])
  beneficiary?: 'sender' | 'recipient' | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsIn(['new', 'used'])
  condition?: 'new' | 'used' | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(64)
  nationality?: string | null;
}

export class ShipmentPickupDto {
  @Matches(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, {
    message: 'pickup.date must be a date YYYY-MM-DD',
  })
  date!: string;
}

export class PurchaseShipmentDto {
  @IsIn(LABEL_FORMAT_VALUES)
  labelFormat!: LabelFormat;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @ValidateNested()
  @Type(() => CartaPorteDto)
  cartaPorte?: CartaPorteDto | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @ValidateNested()
  @Type(() => ShipmentInsuranceDto)
  insurance?: ShipmentInsuranceDto | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @ValidateNested()
  @Type(() => ShipmentPickupDto)
  pickup?: ShipmentPickupDto | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(0)
  acceptCostCents?: number | null;
}

export class ReconcileShipmentDto {
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsIn(['purchased', 'not_purchased'])
  resolution?: 'purchased' | 'not_purchased' | null;

  /** Checked by the service (`TRACKING_NUMBER_REQUIRED`). */
  @Allow()
  trackingNumber?: string | null;

  /** Checked by the service (`RECONCILE_REASON_REQUIRED`, 3–200). */
  @Allow()
  reason?: string | null;
}

export class LabelQueryDto {
  @IsOptional()
  @IsIn(LABEL_FORMAT_VALUES)
  format?: LabelFormat;
}
