import { createHash } from 'node:crypto';
import { validateHeaderValue } from 'node:http';

export type SupplierStatus = 'ACTIVE' | 'ARCHIVED';
/** D29 contact fields: optional on the wire; absent means "not provided". */
export interface SupplierContact {
  contactName?: string | null;
  phone?: string | null;
  email?: string | null;
}
export interface SupplierInput extends SupplierContact {
  displayName: string;
  termsText: string | null;
  status: SupplierStatus;
}
export type SupplierPatch = Partial<SupplierInput>;
export interface SupplierDelete {
  expectedVersion: number;
}
export interface SupplierUpdate {
  expectedVersion: number;
  changes: SupplierPatch;
}
export interface Supplier extends SupplierInput {
  contactName: string | null;
  phone: string | null;
  email: string | null;
  id: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}
export interface SupplierPage {
  items: Supplier[];
  nextCursor: string | null;
}
/** D28: duplicate names are allowed; this query only warns. */
export interface SupplierNameCheckQuery {
  displayName: string;
  excludeId?: string;
}
export interface SupplierNameCheck {
  displayName: string;
  duplicates: Pick<Supplier, 'id' | 'displayName' | 'status'>[];
}
export type SupplierHistoryEvent =
  | 'CREATED'
  | 'UPDATED'
  | 'ARCHIVED'
  | 'REACTIVATED'
  | 'DELETED';
/** COMPRAS-20: one entry per persisted supplier audit row, newest first. */
export interface SupplierHistoryEntry {
  version: number;
  event: SupplierHistoryEvent;
  /** Wire fields that differ from the previous version (empty on CREATED/DELETED). */
  changedFields: string[];
  actor: { displayName: string | null };
  occurredAt: string;
}
export interface SupplierHistory {
  supplierId: string;
  items: SupplierHistoryEntry[];
}
export interface SupplierListQuery {
  status: SupplierStatus | 'ALL';
  search?: string;
  limit: number;
  cursor?: string;
}

const ERROR_STATUS = {
  MALFORMED: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  SUPPLIER_VERSION_CONFLICT: 409,
  SUPPLIER_HAS_PURCHASE_ORDERS: 409,
  IDEMPOTENCY_KEY_CONFLICT: 409,
  IDEMPOTENCY_KEY_IN_FLIGHT: 409,
  INTERNAL_ERROR: 500,
} as const;
export type SupplierErrorCode = keyof typeof ERROR_STATUS;
export type SupplierErrorEnvelope = {
  [Code in SupplierErrorCode]: {
    statusCode: (typeof ERROR_STATUS)[Code];
    error: Code;
  };
}[SupplierErrorCode];

/** Value-free errors only; HTTP status mapping is separate from transport wiring. */
export class SupplierContractError extends Error {
  constructor(readonly code: SupplierErrorCode) {
    super(code);
  }
}

export function supplierErrorEnvelope(error: unknown): SupplierErrorEnvelope {
  const code =
    error instanceof SupplierContractError &&
    Object.hasOwn(ERROR_STATUS, error.code)
      ? error.code
      : 'INTERNAL_ERROR';
  return {
    statusCode: ERROR_STATUS[code],
    error: code,
  } as SupplierErrorEnvelope;
}

function malformed(): never {
  throw new SupplierContractError('MALFORMED');
}

/** Replace hostile proxy errors too; no rejected values or causes escape. */
function parse<T>(read: () => T): T {
  try {
    return read();
  } catch {
    malformed();
  }
}

/** Local closed-record admission, never invokes an input getter. */
function fields(
  value: unknown,
  allowed: readonly string[],
  required: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) malformed();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) malformed();
  const result = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) malformed();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) malformed();
    result[key] = descriptor.value;
  }
  if (required.some((key) => !Object.hasOwn(result, key))) malformed();
  return result;
}

/** PostgreSQL UTF-8 text: no NUL or lone surrogate; no NFC or whitespace rewrite. */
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

function status(value: unknown): SupplierStatus {
  if (value !== 'ACTIVE' && value !== 'ARCHIVED') malformed();
  return value;
}

/** Non-blank bounded text; no trimming or rewriting of accepted values. */
function filled(value: unknown, max: number): string {
  const result = text(value, max);
  if (!result.trim()) malformed();
  return result;
}

/** Digits with common separators, 7-20 digits; no letters. */
function phone(value: unknown): string {
  const result = filled(value, 30);
  if (!/^\+?[0-9 ()./-]+$/.test(result)) malformed();
  const digits = result.replace(/[^0-9]/g, '').length;
  if (digits < 7 || digits > 20) malformed();
  return result;
}

/** Pragmatic single-address check; delivery is the mailer's concern. */
function email(value: unknown): string {
  const result = filled(value, 254);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result)) malformed();
  return result;
}

const REQUIRED_KEYS = ['displayName', 'termsText', 'status'] as const;
const CONTACT_KEYS = ['contactName', 'phone', 'email'] as const;
const INPUT_KEYS = [...REQUIRED_KEYS, ...CONTACT_KEYS] as const;
function supplierFields(value: unknown, patch: boolean): SupplierPatch {
  const data = fields(value, INPUT_KEYS, patch ? [] : REQUIRED_KEYS);
  if (!Object.keys(data).length) malformed();
  const result: SupplierPatch = {};
  // Fixed field order also defines the canonical hash preimage.
  if (Object.hasOwn(data, 'displayName')) {
    result.displayName = text(data.displayName, 200);
    if (!result.displayName.trim()) malformed();
  }
  if (Object.hasOwn(data, 'termsText')) {
    result.termsText =
      data.termsText === null ? null : text(data.termsText, 4000);
  }
  if (Object.hasOwn(data, 'status')) result.status = status(data.status);
  // D29: contact keys enter the result (and hash preimage) only when sent, so
  // legacy bodies keep their exact pre-D29 hash. null clears a value.
  if (Object.hasOwn(data, 'contactName'))
    result.contactName =
      data.contactName === null ? null : filled(data.contactName, 200);
  if (Object.hasOwn(data, 'phone'))
    result.phone = data.phone === null ? null : phone(data.phone);
  if (Object.hasOwn(data, 'email'))
    result.email = data.email === null ? null : email(data.email);
  return result;
}

/** Already-decoded JSON; duplicate JSON members are not observable here. */
export function parseSupplierInput(value: unknown): SupplierInput {
  return parse(() => supplierFields(value, false) as SupplierInput);
}

export function parseSupplierUpdate(value: unknown): SupplierUpdate {
  return parse(() => {
    const keys = ['expectedVersion', 'changes'];
    const data = fields(value, keys, keys);
    const version = data.expectedVersion;
    if (
      typeof version !== 'number' ||
      !Number.isSafeInteger(version) ||
      version < 1
    )
      malformed();
    return {
      expectedVersion: version,
      changes: supplierFields(data.changes, true),
    };
  });
}

export function parseSupplierDelete(value: unknown): SupplierDelete {
  return parse(() => {
    const data = fields(value, ['expectedVersion'], ['expectedVersion']);
    const version = data.expectedVersion;
    if (
      typeof version !== 'number' ||
      !Number.isSafeInteger(version) ||
      version < 1
    )
      malformed();
    return { expectedVersion: version };
  });
}

/** Query parser receives scalars without framework coercion; arrays are rejected. */
export function parseSupplierListQuery(value: unknown): SupplierListQuery {
  return parse(() => {
    const data = fields(
      value,
      ['status', 'search', 'limit', 'cursor'],
      ['status'],
    );
    const result: SupplierListQuery = {
      status: data.status === 'ALL' ? 'ALL' : status(data.status),
      limit: 25,
    };
    if (Object.hasOwn(data, 'search')) {
      // Check Unicode/NUL before trimming; bound the effective search term.
      const search = text(data.search, Infinity).trim();
      text(search, 200);
      if (search) result.search = search;
    }
    if (Object.hasOwn(data, 'limit')) {
      if (
        typeof data.limit !== 'string' ||
        !/^[1-9][0-9]{0,2}$/.test(data.limit)
      )
        malformed();
      result.limit = Number(data.limit);
      if (result.limit > 100) malformed();
    }
    if (Object.hasOwn(data, 'cursor')) {
      if (typeof data.cursor !== 'string' || !data.cursor.length) malformed();
      result.cursor = data.cursor; // Binding/decoding belongs to the later tenant-aware reader.
    }
    return result;
  });
}

/** D28 duplicate-name warning query; arrays/duplicates rejected like list. */
export function parseSupplierNameCheckQuery(
  value: unknown,
): SupplierNameCheckQuery {
  return parse(() => {
    const data = fields(value, ['displayName', 'excludeId'], ['displayName']);
    const displayName = text(data.displayName, Infinity).trim();
    text(displayName, 200);
    if (!displayName) malformed();
    const result: SupplierNameCheckQuery = { displayName };
    if (Object.hasOwn(data, 'excludeId'))
      result.excludeId = parseSupplierId(data.excludeId);
    return result;
  });
}

/** Same v1-v8 / RFC variant, trim/lowercase policy as human-decisions resolve. */
export function parseSupplierId(value: unknown): string {
  return parse(() => {
    if (typeof value !== 'string') malformed();
    const id = value.trim().toLowerCase();
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        id,
      )
    )
      malformed();
    return id;
  });
}

/** Exactly one raw header, not a possibly joined framework headers lookup. */
export function parseSupplierIdempotencyKey(rawHeaders: unknown): string {
  return parse(() => {
    if (!Array.isArray(rawHeaders) || rawHeaders.length % 2) malformed();
    let key: string | undefined;
    for (let index = 0; index < rawHeaders.length; index += 2) {
      const name: unknown = rawHeaders[index];
      const value: unknown = rawHeaders[index + 1];
      if (typeof name !== 'string' || typeof value !== 'string') malformed();
      if (name.toLowerCase() !== 'idempotency-key') continue;
      if (key !== undefined || value.length < 1 || value.length > 200)
        malformed();
      validateHeaderValue('Idempotency-Key', value);
      key = value;
    }
    if (key === undefined) malformed();
    return key;
  });
}

/** SHA-256 of UTF-8 JSON of the closed body in fixed schema order; includes CAS. */
export function hashSupplierBody(
  operation: 'create' | 'update' | 'delete',
  value: unknown,
): string {
  if (
    operation !== 'create' &&
    operation !== 'update' &&
    operation !== 'delete'
  )
    malformed();
  const body =
    operation === 'create'
      ? parseSupplierInput(value)
      : operation === 'delete'
        ? parseSupplierDelete(value)
        : parseSupplierUpdate(value);
  return createHash('sha256')
    .update(JSON.stringify(body), 'utf8')
    .digest('hex');
}
