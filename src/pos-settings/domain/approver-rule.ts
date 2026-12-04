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
