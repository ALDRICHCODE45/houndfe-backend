/**
 * linked-customers / T5 (S3, doc 76 §5.1) — the exact-match rules of «este
 * teléfono o correo ya existe en otra sucursal», the same ones «Copiar a»
 * uses (copies/customer-copy-payload.ts copyMatchKeys + the SQL of
 * CustomerLinkCopyStore.findDuplicates):
 *   - phone: the bot's canonical E.164 (`52` / `521` Mexico, NANP), matched
 *     on the exact stored `(phoneCountryCode, phone)` forms of that number
 *     (phoneLookupPairs → indexed lookup). A phone without a country code
 *     has no canonical form and is not matched;
 *   - email: `lower(btrim(email))`, compared exactly (no LIKE wildcards).
 */
import { phoneLookupPairs } from '../../chatbot-requests/domain/canonical-phone';

export type MatchedBy = 'PHONE' | 'EMAIL';

export interface MatchKeys {
  phonePairs: Array<{ phoneCountryCode: string; phone: string }>;
  /** Trimmed, lower case; null when there is none. */
  email: string | null;
}

export interface ContactFields {
  phoneCountryCode?: string | null;
  phone?: string | null;
  email?: string | null;
}

export function matchKeysOf(input: ContactFields): MatchKeys {
  const phonePairs =
    input.phoneCountryCode && input.phone
      ? phoneLookupPairs(input.phoneCountryCode, input.phone)
      : [];
  const email = input.email?.trim().toLowerCase() || null;
  return { phonePairs, email };
}

export const hasMatchKeys = (keys: MatchKeys) =>
  keys.phonePairs.length > 0 || keys.email !== null;

/** What a stored customer matched by, in the order PHONE, EMAIL. */
export function matchedByOf(keys: MatchKeys, row: ContactFields): MatchedBy[] {
  const out: MatchedBy[] = [];
  if (
    keys.phonePairs.some(
      (p) =>
        p.phoneCountryCode === row.phoneCountryCode && p.phone === row.phone,
    )
  ) {
    out.push('PHONE');
  }
  if (keys.email && row.email?.trim().toLowerCase() === keys.email) {
    out.push('EMAIL');
  }
  return out;
}

/** What two stored customers have in common (for a pair decision). */
export function pairMatchedBy(a: ContactFields, b: ContactFields): MatchedBy[] {
  return matchedByOf(matchKeysOf(a), b);
}

export const fullName = (c: { firstName: string; lastName: string | null }) =>
  [c.firstName, c.lastName].filter((v) => v && v.trim()).join(' ');
