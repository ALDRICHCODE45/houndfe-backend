/**
 * linked-customers / T5 (doc 76 §5.1) — body of `POST
 * /customers/duplicate-check`. Everything optional: what cannot be matched
 * (no email, a phone without a country code) simply matches nothing.
 */
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class DuplicateCheckDto {
  @IsOptional()
  @IsString()
  @MaxLength(10)
  phoneCountryCode?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(320)
  email?: string | null;

  /** The customer being edited in the session branch; null for a new one. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  customerId?: string | null;
}
