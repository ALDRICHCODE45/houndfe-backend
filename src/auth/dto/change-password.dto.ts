import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

/** D23 — POST /auth/password/change. Policy = user creation (min 8). */
export class ChangePasswordDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  currentPassword: string;

  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters' })
  newPassword: string;
}
