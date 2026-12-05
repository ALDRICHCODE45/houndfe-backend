import { IsEmail, MaxLength } from 'class-validator';

/** D23 — POST /auth/password/forgot. Always 202 for a well-formed address. */
export class ForgotPasswordDto {
  @IsEmail()
  @MaxLength(320)
  email: string;
}
