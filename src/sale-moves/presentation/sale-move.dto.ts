/**
 * move-sale / T1 (doc 79 §2, §3) — request shapes. A tenant id is an opaque
 * string (never trusted for access: BranchAuthority decides).
 */
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/** GET /sales/:id/move/eligibility?targetTenantId= */
export class MoveEligibilityQueryDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetTenantId?: string;
}

/**
 * move-sale / L14 (doc 79 §3.1) — GET /sales/:id/move/target-products. The
 * query rules (q trimmed 1–100, limit 1–50, cursor) are checked by the
 * service so they answer 400 INVALID_ARGUMENT; the shape here only bounds
 * the raw strings.
 */
export class MoveTargetProductsQueryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetTenantId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  q?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  cursor?: string;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  limit?: string;
}

/** POST /sales/:id/move/preview */
export class MovePreviewDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetTenantId!: string;
}

/** move-sale / T2 (doc 79 §4) — a line not linked in the target. */
export class MoveProductResolutionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  lineId!: string;

  @IsIn(['COPY', 'LINK_EXISTING'])
  mode!: 'COPY' | 'LINK_EXISTING';

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetProductId?: string;

  // move-sale / T4 (FE ask) — LINK_EXISTING of a variant line: the target
  // variant to pair it with (rules in the service: 400 RESOLUTION_INVALID).
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetVariantId?: string;
}

export class MoveCustomerResolutionDto {
  @IsIn(['LINKED', 'LINK_EXISTING', 'COPY', 'NO_CUSTOMER'])
  mode!: 'LINKED' | 'LINK_EXISTING' | 'COPY' | 'NO_CUSTOMER';

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetCustomerId?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  matchToken?: string;
}

export class MovePaymentMethodResolutionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  paymentId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetPaymentMethodId!: string;
}

/**
 * POST /sales/:id/move. `reason` is trimmed and checked 3–500 by the move
 * (400 INVALID_ARGUMENT); the shape here only bounds the body.
 */
export class MoveSaleDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetTenantId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetCashSessionId!: string;

  @IsString()
  @MaxLength(2000)
  reason!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  token!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => MoveProductResolutionDto)
  productResolutions?: MoveProductResolutionDto[];

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => MoveCustomerResolutionDto)
  customerResolution?: MoveCustomerResolutionDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => MovePaymentMethodResolutionDto)
  paymentMethodResolutions?: MovePaymentMethodResolutionDto[];
}
