/**
 * linked-customers / T2 (S3, S8, doc 76 §3.3, §6.1) — the comparable picture
 * of one customer in one branch and the pure comparison of two linked
 * customers («Varía por sucursal»). Pure, so the phase-3 preview / apply can
 * reuse it and `differingFields` and `sameAsSource` always agree.
 *
 * Only the §6.1 scalar keys are compared. Never money (credit override,
 * store credit), `isTrusted`, sales, addresses or pets: the snapshot does not
 * even carry them (S8).
 *
 * Values are in the `UpdateCustomerDto` shape: `phone` is
 * `{ phoneCountryCode, phone }` (country code and number together) and
 * `billingAddress` the whole `billing*` block; each is `null` when every
 * part is empty.
 */

/** The §6.1 scalar keys, in contract order. */
export const LINKED_CUSTOMER_FIELDS = [
  'firstName',
  'lastName',
  'phone',
  'email',
  'businessName',
  'rfc',
  'fiscalRegime',
  'fiscalZipCode',
  'billingAddress',
  'comments',
  'globalPriceListId',
  'preferredPaymentMethod',
] as const;

export type LinkedCustomerField = (typeof LINKED_CUSTOMER_FIELDS)[number];

/** Keys only compared / shown with read:CustomerPhone in BOTH branches. */
export const LINKED_PHONE_FIELDS: ReadonlySet<string> = new Set(['phone']);

/** T8 — the 8 `billing*` columns of `billingAddress`, in DTO order. */
export const LINKED_BILLING_PARTS = [
  'billingStreet',
  'billingExteriorNumber',
  'billingInteriorNumber',
  'billingZipCode',
  'billingNeighborhood',
  'billingMunicipality',
  'billingCity',
  'billingState',
] as const;

const BILLING_PARTS = LINKED_BILLING_PARTS;

type BillingPart = (typeof BILLING_PARTS)[number];

export type LinkedBillingAddress = Record<BillingPart, string | null>;

export interface LinkedPhone {
  phoneCountryCode: string | null;
  phone: string | null;
}

/** The customer columns a snapshot is built from (no money columns). */
export interface LinkedCustomerRow extends Record<BillingPart, string | null> {
  id: string;
  firstName: string;
  lastName: string | null;
  phoneCountryCode: string | null;
  phone: string | null;
  email: string | null;
  businessName: string | null;
  rfc: string | null;
  fiscalRegime: string | null;
  fiscalZipCode: string | null;
  comments: string | null;
  globalPriceListId: string | null;
  preferredPaymentMethod: string | null;
  archivedAt: Date | null;
}

export interface LinkedCustomerFields {
  firstName: string;
  lastName: string | null;
  phone: LinkedPhone | null;
  email: string | null;
  businessName: string | null;
  rfc: string | null;
  fiscalRegime: string | null;
  fiscalZipCode: string | null;
  billingAddress: LinkedBillingAddress | null;
  comments: string | null;
  globalPriceListId: string | null;
  preferredPaymentMethod: string | null;
}

export interface LinkedCustomerSnapshot {
  tenantId: string;
  customerId: string;
  /** First + last name, as shown («Roberto Pérez»). */
  name: string;
  archived: boolean;
  fields: LinkedCustomerFields;
}

export interface DifferingCustomerFieldsOptions {
  /** read:CustomerPhone in the session branch AND in the target branch. */
  comparePhone: boolean;
}

/** «Roberto Pérez»; just the first name without last name. */
export function customerDisplayName(
  firstName: string,
  lastName: string | null,
): string {
  return [firstName, lastName]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(' ');
}

const blank = (value: string | null | undefined) =>
  value === null || value === undefined || value.trim() === '';

export function customerSnapshot(
  tenantId: string,
  row: LinkedCustomerRow,
): LinkedCustomerSnapshot {
  const billing = Object.fromEntries(
    BILLING_PARTS.map((part) => [part, row[part] ?? null]),
  ) as LinkedBillingAddress;
  const hasBilling = BILLING_PARTS.some((part) => !blank(billing[part]));
  const hasPhone = !blank(row.phone) || !blank(row.phoneCountryCode);
  return {
    tenantId,
    customerId: row.id,
    name: customerDisplayName(row.firstName, row.lastName),
    archived: row.archivedAt !== null,
    fields: {
      firstName: row.firstName,
      lastName: row.lastName,
      phone: hasPhone
        ? { phoneCountryCode: row.phoneCountryCode, phone: row.phone }
        : null,
      email: row.email,
      businessName: row.businessName,
      rfc: row.rfc,
      fiscalRegime: row.fiscalRegime,
      fiscalZipCode: row.fiscalZipCode,
      billingAddress: hasBilling ? billing : null,
      comments: row.comments,
      globalPriceListId: row.globalPriceListId,
      preferredPaymentMethod: row.preferredPaymentMethod,
    },
  };
}

/** Trimmed text, null when absent or blank. */
const text = (value: unknown): string | null =>
  typeof value === 'string' ? value.trim() || null : null;

const digits = (value: unknown): string | null =>
  typeof value === 'string' ? value.replace(/\D/g, '') || null : null;

/**
 * The comparable form of a key's value: blank = null everywhere, e-mail
 * case-insensitive, RFC upper case, phone digits only (the same
 * normalization the customer entity applies on write, so legacy rows compare
 * like new ones).
 */
function comparable(key: LinkedCustomerField, value: unknown): string {
  switch (key) {
    case 'email':
      return JSON.stringify(text(value)?.toLowerCase() ?? null);
    case 'rfc':
      return JSON.stringify(text(value)?.toUpperCase() ?? null);
    case 'phone': {
      const p = value as LinkedPhone | null;
      const cc = digits(p?.phoneCountryCode);
      const number = digits(p?.phone);
      return JSON.stringify(cc || number ? [cc, number] : null);
    }
    case 'billingAddress': {
      const b = value as LinkedBillingAddress | null;
      const parts = BILLING_PARTS.map((part) => text(b?.[part]));
      return JSON.stringify(parts.some((p) => p !== null) ? parts : null);
    }
    default:
      return JSON.stringify(text(value));
  }
}

/** Equality of two values of a §6.1 key (shared with the phase-3 preview). */
export function sameCustomerValue(
  key: LinkedCustomerField,
  a: unknown,
  b: unknown,
): boolean {
  return comparable(key, a) === comparable(key, b);
}

/** The §6.1 keys whose value in `target` differs from `source`, in order. */
export function differingCustomerFields(
  source: LinkedCustomerSnapshot,
  target: LinkedCustomerSnapshot,
  options: DifferingCustomerFieldsOptions,
): LinkedCustomerField[] {
  return LINKED_CUSTOMER_FIELDS.filter(
    (key) =>
      (options.comparePhone || !LINKED_PHONE_FIELDS.has(key)) &&
      !sameCustomerValue(key, source.fields[key], target.fields[key]),
  );
}

const isField = (key: string): key is LinkedCustomerField =>
  (LINKED_CUSTOMER_FIELDS as readonly string[]).includes(key);

/**
 * `differingValues`: the target's value of exactly each given key. Unknown
 * keys are ignored; callers pass `differingCustomerFields`, which already
 * drops `phone` when it is not readable in both branches.
 */
export function differingCustomerValues(
  target: LinkedCustomerSnapshot,
  keys: readonly string[],
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const key of keys) {
    if (isField(key)) values[key] = target.fields[key];
  }
  return values;
}

/**
 * T8 (doc 76 §6) — the PATCH /customers/:id (UpdateCustomerDto) body that
 * writes `value` (a value in the snapshot shape) for a §6.1 scalar key:
 * `phone` sends the country code and the number together, `billingAddress`
 * the 8 `billing*` fields together; `null` clears. `preferredPaymentMethod`
 * has no PATCH field (`{}`): linked apply writes it on its own.
 */
export function customerFieldPatch(
  key: LinkedCustomerField,
  value: unknown,
): Record<string, string | null> {
  switch (key) {
    case 'phone': {
      const p = value as LinkedPhone | null;
      return {
        phoneCountryCode: p?.phoneCountryCode ?? null,
        phone: p?.phone ?? null,
      };
    }
    case 'billingAddress': {
      const b = value as LinkedBillingAddress | null;
      return Object.fromEntries(
        BILLING_PARTS.map((part) => [part, b?.[part] ?? null]),
      );
    }
    case 'preferredPaymentMethod':
      return {};
    default:
      return { [key]: (value as string | null) ?? null };
  }
}
