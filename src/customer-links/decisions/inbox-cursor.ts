/**
 * linked-customers / T5 (doc 76 §5.4) — the opaque `nextCursor` of the
 * possible-duplicates inbox: the last row's (createdAt, id) and the status
 * it was listed with. Not an authorization grant (the query always filters
 * by the session branch), so it is only encoded, not signed; anything
 * malformed decodes to null (→ 400 INVALID_ARGUMENT).
 */
import type { DecisionStatus } from './customer-decisions.store';

const VERSION = 1;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ID = /^[\w-]{1,100}$/;

export function encodeInboxCursor(
  status: DecisionStatus,
  createdAt: Date,
  id: string,
): string {
  return Buffer.from(
    JSON.stringify([VERSION, status, createdAt.toISOString(), id]),
  ).toString('base64url');
}

export function decodeInboxCursor(
  cursor: string,
  status: DecisionStatus,
): { createdAt: Date; id: string } | null {
  if (typeof cursor !== 'string' || cursor.length > 400) return null;
  try {
    const raw = Buffer.from(cursor, 'base64url');
    if (raw.toString('base64url') !== cursor) return null;
    const v: unknown = JSON.parse(raw.toString('utf8'));
    if (
      !Array.isArray(v) ||
      v.length !== 4 ||
      v[0] !== VERSION ||
      v[1] !== status ||
      typeof v[2] !== 'string' ||
      !ISO.test(v[2]) ||
      typeof v[3] !== 'string' ||
      !ID.test(v[3])
    ) {
      return null;
    }
    const createdAt = new Date(v[2]);
    if (Number.isNaN(createdAt.getTime())) return null;
    if (createdAt.toISOString() !== v[2]) return null;
    return { createdAt, id: v[3] };
  } catch {
    return null;
  }
}
