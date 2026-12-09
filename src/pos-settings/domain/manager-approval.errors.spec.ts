/**
 * fix/charge-approval-target — `withApprovalTarget` tags the four approver /
 * PIN verification errors with the approval of the charge that failed, and
 * leaves every other error (and the codes / details) untouched.
 */
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';
import {
  ApprovalNotAllowedError,
  ApprovalPinInvalidError,
  ApprovalPinLockedError,
  ApprovalPinNotSetError,
  ApprovalReasonRequiredError,
  withApprovalTarget,
} from './manager-approval.errors';

describe('withApprovalTarget', () => {
  it('resolves with the work result', async () => {
    await expect(
      withApprovalTarget({ approvalTarget: 'ZERO_TOTAL' }, () =>
        Promise.resolve(7),
      ),
    ).resolves.toBe(7);
  });

  it.each([
    ['APPROVAL_NOT_ALLOWED', () => new ApprovalNotAllowedError()],
    ['APPROVAL_PIN_NOT_SET', () => new ApprovalPinNotSetError()],
    ['APPROVAL_PIN_INVALID', () => new ApprovalPinInvalidError(3)],
    [
      'APPROVAL_PIN_LOCKED',
      () => new ApprovalPinLockedError(new Date('2026-12-09T10:00:00Z')),
    ],
  ])('tags %s keeping its code and details', async (code, make) => {
    const original = make();
    const before = { ...(original.details ?? {}) };
    const caught = await withApprovalTarget(
      { approvalTarget: 'CREDIT_LIMIT' },
      () => Promise.reject(original),
    ).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(BusinessRuleViolationError);
    expect(caught).toMatchObject({
      code,
      message: code,
      details: { ...before, approvalTarget: 'CREDIT_LIMIT' },
    });
  });

  it('adds lineId / lineIds for a line approval', async () => {
    const caught = await withApprovalTarget(
      { approvalTarget: 'LINE', lineId: 'a', lineIds: ['a', 'b'] },
      () => Promise.reject(new ApprovalPinInvalidError(4)),
    ).catch((error: unknown) => error);
    expect(caught).toMatchObject({
      details: {
        remainingAttempts: 4,
        approvalTarget: 'LINE',
        lineId: 'a',
        lineIds: ['a', 'b'],
      },
    });
  });

  it('leaves other errors untouched', async () => {
    const reason = new ApprovalReasonRequiredError();
    const caught = await withApprovalTarget(
      { approvalTarget: 'ZERO_TOTAL' },
      () => Promise.reject(reason),
    ).catch((error: unknown) => error);
    expect(caught).toBe(reason);
    expect(reason.details).toBeUndefined();

    const other = new Error('boom');
    await expect(
      withApprovalTarget({ approvalTarget: 'RESERVED_STOCK' }, () =>
        Promise.reject(other),
      ),
    ).rejects.toBe(other);
  });
});
