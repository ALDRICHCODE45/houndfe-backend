/**
 * global-search T2 — `customers` scope (S2, S7, S8).
 *
 * Searchable: «firstName lastName» (every word), businessName (every word),
 * email, ACTIVE pet names (`nameKey`, folded like `CustomersService.findAll`)
 * and — ONLY when the caller holds `read:CustomerPhone` — phone digits.
 *
 * S8: without `read:CustomerPhone` a phone-digit query (digits and phone
 * separators only) does not match customers at all, so the scope is not
 * queried: no phone → identity lookup, mirroring the chatbot inbox rule. The
 * phone in `meta` always goes through `toStaffPhone` (masked or full).
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { petNameKey } from '../../customer-pets/domain/customer-pet-rules';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { toStaffPhone } from '../../shared/phone/staff-phone';
import {
  escapeLike,
  foldCol,
  foldSql,
  rankSql,
  type SearchTerm,
} from '../domain/search-text';
import {
  customerDisplayName,
  type CustomerMeta,
  type RankedHit,
  type ScopeHits,
  type SearchItem,
} from '../domain/search.types';
import {
  rankedBranch,
  rankedHitsSql,
  toScopeHits,
  type HitRow,
} from './search-sql';

/** Shortest digit run that may match a phone (avoids 1–3 digit noise). */
export const PHONE_MIN_DIGITS = 4;

export interface CustomerSearchOptions {
  /** Caller holds `read:CustomerPhone`. */
  canReadPhone: boolean;
}

/** S8 — whether the customers scope may run for this query at all. */
export function customerScopeRuns(
  term: SearchTerm,
  opts: CustomerSearchOptions,
): boolean {
  return term.digits === null || opts.canReadPhone;
}

export function buildCustomerHitsSql(
  tenantId: string,
  term: SearchTerm,
  limit: number,
  opts: CustomerSearchOptions,
): Prisma.Sql {
  const key = petNameKey(term.raw);
  const petContains = key ? `%${escapeLike(key)}%` : null;
  const petPrefix = key ? `${escapeLike(key)}%` : null;

  // Best matching ACTIVE pet per customer (one pass over the tenant's pets).
  const petJoin = petContains
    ? Prisma.sql`LEFT JOIN (
        SELECT DISTINCT ON (pt."customerId") pt."customerId", pt."name",
          (CASE WHEN pt."nameKey" = ${key} THEN 0 WHEN pt."nameKey" LIKE ${petPrefix} THEN 1 ELSE 2 END) AS "rank"
        FROM "customer_pets" pt
        WHERE pt."tenantId" = ${tenantId} AND pt."status" = 'ACTIVE' AND pt."nameKey" LIKE ${petContains}
        ORDER BY pt."customerId", "rank", pt."nameKey", pt."id"
      ) pet ON pet."customerId" = c."id"`
    : Prisma.empty;
  const petRank = petContains
    ? Prisma.sql`coalesce(pet."rank", 9)`
    : Prisma.sql`9`;

  const phoneDigits =
    opts.canReadPhone && term.digits && term.digits.length >= PHONE_MIN_DIGITS
      ? term.digits
      : null;
  const national = Prisma.sql`regexp_replace(coalesce(c."phone", ''), '[^0-9]', '', 'g')`;
  const full = Prisma.sql`regexp_replace(coalesce(c."phoneCountryCode", '') || coalesce(c."phone", ''), '[^0-9]', '', 'g')`;
  const phoneRank = phoneDigits
    ? Prisma.sql`(CASE WHEN ${national} = ${phoneDigits} OR ${full} = ${phoneDigits} THEN 0 WHEN ${national} LIKE ${`${phoneDigits}%`} THEN 1 WHEN ${national} LIKE ${`%${phoneDigits}%`} OR ${full} LIKE ${`%${phoneDigits}%`} THEN 2 ELSE 9 END)`
    : Prisma.sql`9`;

  const fullName = foldSql(
    Prisma.sql`c."firstName" || ' ' || coalesce(c."lastName", '')`,
  );
  const branch = rankedBranch({
    id: Prisma.sql`c."id"`,
    matchValue: petContains ? Prisma.sql`pet."name"` : undefined,
    // D14 / CLIENTES-01: archived customers never show up in the global search.
    from: Prisma.sql`FROM "customers" c ${petJoin} WHERE c."tenantId" = ${tenantId} AND c."archivedAt" IS NULL`,
    fields: [
      ['name', rankSql(fullName, term, { words: true })],
      [
        'businessName',
        rankSql(foldCol('c."businessName"'), term, { words: true }),
      ],
      ['email', rankSql(foldCol('c."email"'), term)],
      ['phone', phoneRank],
      ['pet', petRank],
    ],
    sorts: [
      [
        's0',
        Prisma.sql`lower(c."firstName" || ' ' || coalesce(c."lastName", ''))`,
      ],
    ],
  });
  return rankedHitsSql([branch], `h."s0" ASC`, limit);
}

const CUSTOMER_META_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  phoneCountryCode: true,
  phone: true,
  email: true,
  businessName: true,
  pets: {
    where: { status: 'ACTIVE' },
    select: { name: true, nameKey: true },
    orderBy: [{ nameKey: 'asc' }, { createdAt: 'asc' }],
  },
} satisfies Prisma.CustomerSelect;

export type CustomerMetaRow = Prisma.CustomerGetPayload<{
  select: typeof CUSTOMER_META_SELECT;
}>;

export interface PurchaseStats {
  count: number;
  lastAt: Date | null;
}

export function toCustomerItem(
  hit: RankedHit,
  customer: CustomerMetaRow | undefined,
  stats: PurchaseStats | undefined,
  term: SearchTerm,
  ability: AppAbility,
): SearchItem<CustomerMeta> | null {
  if (!customer) return null;
  const phone = toStaffPhone(
    { countryCode: customer.phoneCountryCode, phone: customer.phone },
    ability,
  );
  let match: { field: string; value: string } | undefined;
  if (hit.hitField === 'pet') {
    const key = petNameKey(term.raw);
    const value =
      hit.matchValue ??
      customer.pets.find((p) => key && p.nameKey.includes(key))?.name;
    if (value) match = { field: 'pet', value };
  } else if (hit.hitField === 'email' && customer.email) {
    match = { field: 'email', value: customer.email };
  } else if (hit.hitField === 'businessName' && customer.businessName) {
    match = { field: 'businessName', value: customer.businessName };
  } else if (hit.hitField === 'phone' && phone) {
    match = { field: 'phone', value: phone };
  }
  const subtitle = customer.businessName ?? customer.email ?? undefined;
  return {
    id: customer.id,
    title: customerDisplayName(customer),
    ...(subtitle ? { subtitle } : {}),
    ...(match ? { match } : {}),
    meta: {
      customerId: customer.id,
      phone,
      petNames: customer.pets.map((p) => p.name),
      purchasesCount: stats?.count ?? 0,
      lastPurchaseAt: stats?.lastAt ? stats.lastAt.toISOString() : null,
    },
  };
}

@Injectable()
export class CustomerSearchReader {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  async hits(
    tenantId: string,
    term: SearchTerm,
    limit: number,
    opts: CustomerSearchOptions,
  ): Promise<ScopeHits> {
    if (!customerScopeRuns(term, opts)) return { hits: [], total: 0 };
    const rows = await this.tenantPrisma
      .getClient()
      .$queryRaw<HitRow[]>(buildCustomerHitsSql(tenantId, term, limit, opts));
    return toScopeHits(rows);
  }

  /**
   * The page's customers (with ACTIVE pet names) and, in parallel, ONE
   * grouped read of their CONFIRMED sales (count + last `confirmedAt`).
   */
  async items(
    hits: RankedHit[],
    term: SearchTerm,
    ability: AppAbility,
  ): Promise<SearchItem<CustomerMeta>[]> {
    if (hits.length === 0) return [];
    const ids = hits.map((h) => h.id);
    const client = this.tenantPrisma.getClient();
    const [customers, groups] = await Promise.all([
      client.customer.findMany({
        where: { id: { in: ids } },
        select: CUSTOMER_META_SELECT,
      }),
      client.sale.groupBy({
        by: ['customerId'],
        where: { status: 'CONFIRMED', customerId: { in: ids } },
        _count: { _all: true },
        _max: { confirmedAt: true },
      }),
    ]);
    const byId = new Map(customers.map((c) => [c.id, c]));
    const stats = new Map<string, PurchaseStats>(
      groups.map((g) => [
        g.customerId as string,
        { count: g._count._all, lastAt: g._max.confirmedAt ?? null },
      ]),
    );
    return hits
      .map((hit) =>
        toCustomerItem(hit, byId.get(hit.id), stats.get(hit.id), term, ability),
      )
      .filter((item): item is SearchItem<CustomerMeta> => item !== null);
  }
}
