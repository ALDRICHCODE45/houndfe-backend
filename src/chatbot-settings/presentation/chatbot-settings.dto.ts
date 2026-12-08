/**
 * Bodies of the chatbot settings routes (contract §5.5). The global
 * ValidationPipe rejects unknown fields; `branchOpeningHours` is the one
 * read-only field the PUT accepts and ignores (§12.9), so the frontend can send
 * back what it got. Week rules are the pickup domain's (`normalizeOpeningHours`,
 * run by `normalizeSettingsInput`); these checks are shapes only.
 */
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { PutOpeningHoursDto } from '../../shipping/pickup/dto/opening-hours.dto';
import {
  ALL_SUBTYPES,
  type SettingsSubtype,
} from '../domain/chatbot-attention-settings';

export class SlaEntryDto {
  @IsIn(ALL_SUBTYPES)
  subtype!: SettingsSubtype;

  @ValidateIf((_, value) => value !== null)
  @IsInt()
  claimMinutes!: number | null;

  @ValidateIf((_, value) => value !== null)
  @IsInt()
  resolveMinutes!: number | null;
}

export class SchedulingDto {
  @IsBoolean()
  enabled!: boolean;

  @IsInt()
  slotMinutes!: number;

  @IsInt()
  slotsOffered!: number;

  @IsInt()
  maxScheduledPerSlot!: number;
}

export class PutChatbotSettingsDto {
  @IsInt()
  @Min(0)
  expectedVersion!: number;

  @ValidateNested()
  @Type(() => PutOpeningHoursDto)
  openingHours!: PutOpeningHoursDto;

  @IsArray()
  @ArrayMaxSize(800)
  @IsString({ each: true })
  closedDates!: string[];

  /**
   * S11: why a date is closed, `{ "YYYY-MM-DD": "reason" }`. Optional (absent
   * means no reasons). Keys and texts are validated by the domain, which
   * locates each problem in `fieldErrors`.
   */
  @IsOptional()
  @IsObject()
  closedDateReasons?: Record<string, string>;

  @IsArray()
  // One entry per subtype (T5b: 9 with SHIPPING_CHARGE, optional in a PUT).
  @ArrayMaxSize(ALL_SUBTYPES.length)
  @ValidateNested({ each: true })
  @Type(() => SlaEntryDto)
  slas!: SlaEntryDto[];

  @IsInt()
  windowWarningMinutes!: number;

  @ValidateIf((_, value) => value !== null)
  @IsString()
  templateName!: string | null;

  @IsString()
  templateCostText!: string;

  @IsArray()
  @ArrayMaxSize(ALL_SUBTYPES.length)
  @IsIn(ALL_SUBTYPES, { each: true })
  enabledSubtypes!: SettingsSubtype[];

  @IsInt()
  receiptCloseMarginMinutes!: number;

  /** Additive (S16 1a): absent keeps the stored value. Range in the domain. */
  @IsOptional()
  @IsInt()
  startTimeoutSeconds?: number;

  /** Additive (S16 8): absent keeps the stored value. Shape in the domain. */
  @IsOptional()
  @IsString()
  templateLanguageCode?: string;

  @ValidateNested()
  @Type(() => SchedulingDto)
  scheduling!: SchedulingDto;

  /**
   * Additive (payment-reminders / T1, S1): hours a bot sale has to be paid.
   * Absent keeps the stored value. Range (1..720) in the domain.
   */
  @IsOptional()
  @IsInt()
  paymentDeadlineHours?: number;

  /** Additive (payment-reminders / T1, S2): absent keeps the stored value. */
  @IsOptional()
  @IsBoolean()
  paymentRemindersEnabled?: boolean;

  /** Read-only (§12.9): accepted and ignored. */
  @IsOptional()
  @IsObject()
  branchOpeningHours?: unknown;
}

export class ApplyToAllDto {
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  /** Optional CAS on the source (this tenant's) settings version. */
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedVersion?: number;
}
