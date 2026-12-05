import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

/** D23 — POST /auth/password/reset. Policy = user creation (min 8). */
export class ResetPasswordDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  token: string;

  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters' })
  newPassword: string;
}
