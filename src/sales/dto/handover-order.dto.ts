/**
 * pos-orders-shipping / T3 (contract §3.4) — `POST /sales/:id/handover`.
 * `payments[]` are the same tenders as `POST /sales/:id/payments` (applied
 * in the handover transaction); omitted or empty when nothing is owed.
 */
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsUUID,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { AddSalePaymentEntryDto } from './add-sale-payment.dto';

export class HandoverOrderDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => AddSalePaymentEntryDto)
  payments?: AddSalePaymentEntryDto[];

  /** Optional POS cash-session binding, as on `POST /sales/:id/payments`. */
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsUUID('all', { message: 'INVALID_CASH_SESSION_ID' })
  cashSessionId?: string;
}
