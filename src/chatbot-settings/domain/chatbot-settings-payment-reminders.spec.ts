/**
 * payment-reminders / T1 (S1, S2) — the two payment reminder fields of the
 * chatbot attention settings: defaults, validation (with located field
 * errors) and the additive rule (absent = keep, filled by the service).
 */
import {
  defaultSettings,
  normalizeSettingsInput,
  settingsEqual,
  type AttentionSettingsInput,
} from './chatbot-attention-settings';
import { SettingsValidationError } from './chatbot-settings-validation';

const input = (
  overrides: Partial<AttentionSettingsInput> = {},
): AttentionSettingsInput => {
  const {
    paymentDeadlineHours: _hours,
    paymentRemindersEnabled: _enabled,
    ...base
  } = defaultSettings();
  void _hours;
  void _enabled;
  return { ...base, ...overrides };
};

const rejection = (body: AttentionSettingsInput): SettingsValidationError => {
  try {
    normalizeSettingsInput(body);
  } catch (error) {
    if (error instanceof SettingsValidationError) return error;
    throw error;
  }
  throw new Error('expected a SettingsValidationError');
};

describe('chatbot settings: payment reminders (S1, S2)', () => {
  it('defaults: a 48 h deadline and the reminders OFF (D1, D2)', () => {
    expect(defaultSettings()).toMatchObject({
      paymentDeadlineHours: 48,
      paymentRemindersEnabled: false,
    });
  });

  it('absent fields normalize to the defaults (the service fills the stored values first)', () => {
    expect(normalizeSettingsInput(input())).toMatchObject({
      paymentDeadlineHours: 48,
      paymentRemindersEnabled: false,
    });
  });

  it('stores the given values', () => {
    expect(
      normalizeSettingsInput(
        input({ paymentDeadlineHours: 24, paymentRemindersEnabled: true }),
      ),
    ).toMatchObject({
      paymentDeadlineHours: 24,
      paymentRemindersEnabled: true,
    });
    expect(
      normalizeSettingsInput(input({ paymentDeadlineHours: 1 })),
    ).toMatchObject({ paymentDeadlineHours: 1 });
    expect(
      normalizeSettingsInput(input({ paymentDeadlineHours: 720 })),
    ).toMatchObject({ paymentDeadlineHours: 720 });
  });

  it.each([0, 721, 1.5, -3])(
    'paymentDeadlineHours %p is 400 INVALID_CHATBOT_SETTINGS located at paymentDeadlineHours',
    (hours) => {
      const error = rejection(input({ paymentDeadlineHours: hours }));
      expect(error.code).toBe('INVALID_CHATBOT_SETTINGS');
      expect(error.fieldErrors).toContainEqual({
        path: 'paymentDeadlineHours',
        code: 'OUT_OF_RANGE',
      });
    },
  );

  it('a non-boolean paymentRemindersEnabled is rejected and located', () => {
    const error = rejection(
      input({ paymentRemindersEnabled: 'yes' as unknown as boolean }),
    );
    expect(error.code).toBe('INVALID_CHATBOT_SETTINGS');
    expect(error.fieldErrors).toContainEqual({
      path: 'paymentRemindersEnabled',
      code: 'INVALID_TYPE',
    });
  });

  it('a change of either field is a content change (version bump)', () => {
    const base = normalizeSettingsInput(input());
    expect(
      settingsEqual(
        base,
        normalizeSettingsInput(input({ paymentRemindersEnabled: true })),
      ),
    ).toBe(false);
    expect(
      settingsEqual(
        base,
        normalizeSettingsInput(input({ paymentDeadlineHours: 72 })),
      ),
    ).toBe(false);
  });
});
