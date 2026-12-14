/**
 * linked-products / T5 (doc 75 §5.2, §5.3) — what the person may see of a
 * key in one branch, and the branch token.
 *
 *   - `{ missing: true }`: a variant key whose variant is not linked there;
 *   - `{ redacted: true }`: a cost key without `read:ProductCost` there;
 *   - `{ value }` otherwise.
 *
 * The token is OPAQUE to clients: a hash of the branch, its product and the
 * views above of exactly the requested keys (key order does not matter). It
 * hashes only what the person may see there, so it never encodes a cost they
 * cannot read (a hash of a small integer could be brute-forced); a change of
 * a redacted cost is therefore not detected as CONFLICT (it is written
 * anyway, see LinkedChangesApply).
 */
import { createHash } from 'node:crypto';
import type { LinkedProductSnapshot } from '../linked-read/linked-snapshot';
import { canonical } from '../linked-read/linked-differing-fields';
import type { FieldView, KeyRead, LinkedChange } from './linked-change.types';

export function fieldView(
  change: LinkedChange,
  snapshot: LinkedProductSnapshot,
  canReadCost: boolean,
): FieldView {
  const read = change.handler.read(snapshot, change);
  if (!read.found) return { missing: true };
  if (change.handler.isCost(change) && !canReadCost) return { redacted: true };
  return { value: read.value ?? null };
}

/**
 * T6 — the SOURCE's read of a key: the value apply copies. Operations read
 * the wanted state (`readSource`: `removeVariant` = gone, `archiveProduct`
 * = archived…); every other key its saved value (`read`).
 */
export function readSource(
  change: LinkedChange,
  source: LinkedProductSnapshot,
): KeyRead {
  return (change.handler.readSource ?? change.handler.read)(source, change);
}

/** What `source.values` shows of a key (preview). */
export function sourceView(
  change: LinkedChange,
  source: LinkedProductSnapshot,
  canReadCost: boolean,
): FieldView {
  const read = readSource(change, source);
  if (!read.found) return { missing: true };
  if (change.handler.isCost(change) && !canReadCost) return { redacted: true };
  return { value: read.value ?? null };
}

export function fieldViews(
  changes: readonly LinkedChange[],
  snapshot: LinkedProductSnapshot,
  canReadCost: boolean,
): Record<string, FieldView> {
  return Object.fromEntries(
    changes.map((c) => [c.key, fieldView(c, snapshot, canReadCost)]),
  );
}

const TOKEN_VERSION = 'v1';

export function linkedToken(
  tenantId: string,
  productId: string,
  views: Record<string, FieldView>,
): string {
  const digest = createHash('sha256')
    .update(canonical({ t: tenantId, p: productId, f: views }))
    .digest('base64url');
  return `${TOKEN_VERSION}.${digest}`;
}
