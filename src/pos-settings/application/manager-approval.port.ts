/**
 * pos-manager-approval / T1 (S2) — the narrow port the sales draft routes use
 * to gate manual price reductions. Bound to `ManagerApprovalService` by
 * `PosSettingsModule` and injected (optionally) into `SalesService`.
 */
import type { ApprovalPurpose } from '../domain/approver-rule';

export const MANAGER_APPROVAL = Symbol('MANAGER_APPROVAL');

export interface ManagerApprovalPort {
  /** Approval threshold of the sucursal; null = never require approval. */
  thresholdPercent(tenantId: string): Promise<number | null>;
  /**
   * Resolves when `approverUserId` may approve in `tenantId` and `pin` is
   * their PIN; otherwise throws APPROVAL_NOT_ALLOWED / APPROVAL_PIN_NOT_SET /
   * APPROVAL_PIN_LOCKED / APPROVAL_PIN_INVALID.
   */
  verify(input: {
    tenantId: string;
    approverUserId: string;
    pin: string;
    /**
     * reserved-stock / T2 (S6) — the permission the approver needs:
     * `PRICE_OVERRIDE` (default, `validate:PriceOverride`) or
     * `RESERVED_STOCK` (`approve:ReservedStockOverride`) or, customer-credit
     * / T1 (S4), `CREDIT_LIMIT` (`approve:CreditLimitOverride`).
     */
    purpose?: ApprovalPurpose;
  }): Promise<void>;
}
