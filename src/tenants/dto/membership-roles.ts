import {
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsUUID,
  ValidateIf,
} from 'class-validator';

/**
 * D6 (ADMIN-SISTEMA-16) — a branch member may hold several roles, like
 * «Usuarios». Send `roleIds` (1..n, unique, roles of this sucursal). The single
 * `roleId` is kept for backward compatibility; send one of the two, not both.
 */
export class MembershipRolesDto {
  /** @deprecated Legacy single role; prefer `roleIds`. */
  @ValidateIf((o: MembershipRolesDto) => o.roleIds === undefined)
  @IsUUID()
  roleId?: string;

  @ValidateIf((o: MembershipRolesDto) => o.roleIds !== undefined)
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsUUID('all', { each: true })
  roleIds?: string[];
}
