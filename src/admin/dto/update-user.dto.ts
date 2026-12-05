import { Transform } from 'class-transformer';
import {
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEmail,
  IsNotEmpty,
  IsString,
  IsUUID,
  MinLength,
  ValidateIf,
} from 'class-validator';

export class UpdateUserDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  // Omission is allowed; explicit null and non-string inputs must fail.
  @ValidateIf((_object, value) => value !== undefined)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsString()
  @IsEmail()
  email?: string;

  @ValidateIf((_object, value) => value !== undefined)
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsUUID('all', { each: true })
  roleIds?: string[];

  /**
   * ADMIN-SISTEMA-03 — reactivate (`true`) or deactivate (`false`). Changing
   * it also needs `delete:User`; deactivating revokes the user's sessions.
   */
  @ValidateIf((_object, value) => value !== undefined)
  @IsBoolean()
  isActive?: boolean;

  /**
   * ADMIN-SISTEMA-03 — set a new password for the user (creation policy:
   * min 8). Revokes the user's refresh token and pending login codes.
   */
  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters' })
  password?: string;
}
