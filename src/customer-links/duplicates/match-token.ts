/**
 * linked-customers / T5 (S5, S7, doc 76 §5.1, §5.2) — `matchToken`: lets a
 * person answer «¿es el mismo?» about a customer of another branch whose id
 * they may not see (access NONE: name and branch only).
 *
 * Deterministic authenticated encryption (SIV style, same construction as
 * chatbot-requests/domain/customer-key-sealer.ts):
 *   - IV = HMAC(ivKey, [v1, userId, sessionTenantId, otherTenantId,
 *     customerId, bucket])[0..12): the same input in the same hour yields
 *     the same token, so the FE can call duplicate-check while typing and
 *     compare tokens (S7);
 *   - AES-256-GCM of the customer id, AAD = [v1, userId, sessionTenantId,
 *     otherTenantId, bucket]: the id is never in clear, and the token is
 *     useless for another person, session branch, other branch or hour;
 *   - opening recomputes the IV from the decrypted id (SIV check).
 * Bucket = one hour (floor(now / 1 h)); `open` accepts the current and the
 * previous bucket, so a token is valid at least 1 h (at most 2 h).
 *
 * Keys: HKDF of the existing `JWT_SECRET`, domain-separated (no new
 * deployment secret, like SupplierCursor / LoginOtpService). Rotating the
 * secret only makes outstanding tokens answer 410 MATCH_TOKEN_EXPIRED.
 * Not an authorization grant: the decisions endpoint still checks the
 * person's access.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync } from 'crypto';

export const MATCH_TOKEN_BUCKET_MS = 60 * 60 * 1000;
const PREFIX = 'm1.';
const VERSION = 'customer-links/match-token/v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** A uuid encrypts to 36 bytes; anything far longer is junk. */
const MAX_TOKEN_LENGTH = 256;

export interface MatchTokenBinding {
  userId: string;
  sessionTenantId: string;
  otherTenantId: string;
}

export class MatchTokenSealer {
  private readonly encryptionKey: Buffer;
  private readonly ivKey: Buffer;

  constructor(
    secret: string,
    private readonly now: () => number = Date.now,
  ) {
    if (typeof secret !== 'string' || secret.length < 16) {
      throw new Error('MatchTokenSealer needs a secret of 16+ characters');
    }
    const derive = (info: string) =>
      Buffer.from(hkdfSync('sha256', secret, '', info, 32));
    this.encryptionKey = derive(`${VERSION}:encrypt`);
    this.ivKey = derive(`${VERSION}:iv`);
  }

  seal(binding: MatchTokenBinding, customerId: string): string {
    const bucket = this.bucket();
    const iv = this.iv(binding, customerId, bucket);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    cipher.setAAD(this.aad(binding, bucket));
    const body = Buffer.concat([
      cipher.update(customerId, 'utf8'),
      cipher.final(),
    ]);
    return `${PREFIX}${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')}`;
  }

  /** The customer id, or null for an expired, foreign or altered token. */
  open(binding: MatchTokenBinding, token: string): string | null {
    if (
      typeof token !== 'string' ||
      token.length > MAX_TOKEN_LENGTH ||
      !token.startsWith(PREFIX)
    ) {
      return null;
    }
    const encoded = token.slice(PREFIX.length);
    const raw = Buffer.from(encoded, 'base64url');
    if (raw.toString('base64url') !== encoded) return null;
    if (raw.length <= IV_BYTES + TAG_BYTES) return null;
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const body = raw.subarray(IV_BYTES + TAG_BYTES);
    const current = this.bucket();
    for (const bucket of [current, current - 1]) {
      const id = this.tryOpen(binding, bucket, iv, tag, body);
      if (id !== null && this.iv(binding, id, bucket).equals(iv)) return id;
    }
    return null;
  }

  private tryOpen(
    binding: MatchTokenBinding,
    bucket: number,
    iv: Buffer,
    tag: Buffer,
    body: Buffer,
  ): string | null {
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, iv);
      decipher.setAAD(this.aad(binding, bucket));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString(
        'utf8',
      );
    } catch {
      return null;
    }
  }

  private bucket(): number {
    return Math.floor(this.now() / MATCH_TOKEN_BUCKET_MS);
  }

  private aad(binding: MatchTokenBinding, bucket: number): Buffer {
    return Buffer.from(
      JSON.stringify([
        VERSION,
        binding.userId,
        binding.sessionTenantId,
        binding.otherTenantId,
        bucket,
      ]),
    );
  }

  private iv(
    binding: MatchTokenBinding,
    customerId: string,
    bucket: number,
  ): Buffer {
    return createHmac('sha256', this.ivKey)
      .update(
        JSON.stringify([
          VERSION,
          binding.userId,
          binding.sessionTenantId,
          binding.otherTenantId,
          customerId,
          bucket,
        ]),
      )
      .digest()
      .subarray(0, IV_BYTES);
  }
}
