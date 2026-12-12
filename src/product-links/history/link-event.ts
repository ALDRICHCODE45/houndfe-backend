/**
 * linked-products / T12 (S14, doc 75 §8, §8.1) — the shape every writer of
 * `product_link_events` fills. One row per target branch of an operation.
 *
 *   - `sourceProductId` / `targetProductId`: plain ids (no foreign key), so
 *     the history of a product survives the deletion of the other one. Null
 *     only when that side has no product (e.g. a copy that was not created).
 *   - `fields`: the keys of the operation (APPLY: applied = non-excluded
 *     keys; PAIR_VARIANTS: affected variantLinkKeys; COPY: the override keys
 *     of the copy; DISMISS / UNDISMISS: the pair's product ids, canonical
 *     order, kept from T9; LINK / UNLINK: none).
 *   - `excludedKeys`: APPLY only (the target's `excludeChanges`).
 *   - `warnings`: COST_NOT_COPIED / IMAGES_NOT_COPIED of the operation.
 *   - `code`: the error code of a SKIPPED VALIDATION.
 * Never a value: only key names (no cost in the history).
 */
export type LinkEventOp =
  | 'COPY'
  | 'APPLY'
  | 'LINK'
  | 'UNLINK'
  | 'PAIR_VARIANTS'
  | 'DISMISS'
  | 'UNDISMISS';

export const LINK_EVENT_OPS: readonly LinkEventOp[] = [
  'COPY',
  'APPLY',
  'LINK',
  'UNLINK',
  'PAIR_VARIANTS',
  'DISMISS',
  'UNDISMISS',
];

export interface LinkEventData {
  groupId: string | null;
  actorId: string;
  sourceTenantId: string;
  targetTenantId: string | null;
  sourceProductId: string | null;
  targetProductId: string | null;
  op: LinkEventOp;
  fields: string[];
  excludedKeys: string[];
  warnings: string[];
  status: string;
  reason: string | null;
  code: string | null;
}
