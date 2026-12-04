import { ManualPriceApprovalFieldsDto } from '../../sales/dto/manager-approval.dto';

/**
 * Optional body of `POST /quotations/:id/convert-to-sale`
 * (pos-manager-approval L8). Empty / absent = previous behaviour; when a
 * quoted custom price (or a manual discount carried to the sale) lowers a
 * line more than the sucursal threshold against the sale's current list,
 * the conversion needs `reason` + `approval: { approverUserId, pin }`.
 * Neither field is part of the Idempotency-Key request fingerprint.
 */
export class ConvertQuotationToSaleDto extends ManualPriceApprovalFieldsDto {}
