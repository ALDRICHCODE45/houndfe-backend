/**
 * Refresh-token hashing — the single place that hashes and verifies the
 * value stored in `User.hashedRefreshToken`.
 *
 * bcrypt only reads the first 72 bytes of its input. For an HS256 JWT those
 * bytes are the fixed header plus the start of the payload
 * (`{"sub":"<userId>…`), identical for every token of the same user, so
 * `bcrypt(rawJwt)` matched every older unexpired refresh token of the user
 * and rotation revoked nothing. The token is therefore pre-hashed with
 * SHA-256 (64 hex chars, under the 72-byte limit) before bcrypt.
 *
 * Stored formats:
 * - current: `sha256$<bcrypt(sha256hex(token))>`
 * - legacy:  `<bcrypt(token)>` (a bcrypt string always starts with `$2`)
 *
 * A legacy hash is still verified with the raw compare so existing sessions
 * keep working (no forced re-login); the rotation that follows a successful
 * refresh stores the current format. Once a current-format hash is stored,
 * the legacy compare is never used for it, so an old token cannot slip
 * through the 72-byte prefix.
 */
import { createHash } from 'node:crypto';
import * as bcrypt from 'bcrypt';

/** Bcrypt salt rounds for refresh token hashing. */
const REFRESH_TOKEN_SALT_ROUNDS = 10;

/** Marker of the current (SHA-256 pre-hashed) stored format. */
export const REFRESH_TOKEN_HASH_PREFIX = 'sha256$';

function sha256Hex(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Hash a refresh token for storage (current format). */
export async function hashRefreshToken(token: string): Promise<string> {
  const hash = await bcrypt.hash(sha256Hex(token), REFRESH_TOKEN_SALT_ROUNDS);
  return `${REFRESH_TOKEN_HASH_PREFIX}${hash}`;
}

/** Whether `token` matches the stored hash (current or legacy format). */
export async function verifyRefreshToken(
  token: string,
  storedHash: string,
): Promise<boolean> {
  if (storedHash.startsWith(REFRESH_TOKEN_HASH_PREFIX)) {
    return bcrypt.compare(
      sha256Hex(token),
      storedHash.slice(REFRESH_TOKEN_HASH_PREFIX.length),
    );
  }
  // Legacy: bcrypt of the raw token (written before the SHA-256 pre-hash).
  return bcrypt.compare(token, storedHash);
}
