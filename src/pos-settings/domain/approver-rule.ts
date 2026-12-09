/**
 * pos-manager-approval / T1 (S2) + T6 (S8) — the ONE approver predicate.
 *
 * Shared by `ManagerApprovalService.verify` (who may approve) and
 * `ApproverDirectoryService.list` (who is offered as approver), so both use
 * the same CASL question over the same `CaslAbilityFactory` ability. CASL
 * semantics apply: `manage` implies every action and `all` every subject.
 */
import type { AppAbility } from '../../auth/authorization/domain/permission';

export function canApprovePriceOverride(ability: Pick<AppAbility, 'can'>) {
  return ability.can('validate', 'PriceOverride');
}

/**
 * reserved-stock / T2 (S6) — who may approve selling units held by deferred
 * sales (`approve:ReservedStockOverride`; `manage:all` implies it).
 */
export function canApproveReservedStockOverride(
  ability: Pick<AppAbility, 'can'>,
) {
  return ability.can('approve', 'ReservedStockOverride');
}

/**
 * customer-credit / T1 (S4) — who may approve a charge that leaves debt over
 * the customer's credit limit or with overdue debt
 * (`approve:CreditLimitOverride`; `manage:all` implies it).
 */
export function canApproveCreditLimitOverride(
  ability: Pick<AppAbility, 'can'>,
) {
  return ability.can('approve', 'CreditLimitOverride');
}

/** reserved-stock / T2 — what an approval is for (default: manual prices). */
export type ApprovalPurpose =
  | 'PRICE_OVERRIDE'
  | 'RESERVED_STOCK'
  | 'CREDIT_LIMIT';

/** Every purpose, for the `?purpose=` query of the approver list. */
export const APPROVAL_PURPOSES: readonly ApprovalPurpose[] = [
  'PRICE_OVERRIDE',
  'RESERVED_STOCK',
  'CREDIT_LIMIT',
];

export function canApprove(
  ability: Pick<AppAbility, 'can'>,
  purpose: ApprovalPurpose = 'PRICE_OVERRIDE',
) {
  if (purpose === 'RESERVED_STOCK')
    return canApproveReservedStockOverride(ability);
  if (purpose === 'CREDIT_LIMIT') return canApproveCreditLimitOverride(ability);
  return canApprovePriceOverride(ability);
}
