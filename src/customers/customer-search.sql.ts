/**
 * audit-fixes CLIENTES-05 — the ONE definition of «a customer matches the
 * search through its own fields», shared by `GET /customers?search=` (POS
 * pickers) and `GET /customers/listing` so both keep matching exactly the
 * same customers.
 *
 * - Every word (max 6) must appear in one of the five own fields (first name,
 *   last name, e-mail, phone, business name), accent- and case-insensitive:
 *   both sides are folded with `lower(translate(…))` and the same character
 *   table as `foldSearchText` (the global-search / chatbot catalog precedent,
 *   no `unaccent` extension, no migration).
 * - OR, when the whole term looks like a phone (digits and `+ ( ) . -`
 *   separators only), its digits match the phone as the POS shows it: inside
 *   the stored digits (`55 1234 9901` → `5512349901`), or — with 4+ digits —
 *   as the start of country code + number (`+52 55 1234 9901`).
 *
 * User input only ever reaches SQL as bound parameters; `alias` is a trusted
 * code constant.
 */
import { Prisma } from '@prisma/client';
import {
  escapeLike,
  foldCol,
  foldSearchText,
} from '../search/domain/search-text';

/** Contract §4.6 / `GET /customers`: trimmed, cut to 100 characters. */
export function normalizeCustomerSearch(search: unknown): string {
  return typeof search === 'string' ? search.trim().slice(0, 100) : '';
}

const MAX_WORDS = 6;
const PHONE_LIKE = /^[\d\s+().-]+$/;
/** Shortest digit run matched against country code + number. */
const FULL_NUMBER_MIN_DIGITS = 4;

const OWN_FIELDS = [
  'firstName',
  'lastName',
  'email',
  'phone',
  'businessName',
] as const;

/** `(…)` condition over the customer alias; `term` must be non-empty. */
export function customerOwnSearchSql(term: string, alias = 'c'): Prisma.Sql {
  const words = term.split(/\s+/).filter(Boolean).slice(0, MAX_WORDS);
  const wordConditions = words.map((word) => {
    const pattern = `%${escapeLike(foldSearchText(word))}%`;
    const fields = OWN_FIELDS.map(
      (field) => Prisma.sql`${foldCol(`${alias}."${field}"`)} LIKE ${pattern}`,
    );
    return Prisma.sql`(${Prisma.join(fields, ' OR ')})`;
  });
  const branches: Prisma.Sql[] = [
    Prisma.sql`(${Prisma.join(wordConditions, ' AND ')})`,
  ];

  const digits = PHONE_LIKE.test(term) ? term.replace(/\D/g, '') : '';
  if (digits.length > 0) {
    const phone = Prisma.raw(`${alias}."phone"`);
    const countryCode = Prisma.raw(`${alias}."phoneCountryCode"`);
    branches.push(Prisma.sql`coalesce(${phone}, '') LIKE ${`%${digits}%`}`);
    if (digits.length >= FULL_NUMBER_MIN_DIGITS) {
      branches.push(
        Prisma.sql`(coalesce(${countryCode}, '') || coalesce(${phone}, '')) LIKE ${`${digits}%`}`,
      );
    }
  }
  return Prisma.sql`(${Prisma.join(branches, ' OR ')})`;
}
