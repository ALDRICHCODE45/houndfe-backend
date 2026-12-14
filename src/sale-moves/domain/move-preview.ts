/**
 * move-sale / T1 (doc 79 §3) — pure pieces of the move preview: line
 * amounts, the target stock projection, payment method options of the
 * target catalog, the customer status, the folio peek and the till status.
 */
import type { PaymentMethodCategory, SalePaymentMethod } from '@prisma/client';

export interface LineAmountInput {
  quantity: number;
  unitPriceCents: number;
  discountAmountCents: number | null;
  prePriceCentsBeforeDiscount: number | null;
  promotionId: string | null;
}

/**
 * The NET line amount the sale charged: `unitPriceCents` is already after a
 * line discount; a buy-X-get-Y / advanced reward line additionally drops its
 * reward (the column shape `SaleItem.isBuyXGetYReward()` reads: pre-price ==
 * unit price, a promotion and a positive discount amount). Bulk lines never
 * reach the preview (HAS_BULK), so the scale is always 1.
 */
export function lineNetCents(line: LineAmountInput): number {
  const gross = line.unitPriceCents * line.quantity;
  const reward =
    line.promotionId !== null &&
    (line.discountAmountCents ?? 0) > 0 &&
    line.prePriceCentsBeforeDiscount === line.unitPriceCents
      ? (line.discountAmountCents ?? 0)
      : 0;
  return gross - reward;
}

export interface StockProjectionInput {
  /** Target product|variant key; null = no target product (not linked). */
  key: string | null;
  /** Target on hand; null = the target product does not track stock. */
  onHand: number | null;
  quantity: number;
}

export interface StockProjection {
  stockOnHand: number | null;
  stockAfter: number | null;
  negativeWarning: boolean;
}

/**
 * Target stock now and after the move, accumulated per target product /
 * variant in line order (two lines of the same product draw from the same
 * stock). The move may leave it negative (S6): `negativeWarning`.
 */
export function projectStock(
  lines: readonly StockProjectionInput[],
): (StockProjection | null)[] {
  const drawn = new Map<string, number>();
  return lines.map((line) => {
    if (line.key === null) return null;
    if (line.onHand === null)
      return { stockOnHand: null, stockAfter: null, negativeWarning: false };
    const total = (drawn.get(line.key) ?? 0) + line.quantity;
    drawn.set(line.key, total);
    const after = line.onHand - total;
    return {
      stockOnHand: line.onHand,
      stockAfter: after,
      negativeWarning: after < 0,
    };
  });
}

export interface CatalogMethod {
  id: string;
  name: string;
  category: PaymentMethodCategory;
}

export interface TargetMethodOption {
  paymentMethodId: string;
  name: string;
  type: PaymentMethodCategory;
  suggested: boolean;
}

const nameKey = (name: string | null | undefined) =>
  (name ?? '').trim().toLocaleLowerCase('es');

/**
 * The target methods a payment can land on (doc 79 §3): cash goes to the
 * target till's cash (undefined: nothing to choose); every other method gets
 * ALL active target methods of the same type, sorted by name, one
 * `suggested` — the same name if any, else the first of the type. `catalog`
 * must hold only the target's ACTIVE methods.
 */
export function paymentMethodOptions(
  method: SalePaymentMethod,
  originMethodName: string | null,
  catalog: readonly CatalogMethod[],
): TargetMethodOption[] | undefined {
  if (method === 'CASH') return undefined;
  const compatible = catalog
    .filter((m) => m.category === method)
    .sort(
      (a, b) => a.name.localeCompare(b.name, 'es') || (a.id < b.id ? -1 : 1),
    );
  const wanted = nameKey(originMethodName);
  const byName = wanted
    ? compatible.find((m) => nameKey(m.name) === wanted)
    : undefined;
  const suggestedId = (byName ?? compatible[0])?.id;
  return compatible.map((m) => ({
    paymentMethodId: m.id,
    name: m.name,
    type: m.category,
    suggested: m.id === suggestedId,
  }));
}

export type CustomerMoveStatus = 'LINKED' | 'NOT_LINKED' | 'NONE';

/**
 * A customer of the target that looks like the sale's customer, by the
 * duplicate-check rule (doc 76 §5.1, src/customer-links/duplicates): the
 * same phone or email. `customerId` is null without read:Customer there
 * (name and branch only); `matchToken` feeds the decision / LINK_EXISTING.
 */
export interface MoveCustomerCandidate {
  customerId: string | null;
  customerName: string;
  branchName: string;
  matchedBy: ('PHONE' | 'EMAIL')[];
  access: 'EDIT' | 'READ' | 'NONE';
  linkable: boolean;
  linkReason?: 'GROUP_CONFLICT';
  decision: 'PENDING' | null;
  matchToken: string;
}

export type CustomerMoveOption =
  | 'LINKED'
  | 'LINK_EXISTING'
  | 'COPY'
  | 'NO_CUSTOMER';

export interface CustomerTargetView {
  status: CustomerMoveStatus;
  targetCustomerId: string | null;
  name: string | null;
  options: CustomerMoveOption[];
  candidates: MoveCustomerCandidate[];
}

/**
 * Customer of the moved sale in the target (doc 79 §3, doc 76): the linked
 * one; else NOT_LINKED with COPY / NO_CUSTOMER and the duplicate-check
 * candidates — LINK_EXISTING only when one of them can actually be linked
 * (readable there and `linkable`).
 */
export function customerTarget(
  origin: { name: string } | null,
  linked: { customerId: string } | null,
  candidates: readonly MoveCustomerCandidate[],
): CustomerTargetView {
  if (!origin)
    return {
      status: 'NONE',
      targetCustomerId: null,
      name: null,
      options: [],
      candidates: [],
    };
  if (linked)
    return {
      status: 'LINKED',
      targetCustomerId: linked.customerId,
      name: origin.name,
      options: ['LINKED', 'NO_CUSTOMER'],
      candidates: [],
    };
  const canLink = candidates.some((c) => c.customerId !== null && c.linkable);
  return {
    status: 'NOT_LINKED',
    targetCustomerId: null,
    name: origin.name,
    options: canLink
      ? ['LINK_EXISTING', 'COPY', 'NO_CUSTOMER']
      : ['COPY', 'NO_CUSTOMER'],
    candidates: [...candidates],
  };
}

/** `A-YYYYMM-NNNNNN` of the UTC period (prisma-sale.repository allocateNextFolio). */
export function salePeriod(now: Date): string {
  return `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** The folio the next sale of the target would get, WITHOUT allocating it. */
export function nextFolioPeek(lastNumber: number | null, now: Date): string {
  return `A-${salePeriod(now)}-${String((lastNumber ?? 0) + 1).padStart(6, '0')}`;
}

/** OPEN = still takes POS money (open, no count started); else CLOSED. */
export function tillStatus(session: {
  status: string;
  frozenAt: Date | null;
}): 'OPEN' | 'CLOSED' {
  return session.status === 'OPEN' && session.frozenAt === null
    ? 'OPEN'
    : 'CLOSED';
}
