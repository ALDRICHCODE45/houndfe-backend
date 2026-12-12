/**
 * linked-products / T5 (doc 75 §5.1) — the extension point of «aplicar a
 * vinculados». A change key is parsed by exactly one LinkedChangeHandler;
 * the handler knows how to read the key's value from a branch snapshot, what
 * the source must have, which permissions the equivalent edit route needs in
 * the target, and which writes (LinkedWriteOp) put the source's value there.
 *
 * T6 (images, addVariant, removeVariant, archiveProduct, restoreProduct)
 * plugs in by adding handlers to LINKED_CHANGE_HANDLERS
 * (linked-change-handlers.ts) and, for writes the existing ops do not cover,
 * returning `{ op: 'custom', run }` ops (or a new op kind handled by
 * LinkedApplyExecutor). Preview, token, CONFLICT, UNCHANGED, permissions and
 * the per-branch transaction stay the same.
 */
import type {
  AppActions,
  AppSubjects,
} from '../../auth/authorization/domain/permission';
import type { LinkedProductSnapshot } from '../linked-read/linked-snapshot';

/** One parsed change key (fields are what its handler needs). */
export interface LinkedChange {
  key: string;
  kind: string;
  handler: LinkedChangeHandler;
  /** Product or variant field. */
  field?: string;
  /** variantLinkKey of `variant:<key>:…`. */
  linkKey?: string;
  /** globalPriceListId of `priceList:<id>` / `variant:<key>:price:<id>`. */
  globalPriceListId?: string;
}

export type ParsedChange = Omit<LinkedChange, 'handler'>;

/** A key's value in one branch; `found: false` = the variant is not linked. */
export type KeyRead = { found: true; value: unknown } | { found: false };

/** What preview / CONFLICT show of a key in one branch. */
export type FieldView =
  | { value: unknown }
  | { missing: true }
  | { redacted: true };

export type LinkedPermission = readonly [AppActions, AppSubjects];

/** Writes of one target branch, through the normal ProductsService paths. */
export type LinkedWriteOp =
  /** PATCH /products/:id */
  | { op: 'updateProduct'; dto: Record<string, unknown> }
  /** PATCH /products/:id/price-lists/:priceListId */
  | {
      op: 'updatePriceList';
      priceListRowId: string;
      dto: {
        priceCents?: number;
        tierPrices?: Array<{ minQuantity: number; priceCents: number }>;
      };
    }
  /** PATCH /products/:id/variants/:variantId */
  | { op: 'updateVariant'; variantId: string; dto: Record<string, unknown> }
  /** PUT /products/:id/variants/:variantId/prices/:priceListId */
  | {
      op: 'upsertVariantPrice';
      variantId: string;
      priceListRowId: string;
      dto: {
        priceCents: number;
        tierPrices?: Array<{ minQuantity: number; priceCents: number }>;
      };
    }
  /** DELETE /products/:id/variants/:variantId/prices/:priceListId */
  | { op: 'removeVariantPrice'; variantId: string; priceListRowId: string }
  /**
   * T6 escape hatch: any other write, run inside the same target
   * transaction and CLS scope (as the person, in the target branch).
   */
  | { op: 'custom'; key: string; run: (productId: string) => Promise<void> };

export interface LinkedChangeHandler {
  readonly kind: string;
  /** The parsed key when it is this handler's, else null. */
  parse(key: string): ParsedChange | null;
  /** Cost keys: redacted without `read:ProductCost` in that branch. */
  isCost(change: LinkedChange): boolean;
  read(snapshot: LinkedProductSnapshot, change: LinkedChange): KeyRead;
  /** Why the source cannot supply the key (→ 400), or null. */
  sourceProblem(
    source: LinkedProductSnapshot,
    change: LinkedChange,
  ): string | null;
  /** Equality of two values of the key (sameAsSource / UNCHANGED). */
  same(change: LinkedChange, a: unknown, b: unknown): boolean;
  /** Permissions of the equivalent edit route(s), in the TARGET branch. */
  permissions(change: LinkedChange): readonly LinkedPermission[];
  /**
   * The writes that put `value` (the source's) into `target`. May throw a
   * DomainError (→ SKIPPED VALIDATION for that branch). Runs inside the
   * target transaction.
   */
  write(
    change: LinkedChange,
    value: unknown,
    target: LinkedProductSnapshot,
  ): LinkedWriteOp[];
}
