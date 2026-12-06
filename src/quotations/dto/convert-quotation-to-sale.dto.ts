import { IsBoolean, IsOptional } from 'class-validator';

import { ManualPriceApprovalFieldsDto } from '../../sales/dto/manager-approval.dto';

/**
 * Optional body of `POST /quotations/:id/convert-to-sale`
 * (pos-manager-approval L8). Empty / absent = previous behaviour; when a
 * quoted custom price (or a manual discount carried to the sale) lowers a
 * line more than the sucursal threshold against the sale's current list,
 * the conversion needs `reason` + `approval: { approverUserId, pin }`.
 * Neither field is part of the Idempotency-Key request fingerprint.
 *
 * audit-decisions-r2 S5 — `honorExpiredPromotions` answers a 409
 * EXPIRED_PROMOTIONS: `true` keeps the quoted discounts (exact quoted
 * total), `false` drops the expired ones. Ignored when nothing expired. It
 * IS part of the fingerprint (same key + different choice → 409
 * IDEMPOTENCY_KEY_CONFLICT).
 */
export class ConvertQuotationToSaleDto extends ManualPriceApprovalFieldsDto {
  @IsOptional()
  @IsBoolean()
  honorExpiredPromotions?: boolean;
}
