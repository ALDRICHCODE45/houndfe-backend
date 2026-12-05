import {
  PASSWORD_RESET_TTL_SECONDS,
  passwordFingerprint,
  passwordResetKey,
  readPasswordResetToken,
  signPasswordResetToken,
} from './password-reset-token';

const key = passwordResetKey('x'.repeat(48));
const user = {
  id: 'user-1',
  email: 'ana@example.test',
  hashedPassword:
    '$2b$10$aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
};
const now = Date.parse('2026-12-05T20:00:00.000Z');

describe('password reset token (D23, stateless HMAC)', () => {
  it('round-trips the user id and the password fingerprint', () => {
    const token = signPasswordResetToken(key, user, now);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(readPasswordResetToken(key, token, now)).toEqual({
      userId: 'user-1',
      fingerprint: passwordFingerprint(key, user),
    });
  });

  it('never embeds the email or the password hash', () => {
    const token = signPasswordResetToken(key, user, now);
    const body = Buffer.from(token.split('.')[0], 'base64url').toString();
    expect(body).not.toContain('ana@example.test');
    expect(body).not.toContain(user.hashedPassword);
  });

  it('expires after 30 minutes', () => {
    const token = signPasswordResetToken(key, user, now);
    expect(PASSWORD_RESET_TTL_SECONDS).toBe(1800);
    expect(
      readPasswordResetToken(key, token, now + 1799 * 1000),
    ).not.toBeNull();
    expect(readPasswordResetToken(key, token, now + 1800 * 1000)).toBeNull();
  });

  it('rejects a tampered body, a tampered mac and a foreign key', () => {
    const token = signPasswordResetToken(key, user, now);
    const [body, mac] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(body, 'base64url').toString()),
        sub: 'user-2',
      }),
    ).toString('base64url');
    expect(readPasswordResetToken(key, `${forged}.${mac}`, now)).toBeNull();
    const flipped = (mac[0] === 'A' ? 'B' : 'A') + mac.slice(1);
    expect(readPasswordResetToken(key, `${body}.${flipped}`, now)).toBeNull();
    expect(
      readPasswordResetToken(passwordResetKey('y'.repeat(48)), token, now),
    ).toBeNull();
  });

  it.each(['', 'abc', 'a.b.c', '.', `${'a'.repeat(600)}.x`, '{"sub":1}.x'])(
    'rejects malformed input %p',
    (token) => {
      expect(readPasswordResetToken(key, token, now)).toBeNull();
    },
  );

  it('changes the fingerprint when the password hash or email changes', () => {
    const base = passwordFingerprint(key, user);
    expect(
      passwordFingerprint(key, {
        ...user,
        hashedPassword: `${user.hashedPassword}x`,
      }),
    ).not.toBe(base);
    expect(
      passwordFingerprint(key, { ...user, email: 'otra@example.test' }),
    ).not.toBe(base);
  });

  it('derives a key distinct from the login OTP key', () => {
    expect(passwordResetKey('x'.repeat(48)).equals(key)).toBe(true);
    expect(passwordResetKey('z'.repeat(48)).equals(key)).toBe(false);
  });
});
