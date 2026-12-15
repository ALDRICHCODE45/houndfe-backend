import { Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsEmail,
  IsNotEmpty,
  IsString,
  IsUUID,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

/**
 * move-user-customer / T5 (S8; doc 80 §5.2) — one sucursal of the new user:
 * 1..n unique roles of THAT sucursal that the caller can grant there.
 */
export class CreateUserMembershipDto {
  @IsUUID()
  tenantId!: string;

  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsUUID('all', { each: true })
  roleIds!: string[];
}

/**
 * POST /admin/users. Send ONE of:
 *  - `memberships` (doc 80 §5.2): 1..n sucursales, none repeated, each with
 *    1..n roles. User and every membership are written in one transaction;
 *    per-sucursal errors carry `tenantId` (TENANT_ACCESS_DENIED,
 *    INSUFFICIENT_PERMISSIONS_IN_TARGET_TENANT, ROLE_TENANT_MISMATCH,
 *    ROLE_NOT_GRANTABLE). Options: GET /admin/users/create-options.
 *  - `roleId` (legacy): one role of the session sucursal; same as today,
 *    errors included (a super admin without a sucursal creates the account
 *    only).
 * Both at once → 400 INVALID_TENANT_ROLE_SET; neither → 400 (validation).
 */
export class CreateUserDto {
  @IsEmail()
  email: string;

  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters' })
  password: string;

  @IsString()
  @IsNotEmpty()
  name: string;

  /** @deprecated Legacy single role of the session sucursal; prefer `memberships`. */
  @ValidateIf((o: CreateUserDto) => o.memberships === undefined)
  @IsUUID()
  roleId?: string;

  @ValidateIf((o: CreateUserDto) => o.memberships !== undefined)
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => CreateUserMembershipDto)
  memberships?: CreateUserMembershipDto[];
}
