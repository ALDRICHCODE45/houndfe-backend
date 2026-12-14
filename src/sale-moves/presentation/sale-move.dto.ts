/**
 * move-sale / T1 (doc 79 §2, §3) — request shapes. A tenant id is an opaque
 * string (never trusted for access: BranchAuthority decides).
 */
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/** GET /sales/:id/move/eligibility?targetTenantId= */
export class MoveEligibilityQueryDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetTenantId?: string;
}

/** POST /sales/:id/move/preview */
export class MovePreviewDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetTenantId!: string;
}
