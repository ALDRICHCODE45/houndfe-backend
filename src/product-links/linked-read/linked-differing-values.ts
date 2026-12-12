/**
 * linked-products / T8 (S7, doc 75 §3.3, §5.2) — `differingValues` of `GET
 * /products/:id/linked`: for exactly each `differingFields` key, the value
 * that key has in the OTHER (linked) branch, in the shape the phase-2
 * preview shows it (`fields[key].value`): the handler `read` of that key
 * through `fieldView`, so both always agree.
 *
 * The keys come from `differingFields`, which already drops cost keys when
 * cost is not compared (read:ProductCost in both branches); no value is
 * added that is not in that list. `hasVariants` (compared, but a stock key
 * no change handler parses) reads its snapshot field like any product field.
 */
import { LINKED_CHANGE_HANDLERS } from '../apply/linked-change-handlers';
import type { LinkedChange } from '../apply/linked-change.types';
import { fieldView } from '../apply/linked-change-view';
import type { LinkedProductSnapshot } from './linked-snapshot';

function changeOf(key: string): LinkedChange | null {
  for (const handler of LINKED_CHANGE_HANDLERS) {
    const parsed = handler.parse(key);
    if (parsed) return { ...parsed, handler };
  }
  return null;
}

export function differingValues(
  target: LinkedProductSnapshot,
  keys: readonly string[],
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const key of keys) {
    const change = changeOf(key);
    if (!change) {
      values[key] =
        target.fields[key as keyof LinkedProductSnapshot['fields']] ?? null;
      continue;
    }
    // Cost keys only reach here when cost is compared (readable there).
    const view = fieldView(change, target, true);
    if ('value' in view) values[key] = view.value;
  }
  return values;
}
