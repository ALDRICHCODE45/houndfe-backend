/**
 * move-user-customer / T6 (doc 80 §3.2, §3.3) — the staff-move preview
 * token. Same construction as the doc 79 sale-move token (move-token.ts:
 * canonical JSON per section, domain- and section-separated SHA-256, HMAC
 * over `base64url([1, issuedAtMs, hashes])`), with its own domain and the
 * three sections the contract names in `changed`:
 *
 *   blockers     the person's and the target's blockers (and who / where)
 *   openWork     the open-work groups, items, `required` flags, candidates
 *                and `keepOrigin`
 *   targetRoles  the target roles with `grantable`, the roles held there
 *
 * Valid 10 minutes (§3.2). The secret comes from the composition layer
 * (JWT_SECRET; rotating it invalidates open previews).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from '../../sale-moves/domain/move-token';

export const STAFF_MOVE_TOKEN_TTL_MS = 10 * 60 * 1000;
const DOMAIN = 'staff-move-preview-v1';
const VERSION = 1;
const MAX_TOKEN_LENGTH = 1024;

export const STAFF_MOVE_TOKEN_SECTIONS = [
  'blockers',
  'openWork',
  'targetRoles',
] as const;
export type StaffMoveTokenSection = (typeof STAFF_MOVE_TOKEN_SECTIONS)[number];

export type StaffMoveTokenState = Record<StaffMoveTokenSection, unknown>;
export type StaffMoveSectionHashes = Record<StaffMoveTokenSection, string>;

export interface StaffMoveTokenCheck {
  result: 'OK' | 'EXPIRED' | 'MISMATCH' | 'MALFORMED';
  changed: StaffMoveTokenSection[];
}

export function staffSectionHashes(
  state: StaffMoveTokenState,
): StaffMoveSectionHashes {
  const out = {} as StaffMoveSectionHashes;
  for (const section of STAFF_MOVE_TOKEN_SECTIONS)
    out[section] = createHash('sha256')
      .update(`${DOMAIN}\0${section}\0${canonicalJson(state[section])}`)
      .digest('base64url');
  return out;
}

const isHashes = (value: unknown): value is StaffMoveSectionHashes =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === STAFF_MOVE_TOKEN_SECTIONS.length &&
  STAFF_MOVE_TOKEN_SECTIONS.every(
    (s) =>
      typeof (value as Record<string, unknown>)[s] === 'string' &&
      /^[\w-]{43}$/.test((value as Record<string, string>)[s]),
  );

export class StaffMoveTokenSigner {
  constructor(private readonly secret: string) {
    if (!secret) throw new Error('StaffMoveTokenSigner needs a secret');
  }

  private mac(payload: string): Buffer {
    return createHmac('sha256', this.secret)
      .update(`${DOMAIN}\0${payload}`)
      .digest();
  }

  issue(hashes: StaffMoveSectionHashes, now: Date): string {
    const ordered = Object.fromEntries(
      STAFF_MOVE_TOKEN_SECTIONS.map((s) => [s, hashes[s]]),
    );
    const payload = Buffer.from(
      JSON.stringify([VERSION, now.getTime(), ordered]),
    ).toString('base64url');
    return `${payload}.${this.mac(payload).toString('base64url')}`;
  }

  expiresAt(issuedAt: Date): Date {
    return new Date(issuedAt.getTime() + STAFF_MOVE_TOKEN_TTL_MS);
  }

  private decode(
    token: unknown,
  ): { issuedAt: Date; hashes: StaffMoveSectionHashes } | null {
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
    current: StaffMoveSectionHashes,
    now: Date,
  ): StaffMoveTokenCheck {
    const decoded = this.decode(token);
    if (!decoded || decoded.issuedAt.getTime() > now.getTime())
      return { result: 'MALFORMED', changed: [] };
    if (now.getTime() - decoded.issuedAt.getTime() > STAFF_MOVE_TOKEN_TTL_MS)
      return { result: 'EXPIRED', changed: [] };
    const changed = STAFF_MOVE_TOKEN_SECTIONS.filter(
      (s) => decoded.hashes[s] !== current[s],
    );
    return { result: changed.length ? 'MISMATCH' : 'OK', changed };
  }
}
