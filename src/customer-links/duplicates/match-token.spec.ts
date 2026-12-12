import { MatchTokenSealer, MATCH_TOKEN_BUCKET_MS } from './match-token';

const SECRET = 'a-test-secret-of-enough-length';
const T0 = Date.UTC(2026, 11, 12, 10, 15, 0);
const binding = {
  userId: 'u1',
  sessionTenantId: 'centro',
  otherTenantId: 'norte',
};
const CUSTOMER = '0b6c7a8e-1111-4222-8333-944455556666';

function sealerAt(now: { t: number }, secret = SECRET) {
  return new MatchTokenSealer(secret, () => now.t);
}

describe('MatchTokenSealer (doc 76 §5.1, §5.2)', () => {
  it('is deterministic for the same input in the same hour and never shows the customer id', () => {
    const now = { t: T0 };
    const s = sealerAt(now);
    const a = s.seal(binding, CUSTOMER);
    now.t = T0 + 30 * 60 * 1000; // same bucket (10:00-11:00)
    expect(s.seal(binding, CUSTOMER)).toBe(a);
    expect(a).not.toContain(CUSTOMER);
    expect(
      Buffer.from(a.slice(3), 'base64url').toString('latin1'),
    ).not.toContain(CUSTOMER);
    expect(a.startsWith('m1.')).toBe(true);
  });

  it('differs for another customer, user, branch or other branch', () => {
    const s = sealerAt({ t: T0 });
    const a = s.seal(binding, CUSTOMER);
    expect(s.seal(binding, 'other')).not.toBe(a);
    expect(s.seal({ ...binding, userId: 'u2' }, CUSTOMER)).not.toBe(a);
    expect(s.seal({ ...binding, sessionTenantId: 'sur' }, CUSTOMER)).not.toBe(
      a,
    );
    expect(s.seal({ ...binding, otherTenantId: 'sur' }, CUSTOMER)).not.toBe(a);
  });

  it('opens within the current and the previous hour bucket (valid ≥ 1 h), not after', () => {
    const now = { t: T0 };
    const s = sealerAt(now);
    const token = s.seal(binding, CUSTOMER);
    expect(s.open(binding, token)).toBe(CUSTOMER);
    now.t = T0 + MATCH_TOKEN_BUCKET_MS; // next bucket: still valid
    expect(s.open(binding, token)).toBe(CUSTOMER);
    now.t = T0 + 2 * MATCH_TOKEN_BUCKET_MS; // two buckets later: expired
    expect(s.open(binding, token)).toBeNull();
  });

  it('a token is bound to the person, the session branch and the other branch', () => {
    const s = sealerAt({ t: T0 });
    const token = s.seal(binding, CUSTOMER);
    expect(s.open({ ...binding, userId: 'u2' }, token)).toBeNull();
    expect(s.open({ ...binding, sessionTenantId: 'sur' }, token)).toBeNull();
    expect(s.open({ ...binding, otherTenantId: 'sur' }, token)).toBeNull();
  });

  it('rejects a tampered, truncated, foreign-secret or junk token', () => {
    const s = sealerAt({ t: T0 });
    const token = s.seal(binding, CUSTOMER);
    const raw = Buffer.from(token.slice(3), 'base64url');
    raw[raw.length - 1] ^= 1;
    expect(s.open(binding, `m1.${raw.toString('base64url')}`)).toBeNull();
    expect(s.open(binding, token.slice(0, 20))).toBeNull();
    expect(s.open(binding, token.replace('m1.', 'm2.'))).toBeNull();
    expect(s.open(binding, '')).toBeNull();
    expect(s.open(binding, 'm1.!!!')).toBeNull();
    expect(s.open(binding, `m1.${'A'.repeat(5000)}`)).toBeNull();
    const other = sealerAt({ t: T0 }, 'another-secret-of-enough-len');
    expect(other.open(binding, token)).toBeNull();
  });

  it('refuses a short secret', () => {
    expect(() => new MatchTokenSealer('short')).toThrow();
  });
});
