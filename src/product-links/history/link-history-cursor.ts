/**
 * linked-products / T12 (doc 75 §8.1) — the opaque `nextCursor` of
 * GET /products/:id/link-history: base64url JSON of the last row's
 * (createdAt, id). The next page starts strictly after it in the
 * (createdAt DESC, id DESC) order, so rows with the same timestamp are
 * neither repeated nor skipped.
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';

export interface HistoryCursor {
  at: Date;
  id: string;
}

export function encodeHistoryCursor(key: HistoryCursor): string {
  return Buffer.from(
    JSON.stringify({ t: key.at.toISOString(), i: key.id }),
  ).toString('base64url');
}

export function decodeHistoryCursor(raw: string): HistoryCursor {
  let parsed: unknown;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error('not base64url');
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidArgumentError('cursor is invalid');
  }
  const { t, i } = (parsed ?? {}) as { t?: unknown; i?: unknown };
  if (typeof t !== 'string' || typeof i !== 'string' || i.length === 0)
    throw new InvalidArgumentError('cursor is invalid');
  const at = new Date(t);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== t)
    throw new InvalidArgumentError('cursor is invalid');
  return { at, id: i };
}
