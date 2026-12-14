/**
 * move-sale / T1 (doc 79 §3, §4) — the preview token. It binds the move
 * (phase 2) to exactly what the person saw, section by section, so a stale
 * preview can say WHICH part changed (409 CONFLICT `changed: [...]`):
 *
 *   SALE     the sale (version, status, lines, payments, totals)
 *   STOCK    the target stock on hand of each linked line
 *   LINKS    each line's product / variant link and its candidates
 *   CUSTOMER the customer's status in the target and its candidates
 *   TILLS    the origin till and the person's writable target tills
 *   METHODS  the target payment-method options of each payment
 *
 * Each section is hashed as canonical JSON (`sectionHashes`, domain- and
 * section-separated SHA-256, base64url); the token is
 * `base64url([2, issuedAtMs, hashes]).HMAC-SHA256`. Valid 15 minutes. The
 * move recomputes the hashes from fresh data and `verify` returns MISMATCH
 * with `changed` = `changedSections(issued, now)`.
 *
 * Deterministic: the same state at the same instant gives the same token.
 * The secret comes from the composition layer (JWT_SECRET; rotating it
 * invalidates open previews). Domain-separated from every other HMAC of the
 * app by `DOMAIN`.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const MOVE_TOKEN_TTL_MS = 15 * 60 * 1000;
const DOMAIN = 'sale-move-preview-v2';
const VERSION = 2;
const MAX_TOKEN_LENGTH = 1024;

export const MOVE_TOKEN_SECTIONS = [
  'SALE',
  'STOCK',
  'LINKS',
  'CUSTOMER',
  'TILLS',
  'METHODS',
] as const;
export type MoveTokenSection = (typeof MOVE_TOKEN_SECTIONS)[number];

/** What a preview showed, per section (any JSON-able values). */
export type MoveTokenState = Record<MoveTokenSection, unknown>;
export type MoveSectionHashes = Record<MoveTokenSection, string>;

export type MoveTokenResult = 'OK' | 'EXPIRED' | 'MISMATCH' | 'MALFORMED';
export interface MoveTokenCheck {
  result: MoveTokenResult;
  /** Sections whose hash differs (only with MISMATCH), contract order. */
  changed: MoveTokenSection[];
}

/** JSON with object keys sorted recursively (arrays keep their order). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort())
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    return out;
  }
  return value === undefined ? null : value;
}

export function sectionHashes(state: MoveTokenState): MoveSectionHashes {
  const out = {} as MoveSectionHashes;
  for (const section of MOVE_TOKEN_SECTIONS)
    out[section] = createHash('sha256')
      .update(`${DOMAIN}\0${section}\0${canonicalJson(state[section])}`)
      .digest('base64url');
  return out;
}

/** The sections whose hash differs between two hash sets (contract order). */
export function changedSections(
  issued: MoveSectionHashes,
  current: MoveSectionHashes,
): MoveTokenSection[] {
  return MOVE_TOKEN_SECTIONS.filter((s) => issued[s] !== current[s]);
}

const isHashes = (value: unknown): value is MoveSectionHashes =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === MOVE_TOKEN_SECTIONS.length &&
  MOVE_TOKEN_SECTIONS.every(
    (s) =>
      typeof (value as Record<string, unknown>)[s] === 'string' &&
      /^[\w-]{43}$/.test((value as Record<string, string>)[s]),
  );

export class MoveTokenSigner {
  constructor(private readonly secret: string) {
    if (!secret) throw new Error('MoveTokenSigner needs a secret');
  }

  private mac(payload: string): Buffer {
    return createHmac('sha256', this.secret)
      .update(`${DOMAIN}\0${payload}`)
      .digest();
  }

  issue(hashes: MoveSectionHashes, now: Date): string {
    const ordered = Object.fromEntries(
      MOVE_TOKEN_SECTIONS.map((s) => [s, hashes[s]]),
    );
    const payload = Buffer.from(
      JSON.stringify([VERSION, now.getTime(), ordered]),
    ).toString('base64url');
    return `${payload}.${this.mac(payload).toString('base64url')}`;
  }

  /** The issued instant and hashes of a genuine token; null otherwise. */
  decode(token: string): { issuedAt: Date; hashes: MoveSectionHashes } | null {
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

  verify(token: string, current: MoveSectionHashes, now: Date): MoveTokenCheck {
    const decoded = this.decode(token);
    // A token from the future was not issued by this clock.
    if (!decoded || decoded.issuedAt.getTime() > now.getTime())
      return { result: 'MALFORMED', changed: [] };
    if (now.getTime() - decoded.issuedAt.getTime() > MOVE_TOKEN_TTL_MS)
      return { result: 'EXPIRED', changed: [] };
    const changed = changedSections(decoded.hashes, current);
    return { result: changed.length ? 'MISMATCH' : 'OK', changed };
  }
}
