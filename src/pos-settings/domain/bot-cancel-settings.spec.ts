/**
 * bot-sale-cancel / T2 (S9, S12; doc 74 §2) — the four new POS settings keys:
 * validation codes against the stored row, and when a paid bot cancellation
 * needs approval.
 */
import {
  botCancelNeedsApproval,
  validateBotCancelSettings,
  type BotCancelSettings,
} from './pos-settings';

const STORED: BotCancelSettings = {
  botCancelMode: 'INSTANT',
  botCancelApprovalThresholdCents: null,
  botCancelApprovalReminderHours: 24,
  refundDeductionPolicy: { type: 'NONE', percent: null },
};

const fieldsOf = (input: Parameters<typeof validateBotCancelSettings>[0]) => {
  const result = validateBotCancelSettings(input, STORED);
  return result.ok ? null : result.fields;
};

describe('validateBotCancelSettings', () => {
  it('codes per field', () => {
    expect(fieldsOf({ botCancelMode: 'APPROVAL_ABOVE_THRESHOLD' })).toEqual({
      botCancelApprovalThresholdCents: 'THRESHOLD_REQUIRED',
    });
    expect(fieldsOf({ botCancelMode: 'SOMETIMES' })).toEqual({
      botCancelMode: 'INVALID',
    });
    expect(fieldsOf({ botCancelApprovalReminderHours: 0 })).toEqual({
      botCancelApprovalReminderHours: 'REMINDER_HOURS_OUT_OF_RANGE',
    });
    expect(fieldsOf({ botCancelApprovalReminderHours: 1.5 })).toEqual({
      botCancelApprovalReminderHours: 'INVALID',
    });
    expect(fieldsOf({ refundDeductionPolicy: { type: 'PERCENT' } })).toEqual({
      'refundDeductionPolicy.percent': 'PERCENT_REQUIRED',
    });
    expect(
      fieldsOf({ refundDeductionPolicy: { type: 'PERCENT', percent: 0 } }),
    ).toEqual({ 'refundDeductionPolicy.percent': 'PERCENT_OUT_OF_RANGE' });
    expect(
      fieldsOf({ refundDeductionPolicy: { type: 'SHIPPING', percent: 5 } }),
    ).toEqual({ 'refundDeductionPolicy.percent': 'PERCENT_NOT_ALLOWED' });
    expect(fieldsOf({ refundDeductionPolicy: null })).toEqual({
      refundDeductionPolicy: 'INVALID',
    });
  });

  it('a valid change merges with the stored row', () => {
    expect(
      validateBotCancelSettings(
        {
          botCancelMode: 'APPROVAL_ABOVE_THRESHOLD',
          botCancelApprovalThresholdCents: 0,
        },
        STORED,
      ),
    ).toEqual({
      ok: true,
      value: {
        ...STORED,
        botCancelMode: 'APPROVAL_ABOVE_THRESHOLD',
        botCancelApprovalThresholdCents: 0,
      },
    });
  });
});

describe('botCancelNeedsApproval', () => {
  it('never for unpaid sales; threshold inclusive; ALWAYS / INSTANT', () => {
    const above = {
      botCancelMode: 'APPROVAL_ABOVE_THRESHOLD' as const,
      botCancelApprovalThresholdCents: 1000,
    };
    expect(botCancelNeedsApproval(above, 0)).toBe(false);
    expect(botCancelNeedsApproval(above, 999)).toBe(false);
    expect(botCancelNeedsApproval(above, 1000)).toBe(true);
    expect(
      botCancelNeedsApproval(
        {
          botCancelMode: 'ALWAYS_APPROVAL',
          botCancelApprovalThresholdCents: null,
        },
        1,
      ),
    ).toBe(true);
    expect(
      botCancelNeedsApproval(
        { botCancelMode: 'INSTANT', botCancelApprovalThresholdCents: null },
        99999,
      ),
    ).toBe(false);
  });
});
