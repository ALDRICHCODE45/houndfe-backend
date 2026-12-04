/**
 * pos-manager-approval / T1 (S2, S3) — approval error codes.
 *
 * All are `BusinessRuleViolationError`s, so the shared DomainExceptionFilter
 * answers 422 with `{ statusCode, error: <code>, message: <code>, timestamp }`
 * plus `details` flattened at the root. Messages are the bare code: neither
 * the PIN nor the password ever reaches a message, a detail or a log line.
 */
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';

export type ManualPriceChangeKind = 'PRICE_OVERRIDE' | 'DISCOUNT';

export class ApprovalRequiredError extends BusinessRuleViolationError {
  constructor(details: {
    requestedReductionPercent: number;
    thresholdPercent: number;
    referencePriceCents: number;
    kind: ManualPriceChangeKind;
    /** The worst line (highest reduction). */
    itemId: string;
    /** Every line above the threshold (L8; quotation line ids on convert). */
    itemIds: string[];
  }) {
    super('APPROVAL_REQUIRED', 'APPROVAL_REQUIRED', details);
  }
}

export class ApprovalReasonRequiredError extends BusinessRuleViolationError {
  constructor() {
    super('APPROVAL_REASON_REQUIRED', 'APPROVAL_REASON_REQUIRED');
  }
}

export class ApprovalNotAllowedError extends BusinessRuleViolationError {
  constructor() {
    super('APPROVAL_NOT_ALLOWED', 'APPROVAL_NOT_ALLOWED');
  }
}

export class ApprovalPinNotSetError extends BusinessRuleViolationError {
  constructor() {
    super('APPROVAL_PIN_NOT_SET', 'APPROVAL_PIN_NOT_SET');
  }
}

export class ApprovalPinInvalidError extends BusinessRuleViolationError {
  constructor(remainingAttempts: number) {
    super('APPROVAL_PIN_INVALID', 'APPROVAL_PIN_INVALID', {
      remainingAttempts,
    });
  }
}

export class ApprovalPinLockedError extends BusinessRuleViolationError {
  constructor(unlockAt: Date) {
    super('APPROVAL_PIN_LOCKED', 'APPROVAL_PIN_LOCKED', {
      unlockAt: unlockAt.toISOString(),
    });
  }
}

export class CurrentPasswordInvalidError extends BusinessRuleViolationError {
  constructor() {
    super('CURRENT_PASSWORD_INVALID', 'CURRENT_PASSWORD_INVALID');
  }
}
