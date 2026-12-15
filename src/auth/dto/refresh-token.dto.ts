import { IsString, IsNotEmpty, IsOptional, IsUUID } from 'class-validator';

export class RefreshTokenDto {
  @IsString()
  @IsNotEmpty()
  refreshToken: string;

  /**
   * doc 80 §3.4 (S7) — the branch to continue in when this refresh answers
   * 403 MEMBERSHIP_MOVED (the person was moved out of the token's branch).
   * Ignored on the normal refresh path.
   */
  @IsOptional()
  @IsUUID()
  targetTenantId?: string | null;
}
