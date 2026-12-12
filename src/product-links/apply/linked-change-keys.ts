/**
 * linked-products / T5 (S10, S12, doc 75 §5.1, §10) — parsing of `changes`.
 * Pure; runs before anything is read or written:
 *
 *   - stock keys → 400 LINKED_STOCK_NOT_PROPAGATED (stock moves only by
 *     adjustments, transfers and receiving): `quantity`, `lots`,
 *     `initialStock`, `stockOnHand`, `availableToSell`, the same under
 *     `variant:<key>:`, and `hasVariants` (turning variants on zeroes the
 *     product's own stock in that branch);
 *   - a key no LinkedChangeHandler parses → 400 LINKED_CHANGE_KEY_INVALID;
 *     also `archiveProduct` together with `restoreProduct` (T6);
 *   - repeated keys keep their first position.
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { LINKED_STOCK_NOT_PROPAGATED } from '../copies/linked-copy-payload';
import {
  LINKED_CHANGE_HANDLERS,
  STOCK_PRODUCT_FIELDS,
} from './linked-change-handlers';
import type { LinkedChange } from './linked-change.types';

export { LINKED_STOCK_NOT_PROPAGATED };
export const LINKED_CHANGE_KEY_INVALID = 'LINKED_CHANGE_KEY_INVALID';

const STOCK_FIELDS: ReadonlySet<string> = new Set([
  'quantity',
  'lots',
  'initialStock',
  'stockOnHand',
  'availableToSell',
]);

const VARIANT_STOCK_KEY = /^variant:[^:]+:([^:]+)$/;

function isStockKey(key: string): boolean {
  if (STOCK_FIELDS.has(key) || STOCK_PRODUCT_FIELDS.has(key)) return true;
  const m = VARIANT_STOCK_KEY.exec(key);
  return m !== null && STOCK_FIELDS.has(m[1]);
}

export function parseChangeKeys(keys: readonly string[]): LinkedChange[] {
  if (!Array.isArray(keys as unknown) || keys.length === 0) {
    throw new InvalidArgumentError(
      'changes: give at least one change key',
      LINKED_CHANGE_KEY_INVALID,
    );
  }
  const out: LinkedChange[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (typeof key !== 'string' || !key) {
      throw new InvalidArgumentError(
        `changes: ${JSON.stringify(key)} is not a change key`,
        LINKED_CHANGE_KEY_INVALID,
      );
    }
    if (isStockKey(key)) {
      throw new InvalidArgumentError(
        `changes: "${key}" is stock; stock never propagates to linked branches (use adjustments, transfers or receiving there)`,
        LINKED_STOCK_NOT_PROPAGATED,
      );
    }
    if (seen.has(key)) continue;
    let change: LinkedChange | null = null;
    for (const handler of LINKED_CHANGE_HANDLERS) {
      const parsed = handler.parse(key);
      if (parsed) {
        change = { ...parsed, handler };
        break;
      }
    }
    if (!change) {
      throw new InvalidArgumentError(
        `changes: "${key}" is not a change key`,
        LINKED_CHANGE_KEY_INVALID,
      );
    }
    seen.add(key);
    out.push(change);
  }
  if (seen.has('archiveProduct') && seen.has('restoreProduct')) {
    throw new InvalidArgumentError(
      'changes: "archiveProduct" and "restoreProduct" cannot go together',
      LINKED_CHANGE_KEY_INVALID,
    );
  }
  return out;
}
