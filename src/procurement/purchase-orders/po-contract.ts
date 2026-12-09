import type { PurchaseOrderIssueSummary } from './po-issue-summary';
import { createHash } from 'node:crypto';
import {
  parseSupplierId,
  parseSupplierIdempotencyKey,
  SupplierContractError,
} from '../suppliers/supplier-contract';

export const UNITS_OF_MEASURE = [
  'UNIDAD',
  'CAJA',
  'BOLSA',
  'METRO',
  'CENTIMETRO',
  'KILOGRAMO',
  'GRAMO',
  'LITRO',
  'HORA',
  'SESION',
  'DIA',
  'CONSULTA',
  'CURSO',
  'PAQUETE',
] as const;
export type UnitOfMeasure = (typeof UNITS_OF_MEASURE)[number];
export type TaxBasis = 'INCLUDES_TAX' | 'EXCLUDES_TAX';
export interface InformedUnitCost {
  amount: string | null;
  currency: 'MXN' | null;
  unit: UnitOfMeasure | null;
  taxBasis: TaxBasis | null;
}
export interface OrderLine {
  lineId: string;
  productId: string | null;
  variantId: string | null;
  orderedQuantity: string | null;
  informedUnitCost: InformedUnitCost | null;
}
export interface OrderInput {
  supplierId: string | null;
  note: string | null;
  location: { detail: string | null };
  lines: OrderLine[];
}
export interface PurchaseOrderReplace {
  expectedVersion: number;
  order: OrderInput;
}
export interface PurchaseOrderDelete {
  expectedVersion: number;
}
export interface PurchaseOrderConfirm {
  expectedVersion: number;
  expectedSupplierVersion: number | null;
  expectedReferenceToken: string | null;
}
export interface PurchaseOrderCancel {
  expectedVersion: number;
}
export const PURCHASE_ORDER_STATUSES = [
  'DRAFT',
  'CONFIRMED',
  'CANCELLED',
  // po-receiving (doc 69 §2): goods receipts and close-short.
  'PARTIALLY_RECEIVED',
  'RECEIVED',
  'CLOSED',
] as const;
export type PurchaseOrderStatus = (typeof PURCHASE_ORDER_STATUSES)[number];
export interface PurchaseOrderListQuery {
  supplierId?: string;
  status?: PurchaseOrderStatus;
  search?: string;
  limit: number;
  cursor?: string;
}
export interface SupplierDisplaySnapshot {
  id: string;
  displayName: string;
  status: 'ACTIVE' | 'ARCHIVED';
}
export interface LineSubtotal {
  lineId: string;
  subtotal: { amount: string; currency: 'MXN'; taxBasis: TaxBasis } | null;
}
export type PurchaseOrderIssueCode =
  | 'SUPPLIER_REQUIRED'
  | 'SUPPLIER_ARCHIVED'
  | 'LINES_REQUIRED'
  | 'PRODUCT_REQUIRED'
  | 'VARIANT_REQUIRED'
  | 'REFERENCE_UNAVAILABLE'
  | 'REFERENCE_INCOMPATIBLE'
  | 'UNIT_MISMATCH'
  | 'QUANTITY_REQUIRED'
  | 'QUANTITY_FRACTION_NOT_ALLOWED'
  | 'COST_AMOUNT_REQUIRED'
  | 'COST_CURRENCY_REQUIRED'
  | 'COST_UNIT_REQUIRED'
  | 'COST_TAX_BASIS_REQUIRED';
export interface PurchaseOrderIssue {
  path: string;
  code: PurchaseOrderIssueCode;
}
/**
 * po-receiving (doc 69 §2): each line of the PO detail adds its progress as
 * canonical decimal strings, like `orderedQuantity`. Pending is
 * `max(0, ordered - received - closed)`; null while `orderedQuantity` is null.
 */
export interface PurchaseOrderLineView extends OrderLine {
  receivedQuantity: string;
  pendingQuantity: string | null;
  closedQuantity: string;
  /**
   * Always present: true when receiving this line requires lots (stocked
   * PRODUCT with lots and expirations, no variant). Read live.
   */
  useLotsAndExpirations: boolean;
  /**
   * bulk-procurement-read-gaps (doc 73 §10.1): the product's bulk flags, read
   * live like `useLotsAndExpirations` (variant lines take their product's).
   * `false` / 1 / null for an integer product or a line without a product.
   */
  soldInBulk: boolean;
  quantityScale: number;
  displayUnit: 'kg' | 'l' | null;
}
export interface PurchaseOrder extends Omit<OrderInput, 'lines'> {
  lines: PurchaseOrderLineView[];
  id: string;
  version: number;
  status: PurchaseOrderStatus;
  createdAt: string;
  updatedAt: string;
  supplierDisplaySnapshot: SupplierDisplaySnapshot | null;
  lineDisplaySnapshots: Array<{
    lineId: string;
    productName: string | null;
    variantName: string | null;
    unit: UnitOfMeasure | null;
  }>;
  lineSubtotals: LineSubtotal[];
  locationSnapshot: {
    tenantId: string;
    tenantName: string;
    detail: string | null;
  };
  validation: { issues: PurchaseOrderIssue[] };
  /** Checklist grouping of `validation.issues` (lines per family + order-level codes). */
  issueSummary: PurchaseOrderIssueSummary;
  /** Checklist items the FE shows as «N avisos»; 0 when the order has no issues. */
  checklistItemCount: number;
  /** Live supplier version (tenant-qualified); null without a supplier row. */
  supplierCurrentVersion: number | null;
  /** Opaque; null means the references are incomplete or invalid. */
  referenceToken: string | null;
  canConfirm: boolean;
  confirmedAt: string | null;
  confirmedBy: { displayName: string } | null;
  cancelledAt: string | null;
  cancelledBy: { displayName: string } | null;
  /** po-receiving: set only when the order was closed short (CLOSED). */
  closedAt: string | null;
  closedBy: { displayName: string } | null;
  closeReason: string | null;
}
export interface PurchaseOrderTotal {
  amount: string;
  currency: 'MXN';
  taxBasis: TaxBasis;
}
export interface PurchaseOrderSummary {
  id: string;
  version: number;
  status: PurchaseOrderStatus;
  supplierDisplaySnapshot: SupplierDisplaySnapshot | null;
  lineCount: number;
  issueCount: number;
  issueSummary: PurchaseOrderIssueSummary;
  checklistItemCount: number;
  /** One exact sum per tax basis (EXCLUDES_TAX, then INCLUDES_TAX); never mixed. */
  totals: PurchaseOrderTotal[] | null;
  note: string | null;
  locationDetail: string | null;
  createdAt: string;
  updatedAt: string;
}
/** D30: current catalog cost, shaped like `informedUnitCost` to prefill a line. */
export interface PurchaseOrderCurrentCostQuery {
  productId: string;
  variantId: string | null;
}
export interface PurchaseOrderCurrentCost {
  productId: string;
  variantId: string | null;
  /** null when the catalog has no purchase cost (0) for the product/variant. */
  currentUnitCost: {
    amount: string;
    currency: 'MXN';
    unit: UnitOfMeasure;
    taxBasis: TaxBasis;
  } | null;
}
/** D29: send the confirmed PO PDF; `to` null means the supplier's email. */
export interface PurchaseOrderEmailRequest {
  to: string | null;
}
export interface PurchaseOrderEmailResult {
  orderId: string;
  sentTo: string[];
  sentAt: string;
}
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

const ERROR_STATUS = {
  MALFORMED: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  ORDER_VERSION_CONFLICT: 409,
  SUPPLIER_ARCHIVED: 409,
  ORDER_NOT_READY: 409,
  ELIGIBILITY_CHANGED: 409,
  SUPPLIER_VERSION_CONFLICT: 409,
  ORDER_STATE_CONFLICT: 409,
  // po-receiving (doc 69 §7): an order with goods received is closed short,
  // never cancelled.
  ORDER_HAS_RECEIPTS: 409,
  IDEMPOTENCY_KEY_CONFLICT: 409,
  IDEMPOTENCY_KEY_IN_FLIGHT: 409,
  // D29: sending the PO needs a recipient (supplier email or explicit `to`).
  SUPPLIER_EMAIL_MISSING: 409,
  INTERNAL_ERROR: 500,
  // D29: the mail provider rejected the message; nothing was recorded as sent.
  EMAIL_DELIVERY_FAILED: 502,
} as const;
export type PurchaseOrderErrorCode = keyof typeof ERROR_STATUS;
export type PurchaseOrderErrorEnvelope = {
  [Code in PurchaseOrderErrorCode]: {
    statusCode: (typeof ERROR_STATUS)[Code];
    error: Code;
  };
}[PurchaseOrderErrorCode];
/** Value-free feature error; reused supplier failures are translated at admission. */
export class PurchaseOrderContractError extends Error {
  constructor(readonly code: PurchaseOrderErrorCode) {
    super(code);
  }
}
export function purchaseOrderErrorEnvelope(
  error: unknown,
): PurchaseOrderErrorEnvelope {
  const code =
    (error instanceof PurchaseOrderContractError ||
      error instanceof SupplierContractError) &&
    Object.hasOwn(ERROR_STATUS, error.code)
      ? (error.code as PurchaseOrderErrorCode)
      : 'INTERNAL_ERROR';
  return {
    statusCode: ERROR_STATUS[code],
    error: code,
  } as PurchaseOrderErrorEnvelope;
}
function malformed(): never {
  throw new PurchaseOrderContractError('MALFORMED');
}
function parse<T>(read: () => T): T {
  try {
    return read();
  } catch {
    malformed();
  }
}
function fields(
  value: unknown,
  keys: readonly string[],
  required = keys,
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) malformed();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) malformed();
  const result = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !keys.includes(key)) malformed();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) malformed();
    result[key] = descriptor.value;
  }
  if (required.some((key) => !Object.hasOwn(result, key))) malformed();
  return result;
}
function text(value: unknown, max: number): string {
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    /[\uD800-\uDFFF]/u.test(value) ||
    [...value].length > max
  )
    malformed();
  return value;
}
function nullable<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === null ? null : read(value);
}
function choice<T extends string>(value: unknown, options: readonly T[]): T {
  if (typeof value !== 'string' || !options.includes(value as T)) malformed();
  return value as T;
}
export const QUANTITY_PATTERN = /^(0|[1-9][0-9]{0,8})(\.[0-9]{1,3})?$/;
const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,4})?$/;
function decimal(value: unknown, pattern: RegExp, positive: boolean): string {
  if (
    typeof value !== 'string' ||
    !pattern.test(value) ||
    (positive && !/[1-9]/.test(value))
  )
    malformed();
  return value;
}
function cost(value: unknown): InformedUnitCost {
  const data = fields(value, ['amount', 'currency', 'unit', 'taxBasis']);
  return {
    amount: nullable(data.amount, (value) =>
      decimal(value, AMOUNT_PATTERN, false),
    ),
    currency: nullable(data.currency, (value) => choice(value, ['MXN'])),
    unit: nullable(data.unit, (value) => choice(value, UNITS_OF_MEASURE)),
    taxBasis: nullable(data.taxBasis, (value) =>
      choice(value, ['INCLUDES_TAX', 'EXCLUDES_TAX']),
    ),
  };
}
function line(value: unknown): OrderLine {
  const data = fields(value, [
    'lineId',
    'productId',
    'variantId',
    'orderedQuantity',
    'informedUnitCost',
  ]);
  const productId = nullable(data.productId, parseSupplierId);
  const variantId = nullable(data.variantId, parseSupplierId);
  if (variantId !== null && productId === null) malformed();
  return {
    lineId: parseSupplierId(data.lineId),
    productId,
    variantId,
    orderedQuantity: nullable(data.orderedQuantity, (value) =>
      decimal(value, QUANTITY_PATTERN, true),
    ),
    informedUnitCost: nullable(data.informedUnitCost, cost),
  };
}
/** Decoded JSON only: transport must reject duplicate raw JSON members separately. */
export function parseOrderInput(value: unknown): OrderInput {
  return parse(() => {
    const data = fields(value, ['supplierId', 'note', 'location', 'lines']);
    const location = fields(data.location, ['detail']);
    if (!Array.isArray(data.lines) || data.lines.length > 200) malformed();
    // Inspect descriptors instead of invoking array getters; reject holes/extras.
    const array: unknown[] = data.lines;
    if (Reflect.ownKeys(array).length !== array.length + 1) malformed();
    const lines: OrderLine[] = [];
    const ids = new Set<string>();
    for (let index = 0; index < array.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(array, String(index));
      if (!descriptor?.enumerable || !('value' in descriptor)) malformed();
      const item = line(descriptor.value);
      if (ids.has(item.lineId)) malformed();
      ids.add(item.lineId);
      lines.push(item);
    }
    return {
      supplierId: nullable(data.supplierId, parseSupplierId),
      note: nullable(data.note, (value) => text(value, 2000)),
      location: {
        detail: nullable(location.detail, (value) => text(value, 500)),
      },
      lines,
    };
  });
}
function version(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    malformed();
  return value;
}
export function parsePurchaseOrderReplace(
  value: unknown,
): PurchaseOrderReplace {
  return parse(() => {
    const data = fields(value, ['expectedVersion', 'order']);
    return {
      expectedVersion: version(data.expectedVersion),
      order: parseOrderInput(data.order),
    };
  });
}
export function parsePurchaseOrderDelete(value: unknown): PurchaseOrderDelete {
  return parse(() => {
    const data = fields(value, ['expectedVersion']);
    return { expectedVersion: version(data.expectedVersion) };
  });
}
export function parsePurchaseOrderConfirm(
  value: unknown,
): PurchaseOrderConfirm {
  return parse(() => {
    const data = fields(value, [
      'expectedVersion',
      'expectedSupplierVersion',
      'expectedReferenceToken',
    ]);
    return {
      expectedVersion: version(data.expectedVersion),
      expectedSupplierVersion: nullable(data.expectedSupplierVersion, version),
      expectedReferenceToken: nullable(data.expectedReferenceToken, (value) =>
        text(value, 200),
      ),
    };
  });
}
export function parsePurchaseOrderCancel(value: unknown): PurchaseOrderCancel {
  return parse(() => {
    const data = fields(value, ['expectedVersion']);
    return { expectedVersion: version(data.expectedVersion) };
  });
}
export function parsePurchaseOrderId(value: unknown): string {
  return parse(() => parseSupplierId(value));
}
export function parsePurchaseOrderIdempotencyKey(rawHeaders: unknown): string {
  return parse(() => parseSupplierIdempotencyKey(rawHeaders));
}
export function parsePurchaseOrderListQuery(
  value: unknown,
): PurchaseOrderListQuery {
  return parse(() => {
    const data = fields(
      value,
      ['supplierId', 'status', 'search', 'limit', 'cursor'],
      [],
    );
    const result: PurchaseOrderListQuery = { limit: 25 };
    if (Object.hasOwn(data, 'search')) {
      // Reject invalid Unicode/NUL before trimming; bound the effective term.
      const search = text(data.search, Infinity).trim();
      text(search, 200);
      if (search) result.search = search;
    }
    if (Object.hasOwn(data, 'supplierId'))
      result.supplierId = parseSupplierId(data.supplierId);
    if (Object.hasOwn(data, 'status'))
      result.status = choice(data.status, PURCHASE_ORDER_STATUSES);
    if (Object.hasOwn(data, 'limit')) {
      if (
        typeof data.limit !== 'string' ||
        !/^[1-9][0-9]{0,2}$/.test(data.limit) ||
        Number(data.limit) > 100
      )
        malformed();
      result.limit = Number(data.limit);
    }
    if (Object.hasOwn(data, 'cursor')) {
      if (typeof data.cursor !== 'string' || !data.cursor.length) malformed();
      result.cursor = data.cursor;
    }
    return result;
  });
}
/** D30 query; arrays/duplicates and unknown members are rejected. */
export function parsePurchaseOrderCurrentCostQuery(
  value: unknown,
): PurchaseOrderCurrentCostQuery {
  return parse(() => {
    const data = fields(value, ['productId', 'variantId'], ['productId']);
    return {
      productId: parseSupplierId(data.productId),
      variantId: Object.hasOwn(data, 'variantId')
        ? parseSupplierId(data.variantId)
        : null,
    };
  });
}
/** D29 send body: `{}` or `{ to }` with one plausible address. */
export function parsePurchaseOrderEmailRequest(
  value: unknown,
): PurchaseOrderEmailRequest {
  return parse(() => {
    const data = fields(value, ['to'], []);
    if (!Object.hasOwn(data, 'to')) return { to: null };
    const to = text(data.to, 254);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) malformed();
    return { to };
  });
}
/** Fixed schema-order UTF-8 JSON with CAS; operation/target namespace is receipt-owned. */
export function hashPurchaseOrderBody(
  operation: 'create' | 'replace' | 'delete' | 'confirm' | 'cancel',
  value: unknown,
): string {
  const parsers = {
    create: parseOrderInput,
    replace: parsePurchaseOrderReplace,
    delete: parsePurchaseOrderDelete,
    confirm: parsePurchaseOrderConfirm,
    cancel: parsePurchaseOrderCancel,
  };
  if (!Object.hasOwn(parsers, operation)) malformed();
  const body = parsers[operation](value);
  return createHash('sha256')
    .update(JSON.stringify(body), 'utf8')
    .digest('hex');
}
