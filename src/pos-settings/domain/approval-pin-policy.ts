/**
 * pos-manager-approval / T1 (S3) — lockout policy of the manager approval
 * PIN: after 5 consecutive wrong PINs the PIN is locked for 15 minutes
 * (timed unlock; a right PIN or setting a new PIN clears the streak).
 */
export const APPROVAL_PIN_MAX_FAILED_ATTEMPTS = 5;
export const APPROVAL_PIN_LOCK_MINUTES = 15;

export function lockUntilFrom(now: Date): Date {
  return new Date(now.getTime() + APPROVAL_PIN_LOCK_MINUTES * 60_000);
}

export function isLocked(lockedUntil: Date | null, now: Date): boolean {
  return lockedUntil !== null && lockedUntil.getTime() > now.getTime();
}
