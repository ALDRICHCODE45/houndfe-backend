/**
 * move-user-customer / T7 (doc 80 §4.2, §4.3) — the customer-move preview
 * token. Same construction as the doc 79 sale-move token and the staff-move
 * token (canonical JSON per section, domain- and section-separated SHA-256,
 * HMAC over `base64url([1, issuedAtMs, hashes])`), with its own domain and
 * the sections the move answers in `changed`:
 *
 *   blockers       who / where / mode, the customer's and the target's
 *                  blockers and the linked customer of the target
 *   copies         what the copy would carry (data, addresses, pets)
 *   targetMatches  the possible duplicates in the target
 *   quotations     the open quotations with `movable` / `reason`
 *
 * Valid 10 minutes. The secret comes from the composition layer
 * (JWT_SECRET; rotating it invalidates open previews).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from '../../sale-moves/domain/move-token';

export const CUSTOMER_MOVE_TOKEN_TTL_MS = 10 * 60 * 1000;
const DOMAIN = 'customer-move-preview-v1';
const VERSION = 1;
const MAX_TOKEN_LENGTH = 1024;

export const CUSTOMER_MOVE_TOKEN_SECTIONS = [
  'blockers',
  'copies',
  'targetMatches',
  'quotations',
] as const;
export type CustomerMoveTokenSection =
  (typeof CUSTOMER_MOVE_TOKEN_SECTIONS)[number];

export type CustomerMoveTokenState = Record<CustomerMoveTokenSection, unknown>;
export type CustomerMoveSectionHashes = Record<
  CustomerMoveTokenSection,
  string
>;

export interface CustomerMoveTokenCheck {
  result: 'OK' | 'EXPIRED' | 'MISMATCH' | 'MALFORMED';
  changed: CustomerMoveTokenSection[];
}

export function customerSectionHashes(
  state: CustomerMoveTokenState,
): CustomerMoveSectionHashes {
  const out = {} as CustomerMoveSectionHashes;
  for (const section of CUSTOMER_MOVE_TOKEN_SECTIONS)
    out[section] = createHash('sha256')
      .update(`${DOMAIN}\0${section}\0${canonicalJson(state[section])}`)
      .digest('base64url');
  return out;
}

const isHashes = (value: unknown): value is CustomerMoveSectionHashes =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === CUSTOMER_MOVE_TOKEN_SECTIONS.length &&
  CUSTOMER_MOVE_TOKEN_SECTIONS.every(
    (s) =>
      typeof (value as Record<string, unknown>)[s] === 'string' &&
      /^[\w-]{43}$/.test((value as Record<string, string>)[s]),
  );

export class CustomerMoveTokenSigner {
  constructor(private readonly secret: string) {
    if (!secret) throw new Error('CustomerMoveTokenSigner needs a secret');
  }

  private mac(payload: string): Buffer {
    return createHmac('sha256', this.secret)
      .update(`${DOMAIN}\0${payload}`)
      .digest();
  }

  issue(hashes: CustomerMoveSectionHashes, now: Date): string {
    const ordered = Object.fromEntries(
      CUSTOMER_MOVE_TOKEN_SECTIONS.map((s) => [s, hashes[s]]),
    );
    const payload = Buffer.from(
      JSON.stringify([VERSION, now.getTime(), ordered]),
    ).toString('base64url');
    return `${payload}.${this.mac(payload).toString('base64url')}`;
  }

  expiresAt(issuedAt: Date): Date {
    return new Date(issuedAt.getTime() + CUSTOMER_MOVE_TOKEN_TTL_MS);
  }

  private decode(
    token: unknown,
  ): { issuedAt: Date; hashes: CustomerMoveSectionHashes } | null {
    if (
      typeof token !== 'string' ||
      token.length > MAX_TOKEN_LENGTH ||
      !/^[\w-]+\.[\w-]{43}$/.test(token)
    )
      return null;
    const [payload, signature] = token.split('.');
    const expected = this.mac(payload);
    const given = Buffer.from(signature, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 3 ||
      parsed[0] !== VERSION ||
      !Number.isSafeInteger(parsed[1]) ||
      !isHashes(parsed[2])
    )
      return null;
    return { issuedAt: new Date(parsed[1] as number), hashes: parsed[2] };
  }

  verify(
    token: unknown,
    current: CustomerMoveSectionHashes,
    now: Date,
  ): CustomerMoveTokenCheck {
    const decoded = this.decode(token);
    if (!decoded || decoded.issuedAt.getTime() > now.getTime())
      return { result: 'MALFORMED', changed: [] };
    if (now.getTime() - decoded.issuedAt.getTime() > CUSTOMER_MOVE_TOKEN_TTL_MS)
      return { result: 'EXPIRED', changed: [] };
    const changed = CUSTOMER_MOVE_TOKEN_SECTIONS.filter(
      (s) => decoded.hashes[s] !== current[s],
    );
    return { result: changed.length ? 'MISMATCH' : 'OK', changed };
  }
}
