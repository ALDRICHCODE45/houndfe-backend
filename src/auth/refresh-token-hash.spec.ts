import * as bcrypt from 'bcrypt';
import {
  REFRESH_TOKEN_HASH_PREFIX,
  hashRefreshToken,
  verifyRefreshToken,
} from './refresh-token-hash';

// Two tokens sharing their first 72 bytes (like two HS256 JWTs of the same
// user): bcrypt alone cannot tell them apart.
const prefix = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' + 'x'.repeat(40);
const tokenA = `${prefix}.payload-a.signature-a`;
const tokenB = `${prefix}.payload-b.signature-b`;

describe('refresh-token-hash', () => {
  it('raw bcrypt collides on the 72-byte prefix (the bug being guarded)', async () => {
    expect(await bcrypt.compare(tokenA, await bcrypt.hash(tokenB, 4))).toBe(
      true,
    );
  });

  it('stores the sha256$ format and distinguishes tokens sharing a 72-byte prefix', async () => {
    const stored = await hashRefreshToken(tokenB);
    expect(stored.startsWith(REFRESH_TOKEN_HASH_PREFIX)).toBe(true);
    expect(await verifyRefreshToken(tokenB, stored)).toBe(true);
    expect(await verifyRefreshToken(tokenA, stored)).toBe(false);
  });

  it('accepts a legacy hash (bcrypt of the raw token)', async () => {
    const legacy = await bcrypt.hash(tokenA, 4);
    expect(await verifyRefreshToken(tokenA, legacy)).toBe(true);
    expect(await verifyRefreshToken('unrelated', legacy)).toBe(false);
  });

  it('never applies the raw compare to a current-format hash', async () => {
    // A raw bcrypt hash behind the marker must not match the raw token.
    const spoofed = `${REFRESH_TOKEN_HASH_PREFIX}${await bcrypt.hash(tokenA, 4)}`;
    expect(await verifyRefreshToken(tokenA, spoofed)).toBe(false);
  });
});
