/**
 * pos-manager-approval / T1 (S1) — PUT /tenants/:tenantId/pos-settings.
 * Full replace: `manualPriceManagerApprovalPercent` must be present, an
 * integer 1–99 or null (never require approval).
 */
import { IsInt, Max, Min, ValidateIf } from 'class-validator';
import {
  MANUAL_PRICE_APPROVAL_PERCENT_MAX,
  MANUAL_PRICE_APPROVAL_PERCENT_MIN,
} from '../domain/pos-settings';

export class UpdatePosSettingsDto {
  // null is a valid value («nunca»); undefined (missing key) still validates
  // and fails IsInt, so a forgotten field never silently resets the setting.
  @ValidateIf(
    (o: UpdatePosSettingsDto) => o.manualPriceManagerApprovalPercent !== null,
  )
  @IsInt()
  @Min(MANUAL_PRICE_APPROVAL_PERCENT_MIN)
  @Max(MANUAL_PRICE_APPROVAL_PERCENT_MAX)
  manualPriceManagerApprovalPercent!: number | null;
}
