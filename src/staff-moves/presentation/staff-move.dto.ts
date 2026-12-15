/**
 * move-user-customer / T6 (doc 80 §3.1-§3.3) — request shapes. Tenant and
 * role ids are opaque strings (never trusted: BranchAuthority and the move
 * decide). An empty `targetRoleIds` passes the shape on purpose so the move
 * answers 400 TARGET_ROLES_REQUIRED; `reason` is trimmed and checked 3-500
 * by the move (400 INVALID_ARGUMENT).
 */
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { OPEN_WORK_KINDS, type OpenWorkKind } from '../domain/staff-move-rules';

/** GET /users/:userId/move/eligibility?targetTenantId= */
export class StaffMoveEligibilityQueryDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetTenantId?: string;
}

/** POST /users/:userId/move/preview */
export class StaffMovePreviewDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetTenantId!: string;

  /** «Se queda en las dos»; omitted = false («Sale de Centro», S2). */
  @IsOptional()
  @IsBoolean()
  keepOrigin?: boolean;
}

export class StaffMoveResolutionDto {
  @IsIn(OPEN_WORK_KINDS)
  kind!: OpenWorkKind;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  id!: string;

  @IsIn(['REASSIGN', 'KEEP'])
  action!: 'REASSIGN' | 'KEEP';

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  toUserId?: string;
}

/** POST /users/:userId/move (Idempotency-Key). */
export class StaffMoveDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  token!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  targetTenantId!: string;

  @IsOptional()
  @IsBoolean()
  keepOrigin?: boolean;

  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  targetRoleIds!: string[];

  @IsString()
  @MaxLength(2000)
  reason!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => StaffMoveResolutionDto)
  resolutions?: StaffMoveResolutionDto[];
}
