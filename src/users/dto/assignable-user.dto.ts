export interface AssignableUserDto {
  id: string;
  name: string;
  /** ADMIN-SISTEMA-09 — only on GET /users/assignable. */
  email?: string;
}
