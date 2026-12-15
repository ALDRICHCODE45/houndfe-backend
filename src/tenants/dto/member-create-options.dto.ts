/**
 * move-user-customer / T5 (S8; doc 80 §5.1) — response of
 * GET /admin/users/create-options: the active sucursales where the caller can
 * create members (`create:TenantMembership` there; every active one for a
 * super admin), the session sucursal first with `isCurrent: true`, the rest by
 * name. Each lists ALL its roles (by name); `grantable` is false for a role
 * carrying a permission the caller lacks in that sucursal (sending it to
 * POST /admin/users answers 403 ROLE_NOT_GRANTABLE).
 */
export class MemberCreateRoleOptionDto {
  id!: string;
  name!: string;
  grantable!: boolean;
}

export class MemberCreateBranchOptionDto {
  tenantId!: string;
  name!: string;
  isCurrent!: boolean;
  roles!: MemberCreateRoleOptionDto[];
}

export class MemberCreateOptionsDto {
  branches!: MemberCreateBranchOptionDto[];
}
