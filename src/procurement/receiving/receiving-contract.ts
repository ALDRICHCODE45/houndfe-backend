/**
 * po-receiving / T1 — wire contract of purchase receiving (doc 69
 * `docs/frontend-handoff/69-recepcion-de-compras.md`). Strict, value-free
 * parsers: unknown members, accessors and wrong types are MALFORMED; the
 * business codes of doc 69 §7 are raised where the rule is purely syntactic
 * (quantities), everything else is decided under the command locks.
 */
import { createHash } from 'node:crypto';
import {
  parseSupplierId,
  parseSupplierIdempotencyKey,
} from '../suppliers/supplier-contract';
import type { UnitOfMeasure } from '../purchase-orders/po-contract';

export const COST_POLICIES = ['LAST_COST', 'WEIGHTED_AVERAGE', 'KEEP'] as const;
export type CostPolicy = (typeof COST_POLICIES)[number];
export const OVER_RECEIPT_POLICIES = [
  'BLOCK',
  'ALLOW_WITH_NOTE',
  'ALLOW_WITH_TOLERANCE',
] as const;
export type OverReceiptPolicy = (typeof OVER_RECEIPT_POLICIES)[number];
/** Values a command (POST receipt, PATCH payment) may set. */
export const PAYMENT_STATUSES = ['PAID', 'OWED'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
/**
 * Stored / wire values: VOID is set only by reversing an OWED receipt (doc 69
 * §3.2) — not supplier debt, the amount is kept for history.
 */
export const STORED_PAYMENT_STATUSES = [...PAYMENT_STATUSES, 'VOID'] as const;
export type StoredPaymentStatus = (typeof STORED_PAYMENT_STATUSES)[number];
export type ReceiptTaxBasis = 'INCLUDES_TAX' | 'EXCLUDES_TAX';

export const MAX_RECEIPT_INT = 2147483647;

export interface ReceiptLotInput {
  lotNumber: string;
  expirationDate: string;
  manufactureDate: string | null;
  quantity: number;
}
export interface ReceiptLineInput {
  orderLineId: string | null;
  productId: string;
  variantId: string | null;
  quantity: number;
  unitCost: { amount: string; taxBasis: ReceiptTaxBasis };
  costPolicy: CostPolicy | null;
  overReceiptNote: string | null;
  lots: ReceiptLotInput[] | null;
}
export interface ReceiptInput {
  orderId: string | null;
  supplierId: string;
  supplierInvoiceNumber: string | null;
  /** ISO 8601; null = the server clock at receipt time. */
  receivedAt: string | null;
  note: string | null;
  costPolicy: CostPolicy | null;
  payment: { status: PaymentStatus; dueDate: string | null };
  lines: ReceiptLineInput[];
}
export interface PaymentInput {
  expectedVersion: number;
  status: PaymentStatus;
  /** OWED only: `undefined` (omitted) keeps the current date, null clears it. */
  dueDate: string | null | undefined;
}
export interface CloseOrderInput {
  expectedVersion: number;
  reason: string;
  /** Closes only these lines' pending quantity; null = every line. */
  lineIds: string[] | null;
}
/** Doc 69 §3.2: reverse the whole receipt. */
export interface ReverseReceiptInput {
  expectedVersion: number;
  reason: string;
}
export interface ReceivingSettings {
  folioPrefix: string;
  nextFolioNumber: number;
  overReceiptPolicy: OverReceiptPolicy;
  overReceiptTolerancePercent: number;
  defaultCostPolicy: CostPolicy;
  version: number;
}
/** PUT body: the GET shape with `expectedVersion` (CAS) instead of `version`. */
export type ReceivingSettingsInput = Omit<ReceivingSettings, 'version'> & {
  expectedVersion: number;
};
export interface GoodsReceiptListQuery {
  supplierId?: string;
  orderId?: string;
  paymentStatus?: StoredPaymentStatus;
  status?: 'ACTIVE' | 'REVERSED';
  /** Business-day range on `receivedAt`, inclusive (YYYY-MM-DD). */
  from?: string;
  to?: string;
  page: number;
  limit: number;
}
export interface GoodsReceiptPage {
  items: GoodsReceipt[];
  total: number;
  page: number;
  limit: number;
}

export interface GoodsReceiptLot {
  lotId: string;
  lotNumber: string;
  expirationDate: string;
  manufactureDate: string | null;
  /** Base units (grams / millilitres on a bulk line). */
  quantity: number;
  quantityDisplay: string;
  lotCreated: boolean;
}
export interface GoodsReceiptLine {
  id: string;
  position: number;
  orderLineId: string | null;
  outsideOrder: boolean;
  productId: string;
  variantId: string | null;
  productName: string;
  variantName: string | null;
  unit: UnitOfMeasure;
  /** Base units: grams / millilitres when `quantityScale` is 1000. */
  receivedQuantity: number;
  /** bulk-selling / T3 (S7): 1000 on a bulk line (snapshot), 1 otherwise. */
  quantityScale: number;
  displayUnit: 'kg' | 'l' | null;
  receivedQuantityDisplay: string;
  unitCost: { amount: string; taxBasis: ReceiptTaxBasis };
  unitCostNetCents: number;
  costPolicyApplied: CostPolicy;
  previousCostNetCents: number;
  newCostNetCents: number;
  subtotalCents: number;
  taxCents: number;
  overReceiptQuantity: number;
  overReceiptQuantityDisplay: string;
  overReceiptNote: string | null;
  stockApplied: boolean;
  lots: GoodsReceiptLot[];
}
export interface GoodsReceipt {
  id: string;
  folio: string;
  status: 'ACTIVE' | 'REVERSED';
  version: number;
  orderId: string | null;
  supplierId: string;
  /** Supplier display name frozen at receipt time. */
  supplierDisplaySnapshot: string;
  supplierInvoiceNumber: string | null;
  receivedAt: string;
  note: string | null;
  costPolicy: CostPolicy | null;
  payment: {
    status: StoredPaymentStatus;
    dueDate: string | null;
    amountCents: number;
  };
  /**
   * True only for a REVERSED receipt that stays PAID: the money already left
   * and the supplier owes it back (refunds arrive with accounts payable).
   */
  refundDue: boolean;
  totals: { subtotalCents: number; taxCents: number; totalCents: number };
  lines: GoodsReceiptLine[];
  createdBy: { displayName: string };
  createdAt: string;
  updatedAt: string;
  reversedAt: string | null;
  reversedBy: { displayName: string } | null;
  reverseReason: string | null;
}

/**
 * Reverse response (doc 69 §3.2): the receipt detail plus `costReverted`,
 * always false — the lines keep `previousCostNetCents` / `newCostNetCents`
 * as stored so a manual correction knows the value before the receipt.
 */
export type ReversedGoodsReceipt = GoodsReceipt & { costReverted: false };

const ERROR_STATUS = {
  MALFORMED: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  ORDER_NOT_RECEIVABLE: 409,
  ORDER_SUPPLIER_MISMATCH: 400,
  ORDER_LINE_NOT_FOUND: 400,
  RECEIPT_LINE_PRODUCT_MISMATCH: 400,
  RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED: 400,
  RECEIPT_QUANTITY_INVALID: 400,
  RECEIPT_VARIANT_REQUIRED: 400,
  LOTS_REQUIRED: 400,
  LOTS_NOT_ENABLED: 400,
  LOTS_QUANTITY_MISMATCH: 400,
  LOT_EXPIRATION_MISMATCH: 409,
  OVER_RECEIPT_BLOCKED: 409,
  OVER_RECEIPT_TOLERANCE_EXCEEDED: 409,
  OVER_RECEIPT_NOTE_REQUIRED: 400,
  RECEIPT_STOCK_CONSUMED: 409,
  RECEIPT_SCALE_MISMATCH: 409,
  RECEIPT_ALREADY_REVERSED: 409,
  ORDER_HAS_RECEIPTS: 409,
  ORDER_STATE_CONFLICT: 409,
  SUPPLIER_ARCHIVED: 409,
  FOLIO_NUMBER_IN_USE: 409,
  VERSION_CONFLICT: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  IDEMPOTENCY_KEY_IN_FLIGHT: 409,
  INTERNAL_ERROR: 500,
} as const;
export type ReceivingErrorCode = keyof typeof ERROR_STATUS;
/**
 * Doc 69 §3.2: `RECEIPT_STOCK_CONSUMED` lists what is missing. `required` /
 * `available` are base units (grams / millilitres when `quantityScale` is
 * 1000); bulk-procurement-read-gaps adds the scale, `displayUnit` and their
 * display strings (integer products: 1, null, `String(n)`).
 */
export interface ReceivingErrorDetails {
  shortages: Array<{
    productId: string;
    variantId: string | null;
    lotId: string | null;
    required: number;
    available: number;
    quantityScale: number;
    displayUnit: 'kg' | 'l' | null;
    requiredDisplay: string;
    availableDisplay: string;
  }>;
}
export interface ReceivingErrorEnvelope {
  statusCode: number;
  error: ReceivingErrorCode;
  details?: ReceivingErrorDetails;
}

/** Feature error (doc 69 §7 envelope `{ statusCode, error, details? }`). */
export class ReceivingContractError extends Error {
  constructor(
    readonly code: ReceivingErrorCode,
    readonly details?: ReceivingErrorDetails,
  ) {
    super(code);
  }
}
export function receivingErrorEnvelope(error: unknown): ReceivingErrorEnvelope {
  const known =
    error instanceof ReceivingContractError &&
    Object.hasOwn(ERROR_STATUS, error.code);
  const code = known ? error.code : 'INTERNAL_ERROR';
  return {
    statusCode: ERROR_STATUS[code],
    error: code,
    ...(known && error.details ? { details: error.details } : {}),
  };
}

function malformed(): never {
  throw new ReceivingContractError('MALFORMED');
}
/** Reused supplier parsers throw their own errors; they become MALFORMED. */
function parse<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof ReceivingContractError) throw error;
    malformed();
  }
}
function fields(
  value: unknown,
  keys: readonly string[],
  required: readonly string[] = keys,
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
function array(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) malformed();
  const items: unknown[] = value;
  if (Reflect.ownKeys(items).length !== items.length + 1) malformed();
  return items.map((_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(items, String(index));
    if (!descriptor?.enumerable || !('value' in descriptor)) malformed();
    return descriptor.value as unknown;
  });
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
/** Trimmed, non-empty text; `null`/absent stays null. */
function optionalText(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = text(value, max).trim();
  return trimmed.length ? trimmed : null;
}
function requiredText(value: unknown, max: number): string {
  const trimmed = text(value, Infinity).trim();
  if (!trimmed.length) malformed();
  return text(trimmed, max);
}
function choice<T extends string>(value: unknown, options: readonly T[]): T {
  if (typeof value !== 'string' || !options.includes(value as T)) malformed();
  return value as T;
}
function optionalChoice<T extends string>(
  value: unknown,
  options: readonly T[],
): T | null {
  return value === undefined || value === null ? null : choice(value, options);
}
function id(value: unknown): string {
  return parse(() => parseSupplierId(value));
}
function optionalId(value: unknown): string | null {
  return value === undefined || value === null ? null : id(value);
}
function version(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_RECEIPT_INT
  )
    malformed();
  return value;
}
/** Calendar date `YYYY-MM-DD` that exists. */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}
function calendarDate(value: unknown): string {
  if (typeof value !== 'string' || !isCalendarDate(value)) malformed();
  return value;
}
function optionalDate(value: unknown): string | null {
  return value === undefined || value === null ? null : calendarDate(value);
}
function instant(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(
      value,
    ) ||
    Number.isNaN(Date.parse(value))
  )
    malformed();
  return new Date(value).toISOString();
}
const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,4})?$/;
/**
 * Doc 69 §1 + bulk-selling / T3 (S7): a JSON number or a decimal string,
 * > 0, with at most 3 decimals (a 4th decimal is
 * RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED; ≤ 0 is RECEIPT_QUANTITY_INVALID).
 * Whether a fraction is accepted depends on the product, decided under the
 * command locks: a bulk product reads the quantity in kg / l (converted to
 * grams / millilitres), every other product still takes whole units only
 * (RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED).
 */
/** Decimals of a finite number as JS prints it (exponent form = too many). */
export function decimalPlaces(value: number): number {
  const printed = String(value);
  if (/e/i.test(printed)) return Infinity;
  return printed.split('.')[1]?.length ?? 0;
}
function quantity(value: unknown): number {
  let amount: number;
  if (typeof value === 'number' && Number.isFinite(value)) amount = value;
  else if (
    typeof value === 'string' &&
    /^-?(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/.test(value)
  )
    amount = Number(value);
  else malformed();
  if (amount <= 0) throw new ReceivingContractError('RECEIPT_QUANTITY_INVALID');
  if (decimalPlaces(amount) > 3)
    throw new ReceivingContractError('RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED');
  if (amount > MAX_RECEIPT_INT) malformed();
  return amount;
}

function lot(value: unknown): ReceiptLotInput {
  const data = fields(
    value,
    ['lotNumber', 'expirationDate', 'manufactureDate', 'quantity'],
    ['lotNumber', 'expirationDate', 'quantity'],
  );
  return {
    lotNumber: requiredText(data.lotNumber, 100),
    expirationDate: calendarDate(data.expirationDate),
    manufactureDate: optionalDate(data.manufactureDate),
    quantity: quantity(data.quantity),
  };
}
function line(value: unknown): ReceiptLineInput {
  const data = fields(
    value,
    [
      'orderLineId',
      'productId',
      'variantId',
      'quantity',
      'unitCost',
      'costPolicy',
      'overReceiptNote',
      'lots',
    ],
    ['productId', 'quantity', 'unitCost'],
  );
  const cost = fields(data.unitCost, ['amount', 'taxBasis']);
  if (typeof cost.amount !== 'string' || !AMOUNT_PATTERN.test(cost.amount))
    malformed();
  let lots: ReceiptLotInput[] | null = null;
  if (data.lots !== undefined && data.lots !== null) {
    lots = array(data.lots, 100).map(lot);
    if (new Set(lots.map((entry) => entry.lotNumber)).size !== lots.length)
      malformed();
    if (!lots.length) lots = null;
  }
  return {
    orderLineId: optionalId(data.orderLineId),
    productId: id(data.productId),
    variantId: optionalId(data.variantId),
    quantity: quantity(data.quantity),
    unitCost: {
      amount: cost.amount,
      taxBasis: choice(cost.taxBasis, ['INCLUDES_TAX', 'EXCLUDES_TAX']),
    },
    costPolicy: optionalChoice(data.costPolicy, COST_POLICIES),
    overReceiptNote: optionalText(data.overReceiptNote, 500),
    lots,
  };
}

/** Decoded JSON only (doc 69 §3.1). */
export function parseReceiptInput(value: unknown): ReceiptInput {
  return parse(() => {
    const data = fields(
      value,
      [
        'orderId',
        'supplierId',
        'supplierInvoiceNumber',
        'receivedAt',
        'note',
        'costPolicy',
        'payment',
        'lines',
      ],
      ['supplierId', 'payment', 'lines'],
    );
    const payment = fields(data.payment, ['status', 'dueDate'], ['status']);
    const status = choice(payment.status, PAYMENT_STATUSES);
    const dueDate = optionalDate(payment.dueDate);
    const lines = array(data.lines, 200).map(line);
    if (!lines.length) malformed();
    const orderLines = lines.flatMap((entry) =>
      entry.orderLineId ? [entry.orderLineId] : [],
    );
    if (new Set(orderLines).size !== orderLines.length) malformed();
    return {
      orderId: optionalId(data.orderId),
      supplierId: id(data.supplierId),
      supplierInvoiceNumber: optionalText(data.supplierInvoiceNumber, 100),
      receivedAt: instant(data.receivedAt),
      note: optionalText(data.note, 2000),
      costPolicy: optionalChoice(data.costPolicy, COST_POLICIES),
      // dueDate only applies to OWED (doc 69 §3.1).
      payment: { status, dueDate: status === 'OWED' ? dueDate : null },
      lines,
    };
  });
}
export function parsePaymentInput(value: unknown): PaymentInput {
  return parse(() => {
    const data = fields(
      value,
      ['expectedVersion', 'status', 'dueDate'],
      ['expectedVersion', 'status'],
    );
    const status = choice(data.status, PAYMENT_STATUSES);
    // Omitted keeps the current date, null clears it; PAID always clears.
    const dueDate =
      data.dueDate === undefined ? undefined : optionalDate(data.dueDate);
    return {
      expectedVersion: version(data.expectedVersion),
      status,
      dueDate: status === 'OWED' ? dueDate : null,
    };
  });
}
export function parseCloseOrderInput(value: unknown): CloseOrderInput {
  return parse(() => {
    const data = fields(
      value,
      ['expectedVersion', 'reason', 'lineIds'],
      ['expectedVersion', 'reason'],
    );
    let lineIds: string[] | null = null;
    if (data.lineIds !== undefined && data.lineIds !== null) {
      lineIds = array(data.lineIds, 200).map(id);
      if (!lineIds.length || new Set(lineIds).size !== lineIds.length)
        malformed();
    }
    return {
      expectedVersion: version(data.expectedVersion),
      reason: requiredText(data.reason, 500),
      lineIds,
    };
  });
}
export function parseReverseReceiptInput(value: unknown): ReverseReceiptInput {
  return parse(() => {
    const data = fields(value, ['expectedVersion', 'reason']);
    return {
      expectedVersion: version(data.expectedVersion),
      reason: requiredText(data.reason, 500),
    };
  });
}
export function parseReceivingSettingsInput(
  value: unknown,
): ReceivingSettingsInput {
  return parse(() => {
    const data = fields(value, [
      'folioPrefix',
      'nextFolioNumber',
      'overReceiptPolicy',
      'overReceiptTolerancePercent',
      'defaultCostPolicy',
      'expectedVersion',
    ]);
    const prefix = text(data.folioPrefix, 10).trim();
    // folio = prefix + number with no separator: a trailing digit would make
    // two prefixes compose the same folio ("C3" + 1 = "C" + 31).
    if (!/^[A-Za-z0-9-]{0,10}$/.test(prefix) || /[0-9]$/.test(prefix))
      malformed();
    const tolerance = data.overReceiptTolerancePercent;
    if (
      typeof tolerance !== 'number' ||
      !Number.isInteger(tolerance) ||
      tolerance < 0 ||
      tolerance > 1000
    )
      malformed();
    return {
      folioPrefix: prefix,
      nextFolioNumber: version(data.nextFolioNumber),
      overReceiptPolicy: choice(data.overReceiptPolicy, OVER_RECEIPT_POLICIES),
      overReceiptTolerancePercent: tolerance,
      defaultCostPolicy: choice(data.defaultCostPolicy, COST_POLICIES),
      expectedVersion: version(data.expectedVersion),
    };
  });
}
/** `GET /procurement/goods-receipts` query (single values; arrays rejected). */
export function parseGoodsReceiptListQuery(
  value: unknown,
): GoodsReceiptListQuery {
  return parse(() => {
    const data = fields(
      value,
      [
        'supplierId',
        'orderId',
        'paymentStatus',
        'status',
        'from',
        'to',
        'page',
        'limit',
      ],
      [],
    );
    const positive = (raw: unknown, max: number): number => {
      if (typeof raw !== 'string' || !/^[1-9][0-9]{0,8}$/.test(raw))
        malformed();
      const number = Number(raw);
      if (number > max) malformed();
      return number;
    };
    const query: GoodsReceiptListQuery = {
      page: data.page === undefined ? 1 : positive(data.page, 1_000_000),
      limit: data.limit === undefined ? 25 : positive(data.limit, 100),
    };
    if (data.supplierId !== undefined) query.supplierId = id(data.supplierId);
    if (data.orderId !== undefined) query.orderId = id(data.orderId);
    if (data.paymentStatus !== undefined)
      query.paymentStatus = choice(data.paymentStatus, STORED_PAYMENT_STATUSES);
    if (data.status !== undefined)
      query.status = choice(data.status, ['ACTIVE', 'REVERSED'] as const);
    if (data.from !== undefined) query.from = calendarDate(data.from);
    if (data.to !== undefined) query.to = calendarDate(data.to);
    if (query.from && query.to && query.from > query.to) malformed();
    return query;
  });
}
export function parseReceivingId(value: unknown): string {
  return id(value);
}
/** Exactly one raw `Idempotency-Key` header (supplier/PO precedent). */
export function parseReceivingIdempotencyKey(rawHeaders: unknown): string {
  return parse(() => parseSupplierIdempotencyKey(rawHeaders));
}
/** SHA-256 of the parsed body in fixed schema order (the CAS is included). */
export function hashReceivingBody(body: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(body), 'utf8')
    .digest('hex');
}
