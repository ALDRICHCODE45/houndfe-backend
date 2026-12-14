/**
 * linked-products / T9 (doc 75 §6.1) — the opaque `nextCursor` of
 * GET /product-links/suggestions: base64url JSON of the last row's
 * (product name, id). The next page starts strictly after it in the
 * (name, id) order, so it is stable while products are added or removed.
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';

export interface CursorKey {
  name: string;
  id: string;
}

export function encodeCursor(key: CursorKey): string {
  return Buffer.from(JSON.stringify({ n: key.name, i: key.id })).toString(
    'base64url',
  );
}

export function decodeCursor(raw: string | undefined): CursorKey | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error('not base64url');
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidArgumentError('cursor is invalid');
  }
  const { n, i } = (parsed ?? {}) as { n?: unknown; i?: unknown };
  if (typeof n !== 'string' || typeof i !== 'string' || i.length === 0)
    throw new InvalidArgumentError('cursor is invalid');
  return { name: n, id: i };
}
