/**
 * pos-manager-approval / T1 (S3) — PUT /pos-settings/approval-pin.
 * The caller's current password and the new 4–6 digit PIN. Validation
 * messages are fixed strings: they never echo the submitted values.
 */
import { IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';
import { APPROVAL_PIN_PATTERN } from '../../auth/domain/value-objects/hashed-pin.value-object';

export class SetApprovalPinDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  currentPassword!: string;

  @IsString({ message: 'pin must be 4 to 6 digits' })
  @Matches(APPROVAL_PIN_PATTERN, { message: 'pin must be 4 to 6 digits' })
  pin!: string;
}
