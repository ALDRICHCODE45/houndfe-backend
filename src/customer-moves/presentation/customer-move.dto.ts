/**
 * move-user-customer / T7 (doc 80 §4.1-§4.3) — request shapes. Tenant and
 * customer ids are opaque strings (never trusted: BranchAuthority and the
 * move decide); `reason` is trimmed and checked 3-500 by the move (400
 * INVALID_ARGUMENT); `onDuplicate` is checked against the mode and the
 * target matches by the move (400 INVALID_ARGUMENT).
 */
import { Type } from 'class-transformer';
import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/** GET /customers/:id/move/eligibility?targetTenantId= */
export class CustomerMoveEligibilityQueryDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetTenantId?: string;
}

/** POST /customers/:id/move/preview */
export class CustomerMovePreviewDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetTenantId!: string;
}

export class CustomerMoveOnDuplicateDto {
  @IsIn(['CREATE_NEW', 'LINK_EXISTING'])
  action!: 'CREATE_NEW' | 'LINK_EXISTING';

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  customerId?: string;
}

/** POST /customers/:id/move (Idempotency-Key). */
export class CustomerMoveDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  token!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetTenantId!: string;

  @IsString()
  @MaxLength(2000)
  reason!: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => CustomerMoveOnDuplicateDto)
  onDuplicate?: CustomerMoveOnDuplicateDto;
}
