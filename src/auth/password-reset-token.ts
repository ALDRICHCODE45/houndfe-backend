/**
 * D23 (AUTH-RRHH-15) — stateless password-reset token. No table: the token is
 * `base64url(JSON{v,sub,exp,fp}).base64url(HMAC-SHA256)` under a key derived
 * from JWT_SECRET with its own domain label (so it can never verify as an
 * access token, a login OTP MAC or a cursor).
 *
 * `fp` is an HMAC fingerprint of the user's CURRENT password hash + email.
 * Any password change (this reset included) or email change makes the stored
 * fingerprint differ, so a token is single-use without persistence. The
 * fingerprint is keyed, so the token never exposes hash material; the email
 * is never embedded either.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const PASSWORD_RESET_TTL_SECONDS = 30 * 60;
const MAX_TOKEN_LENGTH = 512;
const VERSION = 1;

export type PasswordFingerprintSource = {
  id: string;
  email: string;
  hashedPassword: string;
};

export type PasswordResetClaims = { userId: string; fingerprint: string };

export function passwordResetKey(jwtSecret: string): Buffer {
  return createHmac('sha256', jwtSecret)
    .update('houndfe/password-reset/key/v1')
    .digest();
}

export function passwordFingerprint(
  key: Buffer,
  user: PasswordFingerprintSource,
): string {
  // JSON tuple avoids ambiguous concatenation.
  return createHmac('sha256', key)
    .update(
      JSON.stringify([
        'password-reset/fingerprint/v1',
        user.id,
        user.email,
        user.hashedPassword,
      ]),
    )
    .digest('base64url');
}

function mac(key: Buffer, body: string): Buffer {
  return createHmac('sha256', key)
    .update(`password-reset/token/v1.${body}`)
    .digest();
}

export function signPasswordResetToken(
  key: Buffer,
  user: PasswordFingerprintSource,
  nowMs: number,
): string {
  const body = Buffer.from(
    JSON.stringify({
      v: VERSION,
      sub: user.id,
      exp: Math.floor(nowMs / 1000) + PASSWORD_RESET_TTL_SECONDS,
      fp: passwordFingerprint(key, user),
    }),
  ).toString('base64url');
  return `${body}.${mac(key, body).toString('base64url')}`;
}

/** Returns null for every failure (format, MAC, expiry) — one opaque outcome. */
export function readPasswordResetToken(
  key: Buffer,
  token: unknown,
  nowMs: number,
): PasswordResetClaims | null {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, signature] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(body) || !/^[A-Za-z0-9_-]{43}$/.test(signature))
    return null;
  const expected = mac(key, body);
  const actual = Buffer.from(signature, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    return null;
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof payload !== 'object' || payload === null) return null;
  const { v, sub, exp, fp } = payload as Record<string, unknown>;
  if (
    v !== VERSION ||
    typeof sub !== 'string' ||
    !sub ||
    typeof fp !== 'string' ||
    !fp ||
    typeof exp !== 'number' ||
    !Number.isInteger(exp) ||
    exp * 1000 <= nowMs
  ) {
    return null;
  }
  return { userId: sub, fingerprint: fp };
}

/** Constant-time comparison of two fingerprints. */
export function sameFingerprint(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
