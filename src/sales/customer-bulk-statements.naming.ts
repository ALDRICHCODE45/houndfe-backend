/**
 * customers-bulk-actions / T3 (S5) — names for the bulk statements ZIP.
 *
 * - Entry names (frontend L3.3): the customer's name («Ana López.pdf»),
 *   sanitized for file names (accents kept, invalid characters replaced, no
 *   path separators) and disambiguated in ZIP order («Ana López (2).pdf»).
 *   Nothing usable left → `cliente-<first 8 chars of the id>.pdf`.
 * - ZIP name: `estados-de-cuenta-<from>-al-<last included day>.zip`
 *   (audit CLIENTES-15: the period the screen shows, «1 – 31 dic», not the
 *   exclusive `to` bound), user-data-free (it goes into a response header),
 *   every component re-sanitized.
 * - `attachmentContentDisposition`: the header for a download whose name may
 *   carry a customer name (statement PDF, collection receipt): ASCII fallback
 *   `filename="…"` plus RFC 5987 `filename*=UTF-8''…` when needed.
 * - DOS timestamps in a ZIP are wall-clock fields encoded from the server's
 *   local time; `businessWallClock` returns a Date whose LOCAL getters show
 *   the business-timezone wall time, so the files look right in Mexico
 *   whatever the server TZ is (verified under several server zones). Known
 *   limit: the ZIP writer (src/shared/zip) reads local getters, so a business
 *   wall time that falls in the SERVER's spring-forward gap does not exist
 *   locally and comes out shifted forward by the gap (+1 h, at most once a
 *   year, only on a server whose TZ observes DST; none with TZ=UTC).
 */
import { createFileNameAllocator, sanitizeFileNameBase } from '../shared/zip';

export interface StatementEntryCustomer {
  id: string;
  firstName: string;
  lastName: string | null;
}

/** `firstName lastName`, trimmed (the statement's customer name). */
export function customerStatementDisplayName(
  customer: StatementEntryCustomer,
): string {
  return [customer.firstName, customer.lastName ?? '']
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(' ');
}

/** One unique, safe `.pdf` entry name per customer, in input order. */
export function allocateStatementEntryNames(
  customers: readonly StatementEntryCustomer[],
): string[] {
  const allocator = createFileNameAllocator({ extension: '.pdf' });
  return customers.map((customer) =>
    allocator.allocate(
      customerStatementDisplayName(customer),
      `cliente-${customer.id.slice(0, 8)}`,
    ),
  );
}

const DAY_MS = 86_400_000;

/** Keeps digits and inner dashes only (header-safe date component). */
function safeDay(value: string): string {
  return value.replace(/[^0-9-]/g, '').replace(/^-+|-+$/g, '');
}

/**
 * CLIENTES-15 — the last INCLUDED day (`YYYY-MM-DD`) of a half-open
 * `[from, to)` statement period: `to` minus one calendar day. The input is
 * re-sanitized; anything that is not a real date after that → `''`.
 */
export function statementPeriodLastDay(to: string): string {
  const day = safeDay(to);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return '';
  const epoch = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(epoch)) return '';
  return new Date(epoch - DAY_MS).toISOString().slice(0, 10);
}

export function buildBulkStatementsZipFilename(range: {
  from: string;
  to: string;
}): string {
  return `estados-de-cuenta-${safeDay(range.from)}-al-${statementPeriodLastDay(range.to)}.zip`;
}

/** RFC 5987 `attr-char` percent-encoding (stricter than encodeURIComponent). */
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * `Content-Disposition: attachment` for a (possibly non-ASCII) file name. The
 * name is sanitized first (no quotes, separators or control characters); a
 * pure printable-ASCII name keeps the classic single `filename="…"`, anything
 * else adds an accent-stripped ASCII fallback plus `filename*=UTF-8''…`.
 */
export function attachmentContentDisposition(fileName: string): string {
  const safe = sanitizeFileNameBase(fileName, { maxLength: 200 });
  const ascii = safe
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_');
  if (ascii === safe) return `attachment; filename="${ascii}"`;
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987(safe)}`;
}

/**
 * A Date whose local (server-TZ) fields equal the wall time of `instant` in
 * `timeZone`. Only for encoding ZIP DOS timestamps; not a real instant. Inside
 * a server-TZ spring-forward gap no such Date exists (see the header note).
 */
export function businessWallClock(instant: Date, timeZone: string): Date {
  const parts: Record<string, number> = {};
  for (const part of new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return new Date(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
}
