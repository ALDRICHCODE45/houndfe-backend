/**
 * pos-orders-shipping / T6 — bodies of `POST /shipments/:id/cancel` and
 * `POST /shipments/:id/pickup` (contract §4.5, §4.6). Shape errors are the
 * standard 400; the reason length is checked by the service so it answers
 * `422 CANCEL_REASON_REQUIRED`, and the carrier rules answer
 * `PICKUP_DATE_OUT_OF_RANGE` / `PICKUP_NOT_AVAILABLE`.
 */
import { Allow, IsOptional, Matches, ValidateIf } from 'class-validator';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export class CancelShipmentDto {
  /** Checked by the service (`CANCEL_REASON_REQUIRED`, 3–200). */
  @Allow()
  reason?: string | null;
}

export class RequestPickupDto {
  @Matches(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, {
    message: 'date must be a date YYYY-MM-DD',
  })
  date!: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Matches(HHMM, { message: 'windowFrom must be HH:MM (24 h)' })
  windowFrom?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Matches(HHMM, { message: 'windowTo must be HH:MM (24 h)' })
  windowTo?: string | null;
}
