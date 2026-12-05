/**
 * DTO: SkipStopDto — D25 / ENVIOS-17.
 *
 * Body of `POST /delivery-routes/:id/stops/:stopId/skip`: the stop is marked
 * «no entregada / omitida». The reason is mandatory (3–500 characters after
 * trimming; the aggregate re-checks the trimmed length and answers
 * `400 SKIP_REASON_REQUIRED`).
 */
import { IsString, MaxLength } from 'class-validator';
import { SKIP_REASON_MAX_LENGTH } from '../domain/delivery-route.entity';

export class SkipStopDto {
  @IsString({ message: 'SKIP_REASON_REQUIRED' })
  @MaxLength(SKIP_REASON_MAX_LENGTH, { message: 'SKIP_REASON_TOO_LONG' })
  reason!: string;
}
