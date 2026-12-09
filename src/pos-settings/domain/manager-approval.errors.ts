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

/**
 * fix/charge-approval-target — which approval of a charge a PIN failure
 * belongs to. A charge can carry up to four approvals (zero total, reserved
 * stock, credit limit, unpriced lines); the four verification errors are the
 * same codes for all of them, so the charge tags them with this target.
 */
export type ApprovalTarget =
  | 'ZERO_TOTAL'
  | 'RESERVED_STOCK'
  | 'CREDIT_LIMIT'
  | 'LINE';

export interface ApprovalTargetDetails {
  approvalTarget: ApprovalTarget;
  /** LINE only: the line (`items[].id`) whose approval was being verified. */
  lineId?: string;
  /** LINE only: every line sharing that approver + PIN (verified once). */
  lineIds?: string[];
}

/** The approver / PIN verification errors of `ManagerApprovalPort.verify`. */
export function isApprovalVerificationError(
  error: unknown,
): error is BusinessRuleViolationError {
  return (
    error instanceof ApprovalNotAllowedError ||
    error instanceof ApprovalPinNotSetError ||
    error instanceof ApprovalPinInvalidError ||
    error instanceof ApprovalPinLockedError
  );
}

/**
 * fix/charge-approval-target — runs one approval verification and, when it
 * fails with a verification error, adds `target` to the error details (the
 * filter flattens them at the root). Code, status, message and the existing
 * details (`remainingAttempts`, `unlockAt`) are unchanged; any other error
 * passes through untouched.
 */
export async function withApprovalTarget<T>(
  target: ApprovalTargetDetails,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isApprovalVerificationError(error)) {
      // `details` is readonly for callers; the tag is added once, here.
      Object.assign(error, { details: { ...error.details, ...target } });
    }
    throw error;
  }
}

export class CurrentPasswordInvalidError extends BusinessRuleViolationError {
  constructor() {
    super('CURRENT_PASSWORD_INVALID', 'CURRENT_PASSWORD_INVALID');
  }
}
