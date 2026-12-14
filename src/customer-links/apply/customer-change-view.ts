/**
 * linked-customers / T8 (doc 76 §6) — what the person may see of a key in
 * one branch, and the branch token.
 *
 *   - `{ redacted: true }`: `phone` without `read:CustomerPhone` there;
 *   - `{ value }` otherwise.
 *
 * The token is OPAQUE to clients: a hash of the branch, its customer and the
 * views above of exactly the requested keys (key order does not matter). It
 * hashes only what the person may see there, so it never encodes a phone
 * they cannot read (a hash of a phone number could be brute-forced); a
 * change of a redacted phone is therefore not detected as CONFLICT (apply
 * writes such a phone anyway, see LinkedCustomerChangesApply).
 */
import { createHash } from 'node:crypto';
import { canonical } from '../../product-links/linked-read/linked-differing-fields';
import { isPhoneKey, readSource, readTarget } from './customer-change-handlers';
import type {
  CustomerApplySnapshot,
  CustomerChange,
  FieldView,
} from './customer-change.types';

export function fieldView(
  change: CustomerChange,
  snapshot: CustomerApplySnapshot,
  canReadPhone: boolean,
): FieldView {
  if (isPhoneKey(change) && !canReadPhone) return { redacted: true };
  return { value: readTarget(change, snapshot) };
}

/** What `source.values` shows of a key (preview): the value apply copies. */
export function sourceView(
  change: CustomerChange,
  source: CustomerApplySnapshot,
  canReadPhone: boolean,
): FieldView {
  if (isPhoneKey(change) && !canReadPhone) return { redacted: true };
  return { value: readSource(change, source) };
}

export function fieldViews(
  changes: readonly CustomerChange[],
  snapshot: CustomerApplySnapshot,
  canReadPhone: boolean,
): Record<string, FieldView> {
  return Object.fromEntries(
    changes.map((c) => [c.key, fieldView(c, snapshot, canReadPhone)]),
  );
}

const TOKEN_VERSION = 'v1';

export function linkedCustomerToken(
  tenantId: string,
  customerId: string,
  views: Record<string, FieldView>,
): string {
  const digest = createHash('sha256')
    .update(canonical({ t: tenantId, c: customerId, f: views }))
    .digest('base64url');
  return `${TOKEN_VERSION}.${digest}`;
}
