/**
 * branch-transfers / T1 — wire contract of branch transfers (doc 71
 * `docs/frontend-handoff/71-traspasos.md`). Strict, value-free parsers in the
 * receiving style (doc 69): unknown members, accessors and wrong types are
 * MALFORMED; purely syntactic business rules (quantities, lot sums,
 * duplicates) are raised here, everything else under the command locks.
 */
import { createHash } from 'node:crypto';
import {
  parseSupplierId,
  parseSupplierIdempotencyKey,
} from '../procurement/suppliers/supplier-contract';

export const TRANSFER_STATUSES = [
  'DRAFT',
  'SENT',
  'RECEIVED',
  'RECEIVED_WITH_DIFFERENCES',
  'CANCELLED',
] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];
export const TRANSFER_ROLES = ['sent', 'incoming', 'all'] as const;
export type TransferRole = (typeof TRANSFER_ROLES)[number];
export const COPY_POLICIES = ['ASK', 'AUTO'] as const;
export type CopyPolicy = (typeof COPY_POLICIES)[number];
export const TRANSFER_COST_POLICIES = [
  'LAST_COST',
  'WEIGHTED_AVERAGE',
  'KEEP',
] as const;
export type TransferCostPolicy = (typeof TRANSFER_COST_POLICIES)[number];

export const MAX_TRANSFER_INT = 2147483647;

export interface TransferLotInput {
  lotId: string;
  quantity: number;
}
export interface TransferLineInput {
  productId: string;
  variantId: string | null;
  quantity: number;
  /** Explicit source lots; null = FEFO over non-expired lots at send. */
  lots: TransferLotInput[] | null;
}
export interface TransferDraftInput {
  destTenantId: string;
  notes: string | null;
  lines: TransferLineInput[];
}
export type TransferDraftUpdateInput = TransferDraftInput & {
  expectedVersion: number;
};
export interface TransferVersionInput {
  expectedVersion: number;
}
export interface TransferCancelInput {
  expectedVersion: number;
  /** Required to recall a SENT transfer; optional for a DRAFT. */
  reason: string | null;
}
export interface TransferSettings {
  folioPrefix: string;
  nextFolioNumber: number;
  staleDays: number;
  copyPolicy: CopyPolicy;
  copyPrices: boolean;
  costPolicy: TransferCostPolicy;
  version: number;
}
export type TransferSettingsInput = Omit<TransferSettings, 'version'> & {
  expectedVersion: number;
};
export interface TransferListQuery {
  role: TransferRole;
  status?: TransferStatus;
  stale?: boolean;
  page: number;
  limit: number;
}

export interface TransferRequestedLot extends TransferLotInput {
  quantityDisplay: string;
}
export interface TransferSentLot {
  lotId: string;
  lotNumber: string;
  expirationDate: string;
  quantity: number;
  quantityDisplay: string;
}

// ---------------------------------------------------------------------------
// T2 — receipt in the destination and shortage resolution (doc 71 §10)
// ---------------------------------------------------------------------------

export const DESTINATION_MODES = ['MATCH', 'COPY', 'PICK'] as const;
export type DestinationMode = (typeof DESTINATION_MODES)[number];
export const SHORTAGE_ACTIONS = ['RETURN_TO_SOURCE', 'WRITE_OFF'] as const;
export type ShortageAction = (typeof SHORTAGE_ACTIONS)[number];
export type MatchedBy = 'LINK' | 'BARCODE' | 'SKU' | 'NONE';
/**
 * Receipt warnings shown on the preview and stored on the line.
 * `DESTINATION_SCALE_MISMATCH` (bulk-selling / T3) is preview-only: the
 * receive itself refuses that destination with 409 TRANSFER_SCALE_MISMATCH.
 * `NOT_RECEIVED` (zero receive) is receive-only: the line arrived with 0
 * units, so it has no destination product and its whole quantity is the
 * shortage.
 */
export type ReceiveWarning =
  | 'DESTINATION_WITHOUT_LOTS'
  | 'NOT_RECEIVED'
  | 'LOT_EXPIRATION_DIFFERS'
  | 'COPY_CODE_DROPPED'
  | 'DESTINATION_SCALE_MISMATCH';

export interface ReceiveDestinationInput {
  mode: DestinationMode;
  productId: string | null;
  variantId: string | null;
}
export interface ReceiveLineInput {
  lineId: string;
  receivedQuantity: number;
  surplusNote: string | null;
  /** null = take the preview proposal (copyPolicy AUTO only). */
  destination: ReceiveDestinationInput | null;
}
export interface TransferReceiveInput {
  expectedVersion: number;
  lines: ReceiveLineInput[];
}
export interface TransferResolveInput {
  expectedVersion: number;
  lineId: string;
  action: ShortageAction;
  reason: string;
}
export interface ReceivePreviewLine {
  lineId: string;
  /** Base units (grams / millilitres when `quantityScale` is 1000). */
  quantity: number;
  quantityScale: number;
  displayUnit: 'kg' | 'l' | null;
  quantityDisplay: string;
  proposal: {
    mode: 'MATCH' | 'COPY';
    matchedBy: MatchedBy;
    productId: string | null;
    variantId: string | null;
    productName: string;
    variantName: string | null;
    /**
     * Read gaps: folio of the transfer whose receipt saved / last refreshed
     * the link (`matchedBy: LINK` only); null for links saved before the
     * column existed, for a transfer this sucursal cannot see, and for every
     * other `matchedBy`.
     */
    linkedFromFolio: string | null;
  };
  lots: Array<{
    lotNumber: string;
    expirationDate: string;
    quantity: number;
    quantityDisplay: string;
  }>;
  untrackedQuantity: number;
  untrackedQuantityDisplay: string;
  warnings: ReceiveWarning[];
}
export interface ReceivePreview {
  transferId: string;
  version: number;
  copyPolicy: CopyPolicy;
  lines: ReceivePreviewLine[];
}
export interface ShortageResolutionView {
  action: ShortageAction;
  reason: string;
  resolvedAt: string;
  resolvedBy: { displayName: string };
}
export interface TransferLine {
  id: string;
  position: number;
  sourceProductId: string;
  sourceVariantId: string | null;
  productName: string;
  variantName: string | null;
  sku: string | null;
  unit: string;
  /** Base units: grams / millilitres when `quantityScale` is 1000. */
  quantity: number;
  /** bulk-selling / T3 (S7): source product scale snapshot (1 / 1000). */
  quantityScale: number;
  displayUnit: 'kg' | 'l' | null;
  quantityDisplay: string;
  /**
   * Lots chosen by hand in the draft (null = FEFO). `quantity` is base units;
   * bulk-procurement-read-gaps adds `quantityDisplay` in the line scale.
   */
  requestedLots: TransferRequestedLot[] | null;
  /** Lots that left the source at send (null while DRAFT / never sent). */
  sentLots: TransferSentLot[] | null;
  /** Units that left the untracked portion (or the variant) at send. */
  untrackedQuantity: number | null;
  untrackedQuantityDisplay: string | null;
  // T2 receipt fields: null until received (`warnings` = []).
  receivedQuantity: number | null;
  shortageQuantity: number | null;
  surplusQuantity: number | null;
  receivedQuantityDisplay: string | null;
  shortageQuantityDisplay: string | null;
  surplusQuantityDisplay: string | null;
  surplusNote: string | null;
  /** Ids of the DESTINATION product / variant the units entered. */
  destinationProductId: string | null;
  destinationVariantId: string | null;
  /** Read gaps: their names, frozen at receive (null before). */
  destinationProductName: string | null;
  destinationVariantName: string | null;
  shortageResolution: ShortageResolutionView | null;
  warnings: ReceiveWarning[];
  /**
   * Read gaps: what the SOURCE could send now for this line, read live.
   * Only for the source viewing a DRAFT; null otherwise (never computed for
   * the destination).
   */
  availableAtSource: TransferAvailability | null;
}
/**
 * Available stock in the source (doc 71 §4.2): the variant's quantity on a
 * variant line; otherwise the non-expired lots plus the untracked portion
 * (what FEFO can take). Base units, never negative.
 */
export interface TransferAvailability {
  quantity: number;
  quantityScale: number;
  displayUnit: 'kg' | 'l' | null;
  quantityDisplay: string;
}
export interface TransferBranchRef {
  tenantId: string;
  name: string;
}
export interface Transfer {
  id: string;
  folio: string;
  status: TransferStatus;
  version: number;
  /** Relative to the session's sucursal. */
  direction: 'OUTGOING' | 'INCOMING';
  source: TransferBranchRef;
  destination: TransferBranchRef;
  notes: string | null;
  /** SENT for longer than the viewer branch `staleDays`. */
  stale: boolean;
  /** Read gaps: the viewer branch `staleDays` (default 3). */
  staleDays: number;
  totalQuantity: number;
  lines: TransferLine[];
  createdBy: { displayName: string };
  createdAt: string;
  updatedAt: string;
  sentAt: string | null;
  sentBy: { displayName: string } | null;
  cancelledAt: string | null;
  cancelledBy: { displayName: string } | null;
  cancelReason: string | null;
  receivedAt: string | null;
  receivedBy: { displayName: string } | null;
}
export interface TransferCounts {
  /** Everything the viewer sends, drafts included (`role=sent`). */
  sent: number;
  /** Everything sent to the viewer (`role=incoming`). */
  incoming: number;
  /** SENT for longer than the viewer `staleDays`, either role. */
  stale: number;
}
export interface TransferPage {
  items: Transfer[];
  total: number;
  page: number;
  limit: number;
  /** Read gaps: the viewer branch `staleDays` (default 3). */
  staleDays: number;
  /** Read gaps: the viewer's tab totals, independent of the filters. */
  counts: TransferCounts;
}
export interface BranchDirectoryEntry {
  id: string;
  name: string;
  slug: string;
}

const ERROR_STATUS = {
  MALFORMED: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  TRANSFER_DESTINATION_INVALID: 400,
  TRANSFER_LINE_DUPLICATE: 400,
  TRANSFER_QUANTITY_INVALID: 400,
  TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED: 400,
  TRANSFER_VARIANT_REQUIRED: 400,
  TRANSFER_PRODUCT_NOT_STOCKED: 400,
  LOTS_NOT_ENABLED: 400,
  LOTS_QUANTITY_MISMATCH: 400,
  TRANSFER_CANCEL_REASON_REQUIRED: 400,
  TRANSFER_NOT_SOURCE: 403,
  TRANSFER_NOT_DESTINATION: 403,
  TRANSFER_LINE_NOT_FOUND: 400,
  TRANSFER_SURPLUS_NOTE_REQUIRED: 400,
  TRANSFER_DESTINATION_REQUIRED: 400,
  TRANSFER_DESTINATION_PRODUCT_INVALID: 400,
  TRANSFER_NO_SHORTAGE: 409,
  TRANSFER_COPY_FAILED: 409,
  TRANSFER_LOT_EXPIRED: 409,
  TRANSFER_SCALE_MISMATCH: 409,
  TRANSFER_INSUFFICIENT_STOCK: 409,
  TRANSFER_STATE_CONFLICT: 409,
  TRANSFER_ALREADY_RECEIVED: 409,
  FOLIO_NUMBER_IN_USE: 409,
  VERSION_CONFLICT: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  IDEMPOTENCY_KEY_IN_FLIGHT: 409,
  INTERNAL_ERROR: 500,
} as const;
export type TransferErrorCode = keyof typeof ERROR_STATUS;
/**
 * `TRANSFER_INSUFFICIENT_STOCK` lists every line that cannot leave.
 * `required` / `available` are base units (grams / millilitres when
 * `quantityScale` is 1000); bulk-procurement-read-gaps adds the line scale,
 * `displayUnit` and their display strings (integer lines: 1, null,
 * `String(n)`).
 */
export interface TransferShortageDetails {
  shortages: Array<{
    lineId: string;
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
/**
 * bulk-procurement-read-gaps: `TRANSFER_SCALE_MISMATCH` names every line
 * whose product is in another scale: `productId` / `variantId` are the
 * line's source; `destinationProductId` is the destination product it hit
 * (null at send, where the source product itself changed scale);
 * `quantityScale` is the line's, `productQuantityScale` that product's.
 */
export interface TransferScaleMismatchDetails {
  mismatches: Array<{
    lineId: string;
    productId: string;
    variantId: string | null;
    destinationProductId: string | null;
    quantityScale: number;
    productQuantityScale: number;
  }>;
}
export type TransferErrorDetails =
  | TransferShortageDetails
  | TransferScaleMismatchDetails;
export interface TransferErrorEnvelope {
  statusCode: number;
  error: TransferErrorCode;
  details?: TransferErrorDetails;
}

/** Feature error (doc 71 envelope `{ statusCode, error, details? }`). */
export class TransferContractError extends Error {
  constructor(
    readonly code: TransferErrorCode,
    readonly details?: TransferErrorDetails,
  ) {
    super(code);
  }
}
export function transferErrorEnvelope(error: unknown): TransferErrorEnvelope {
  const known =
    error instanceof TransferContractError &&
    Object.hasOwn(ERROR_STATUS, error.code);
  const code = known ? error.code : 'INTERNAL_ERROR';
  return {
    statusCode: ERROR_STATUS[code],
    error: code,
    ...(known && error.details ? { details: error.details } : {}),
  };
}

function malformed(): never {
  throw new TransferContractError('MALFORMED');
}
/** Reused supplier parsers throw their own errors; they become MALFORMED. */
function parse<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof TransferContractError) throw error;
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
function choice<T extends string>(value: unknown, options: readonly T[]): T {
  if (typeof value !== 'string' || !options.includes(value as T)) malformed();
  return value as T;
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
    value > MAX_TRANSFER_INT
  )
    malformed();
  return value;
}
/** Decimals of a finite number as JS prints it (exponent form = too many). */
function decimalPlaces(value: number): number {
  const printed = String(value);
  if (/e/i.test(printed)) return Infinity;
  return printed.split('.')[1]?.length ?? 0;
}
/** Thousandths of a parsed quantity (≤ 3 decimals), exact for sums. */
const thousandths = (value: number) => Math.round(value * 1000);
/**
 * A JSON number or a decimal string, > 0 (≤ 0 is TRANSFER_QUANTITY_INVALID)
 * with at most 3 decimals (more is TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED).
 * bulk-selling / T3 (S7): a fraction is only accepted for a bulk product
 * (kg / l, converted to grams / millilitres by the commands); every other
 * product still takes whole units only (TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED
 * under the command locks).
 */
function quantity(value: unknown): number {
  let amount: number;
  if (typeof value === 'number' && Number.isFinite(value)) amount = value;
  else if (
    typeof value === 'string' &&
    /^-?(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/.test(value)
  )
    amount = Number(value);
  else malformed();
  if (amount <= 0) throw new TransferContractError('TRANSFER_QUANTITY_INVALID');
  if (decimalPlaces(amount) > 3)
    throw new TransferContractError('TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED');
  if (amount > MAX_TRANSFER_INT) malformed();
  return amount;
}

function lot(value: unknown): TransferLotInput {
  const data = fields(value, ['lotId', 'quantity']);
  return { lotId: id(data.lotId), quantity: quantity(data.quantity) };
}
function line(value: unknown): TransferLineInput {
  const data = fields(
    value,
    ['productId', 'variantId', 'quantity', 'lots'],
    ['productId', 'quantity'],
  );
  const amount = quantity(data.quantity);
  let lots: TransferLotInput[] | null = null;
  if (data.lots !== undefined && data.lots !== null) {
    lots = array(data.lots, 100).map(lot);
    if (new Set(lots.map((entry) => entry.lotId)).size !== lots.length)
      malformed();
    if (!lots.length) lots = null;
  }
  if (
    lots !== null &&
    lots.reduce((sum, entry) => sum + thousandths(entry.quantity), 0) !==
      thousandths(amount)
  )
    throw new TransferContractError('LOTS_QUANTITY_MISMATCH');
  return {
    productId: id(data.productId),
    variantId: optionalId(data.variantId),
    quantity: amount,
    lots,
  };
}
function draftFields(data: Record<string, unknown>): TransferDraftInput {
  const lines = array(data.lines, 200).map(line);
  if (!lines.length) malformed();
  const keys = lines.map((entry) => `${entry.productId}\n${entry.variantId}`);
  if (new Set(keys).size !== keys.length)
    throw new TransferContractError('TRANSFER_LINE_DUPLICATE');
  return {
    destTenantId: id(data.destTenantId),
    notes: optionalText(data.notes, 2000),
    lines,
  };
}

/** `POST /inventory/transfers` (decoded JSON only). */
export function parseTransferDraftInput(value: unknown): TransferDraftInput {
  return parse(() =>
    draftFields(
      fields(
        value,
        ['destTenantId', 'notes', 'lines'],
        ['destTenantId', 'lines'],
      ),
    ),
  );
}
/** `PUT /inventory/transfers/:id/draft`: full replacement + CAS. */
export function parseTransferDraftUpdateInput(
  value: unknown,
): TransferDraftUpdateInput {
  return parse(() => {
    const data = fields(
      value,
      ['destTenantId', 'notes', 'lines', 'expectedVersion'],
      ['destTenantId', 'lines', 'expectedVersion'],
    );
    return {
      ...draftFields(data),
      expectedVersion: version(data.expectedVersion),
    };
  });
}
/** `DELETE /:id` and `POST /:id/send`. */
export function parseTransferVersionInput(
  value: unknown,
): TransferVersionInput {
  return parse(() => {
    const data = fields(value, ['expectedVersion']);
    return { expectedVersion: version(data.expectedVersion) };
  });
}
export function parseTransferCancelInput(value: unknown): TransferCancelInput {
  return parse(() => {
    const data = fields(
      value,
      ['expectedVersion', 'reason'],
      ['expectedVersion'],
    );
    return {
      expectedVersion: version(data.expectedVersion),
      reason: optionalText(data.reason, 500),
    };
  });
}
export function parseTransferSettingsInput(
  value: unknown,
): TransferSettingsInput {
  return parse(() => {
    const data = fields(value, [
      'folioPrefix',
      'nextFolioNumber',
      'staleDays',
      'copyPolicy',
      'copyPrices',
      'costPolicy',
      'expectedVersion',
    ]);
    const prefix = text(data.folioPrefix, 10).trim();
    // folio = prefix + number with no separator: a trailing digit would make
    // two prefixes compose the same folio ("T3" + 1 = "T" + 31).
    if (!/^[A-Za-z0-9-]{0,10}$/.test(prefix) || /[0-9]$/.test(prefix))
      malformed();
    const stale = data.staleDays;
    if (
      typeof stale !== 'number' ||
      !Number.isInteger(stale) ||
      stale < 1 ||
      stale > 365
    )
      malformed();
    if (typeof data.copyPrices !== 'boolean') malformed();
    return {
      folioPrefix: prefix,
      nextFolioNumber: version(data.nextFolioNumber),
      staleDays: stale,
      copyPolicy: choice(data.copyPolicy, COPY_POLICIES),
      copyPrices: data.copyPrices,
      costPolicy: choice(data.costPolicy, TRANSFER_COST_POLICIES),
      expectedVersion: version(data.expectedVersion),
    };
  });
}
/** Received quantity: whole, ≥ 0 (0 = nothing arrived). */
function receivedQuantity(value: unknown): number {
  if (value === 0 || value === '0') return 0;
  return quantity(value);
}
function destination(value: unknown): ReceiveDestinationInput | null {
  if (value === undefined || value === null) return null;
  const data = fields(value, ['mode', 'productId', 'variantId'], ['mode']);
  const mode = choice(data.mode, DESTINATION_MODES);
  const productId = optionalId(data.productId);
  const variantId = optionalId(data.variantId);
  if (mode === 'COPY' && (productId !== null || variantId !== null))
    malformed();
  if (mode === 'PICK' && productId === null) malformed();
  if (productId === null && variantId !== null) malformed();
  return { mode, productId, variantId };
}
function receiveLine(value: unknown): ReceiveLineInput {
  const data = fields(
    value,
    ['lineId', 'receivedQuantity', 'surplusNote', 'destination'],
    ['lineId', 'receivedQuantity'],
  );
  return {
    lineId: id(data.lineId),
    receivedQuantity: receivedQuantity(data.receivedQuantity),
    surplusNote: optionalText(data.surplusNote, 500),
    destination: destination(data.destination),
  };
}
/** `POST /inventory/transfers/:id/receive` (doc 71 §10.2). */
export function parseTransferReceiveInput(
  value: unknown,
): TransferReceiveInput {
  return parse(() => {
    const data = fields(value, ['expectedVersion', 'lines']);
    const lines = array(data.lines, 200).map(receiveLine);
    if (new Set(lines.map((entry) => entry.lineId)).size !== lines.length)
      malformed();
    return { expectedVersion: version(data.expectedVersion), lines };
  });
}
/** `POST /inventory/transfers/:id/resolve-shortage` (doc 71 §10.3). */
export function parseTransferResolveInput(
  value: unknown,
): TransferResolveInput {
  return parse(() => {
    const data = fields(value, [
      'expectedVersion',
      'lineId',
      'action',
      'reason',
    ]);
    const reason = optionalText(data.reason, 500);
    if (reason === null) malformed();
    return {
      expectedVersion: version(data.expectedVersion),
      lineId: id(data.lineId),
      action: choice(data.action, SHORTAGE_ACTIONS),
      reason,
    };
  });
}

/** `GET /inventory/transfers` query (single values; arrays rejected). */
export function parseTransferListQuery(value: unknown): TransferListQuery {
  return parse(() => {
    const data = fields(
      value,
      ['role', 'status', 'stale', 'page', 'limit'],
      [],
    );
    const positive = (raw: unknown, max: number): number => {
      if (typeof raw !== 'string' || !/^[1-9][0-9]{0,8}$/.test(raw))
        malformed();
      const number = Number(raw);
      if (number > max) malformed();
      return number;
    };
    const query: TransferListQuery = {
      role: data.role === undefined ? 'all' : choice(data.role, TRANSFER_ROLES),
      page: data.page === undefined ? 1 : positive(data.page, 1_000_000),
      limit: data.limit === undefined ? 25 : positive(data.limit, 100),
    };
    if (data.status !== undefined)
      query.status = choice(data.status, TRANSFER_STATUSES);
    if (data.stale !== undefined)
      query.stale = choice(data.stale, ['true', 'false'] as const) === 'true';
    return query;
  });
}
export function parseTransferId(value: unknown): string {
  return id(value);
}
/** Exactly one raw `Idempotency-Key` header (supplier/PO precedent). */
export function parseTransferIdempotencyKey(rawHeaders: unknown): string {
  return parse(() => parseSupplierIdempotencyKey(rawHeaders));
}
/** SHA-256 of the parsed body in fixed schema order (the CAS is included). */
export function hashTransferBody(body: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(body), 'utf8')
    .digest('hex');
}
