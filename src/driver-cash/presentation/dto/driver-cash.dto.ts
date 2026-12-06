/**
 * DTOs: driver cash custody and handovers — audit-decisions-r2 / T7 (S9).
 *
 * Integer cents only. A driver may declare `0` (he counted nothing left) and a
 * cashier may receive `0` (empty envelope); a received amount different from
 * the declaration requires `notes` (checked by the service).
 */
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  CASH_CENTS_MAX,
  CASH_NOTES_MAX_LENGTH,
} from '../../../cash-register/presentation/dto/cash-dto.shared';

export class CreateDriverCashHandoverDto {
  /** Cash the driver counted and hands over (cents). */
  @IsInt()
  @Min(0)
  @Max(CASH_CENTS_MAX)
  declaredCents!: number;

  @IsOptional()
  @IsString()
  @MaxLength(CASH_NOTES_MAX_LENGTH)
  notes?: string;
}

export class ReceiveDriverCashHandoverDto {
  /** The receiving cashier's OWN OPEN cash session. */
  @IsUUID()
  cashSessionId!: string;

  /** Cash the cashier counted on receipt (cents). */
  @IsInt()
  @Min(0)
  @Max(CASH_CENTS_MAX)
  receivedCents!: number;

  /** Required by the service when received ≠ declared. */
  @IsOptional()
  @IsString()
  @MaxLength(CASH_NOTES_MAX_LENGTH)
  notes?: string;
}

export const DRIVER_CASH_HANDOVER_STATUSES = ['PENDING', 'RECEIVED'] as const;

export class ListDriverCashHandoversQueryDto {
  /** Default PENDING (the cashier's «por recibir» list). */
  @IsOptional()
  @IsIn(DRIVER_CASH_HANDOVER_STATUSES)
  status?: (typeof DRIVER_CASH_HANDOVER_STATUSES)[number];
}
