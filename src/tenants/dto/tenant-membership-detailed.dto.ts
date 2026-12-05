export interface MemberRoleDto {
  id: string;
  name: string;
}

/**
 * One branch member (D6): one entry per person, with every role they hold in
 * the sucursal. `id`, `roleId`, `role` and `createdAt` come from the member's
 * first role row (oldest; ties by role name) and are kept for compatibility.
 * `id` is a membership id usable in PATCH / DELETE for the whole member.
 */
export interface TenantMemberDto {
  id: string;
  userId: string;
  tenantId: string;
  roleId: string;
  createdAt: Date;
  role: MemberRoleDto;
  roles: MemberRoleDto[];
}

export interface TenantMembershipDetailedDto extends TenantMemberDto {
  user: { id: string; email: string; name: string; isActive: boolean };
}
