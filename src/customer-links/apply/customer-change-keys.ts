/**
 * linked-customers / T8 (S8, doc 76 §6.1, §10) — parsing of `changes`. Pure;
 * runs before anything is read or written:
 *
 *   - money keys → 400 LINKED_MONEY_NOT_PROPAGATED: the credit override
 *     (`creditEnabled`, `creditLimitCents`, `creditDays`, `creditNote`, any
 *     `credit*`), store credit (`storeCredit*`), `isTrusted` and sales
 *     (`sales`, `sale:…`). Money is per branch (S6, S8);
 *   - a key no CustomerChangeHandler parses → 400 LINKED_CHANGE_KEY_INVALID;
 *     also `archiveCustomer` together with `restoreCustomer`;
 *   - repeated keys keep their first position.
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { CUSTOMER_CHANGE_HANDLERS } from './customer-change-handlers';
import type { CustomerChange } from './customer-change.types';

export const LINKED_MONEY_NOT_PROPAGATED = 'LINKED_MONEY_NOT_PROPAGATED';
export const LINKED_CHANGE_KEY_INVALID = 'LINKED_CHANGE_KEY_INVALID';

const MONEY_KEY = /^(credit|storeCredit|isTrusted$|sales?(:|$))/;

export const isMoneyKey = (key: string): boolean => MONEY_KEY.test(key);

export function parseCustomerChangeKeys(
  keys: readonly string[],
): CustomerChange[] {
  if (!Array.isArray(keys as unknown) || keys.length === 0) {
    throw new InvalidArgumentError(
      'changes: give at least one change key',
      LINKED_CHANGE_KEY_INVALID,
    );
  }
  const out: CustomerChange[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (typeof key !== 'string' || !key) {
      throw new InvalidArgumentError(
        `changes: ${JSON.stringify(key)} is not a change key`,
        LINKED_CHANGE_KEY_INVALID,
      );
    }
    if (isMoneyKey(key)) {
      throw new InvalidArgumentError(
        `changes: "${key}" is money (credit, store credit, trusted customer or sales); it never propagates to linked branches`,
        LINKED_MONEY_NOT_PROPAGATED,
      );
    }
    if (seen.has(key)) continue;
    let change: CustomerChange | null = null;
    for (const handler of CUSTOMER_CHANGE_HANDLERS) {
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
  if (seen.has('archiveCustomer') && seen.has('restoreCustomer')) {
    throw new InvalidArgumentError(
      'changes: "archiveCustomer" and "restoreCustomer" cannot go together',
      LINKED_CHANGE_KEY_INVALID,
    );
  }
  return out;
}
