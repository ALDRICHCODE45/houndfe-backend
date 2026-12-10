/**
 * bot-sale-cancel / T3 — the caller's CASL ability on the refund routes (the
 * permissions guard attaches it): it decides the customer phone masking of
 * the refund object (read:CustomerPhone, doc 74 §5.1). Without it (unit
 * harnesses) nothing extra is granted.
 */
import type { PermissionCheck } from '../../chatbot-requests/domain/resolve-permissions';

export interface RequestWithAbility {
  ability?: PermissionCheck;
}

const NOTHING: PermissionCheck = { can: () => false };

export const abilityOf = (req?: RequestWithAbility): PermissionCheck =>
  req?.ability ?? NOTHING;
