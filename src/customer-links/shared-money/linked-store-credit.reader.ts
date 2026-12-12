/**
 * linked-customers / T13b (S6, doc 76 §9.7 «Lectura») — `linkedStoreCredit`
 * of a customer: the store credit balance of every member of its link group,
 * each in its own sucursal, and the total usable from the current one.
 *
 *   { totalAvailableCents, branches: [{ tenantId, name, balanceCents, current }] }
 *
 * Only with `sharedStoreCredit` on and a REAL group (≥ 2 members whose
 * customer row exists, the current customer among them); otherwise no block
 * (the key is absent). The current sucursal comes first, then the others by
 * name. Business decision (doc 76 §9.7): with the switch on the balance is
 * usable from any linked sucursal, so it is shown to whoever may read the
 * customer / sale in the session, without access to the other sucursal —
 * ONLY the sucursal name and the amount, never the other customer's id or
 * any other data.
 *
 * One raw statement for many customers (draft lists); `customer_link_members`
 * is not tenant-scoped and raw SQL is never scoped by the tenant extension:
 * the session sucursal is named explicitly and every member customer row is
 * matched by its (id, tenantId) pair. Reads through the caller's client when
 * given (a transaction sees its own writes).
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  SharedMoneySettings,
  type RawSqlClient,
} from '../../business-settings/shared-money-settings';
import { PrismaService } from '../../shared/prisma/prisma.service';

export interface LinkedStoreCreditBranch {
  tenantId: string;
  name: string;
  balanceCents: number;
  current: boolean;
}

export interface LinkedStoreCreditBlock {
  totalAvailableCents: number;
  branches: LinkedStoreCreditBranch[];
}

/** One member row of the statement (`of` = the asked customer). */
export interface LinkedStoreCreditRow {
  of: string;
  tenantId: string;
  name: string;
  customerId: string;
  balance: number | bigint;
}

/** Rows → one block per asked customer with a real group. Pure. */
export function toLinkedStoreCreditBlocks(
  sessionTenantId: string,
  rows: readonly LinkedStoreCreditRow[],
): Map<string, LinkedStoreCreditBlock> {
  const byCustomer = new Map<string, LinkedStoreCreditRow[]>();
  for (const r of rows) {
    const list = byCustomer.get(r.of) ?? [];
    list.push(r);
    byCustomer.set(r.of, list);
  }
  const out = new Map<string, LinkedStoreCreditBlock>();
  for (const [customerId, members] of byCustomer) {
    const self = members.some(
      (m) => m.tenantId === sessionTenantId && m.customerId === customerId,
    );
    if (!self || members.length < 2) continue;
    const branches = members
      .map((m) => ({
        tenantId: m.tenantId,
        name: m.name,
        balanceCents: Number(m.balance),
        current: m.tenantId === sessionTenantId && m.customerId === customerId,
      }))
      .sort(
        (a, b) =>
          Number(b.current) - Number(a.current) ||
          a.name.localeCompare(b.name) ||
          a.tenantId.localeCompare(b.tenantId),
      );
    out.set(customerId, {
      totalAvailableCents: branches.reduce((s, b) => s + b.balanceCents, 0),
      branches,
    });
  }
  return out;
}

@Injectable()
export class LinkedStoreCreditReader {
  constructor(
    private readonly settings: SharedMoneySettings,
    private readonly prisma: PrismaService,
  ) {}

  /** The block of one customer of the session sucursal, or null. */
  async read(
    tenantId: string,
    customerId: string,
    client?: RawSqlClient,
  ): Promise<LinkedStoreCreditBlock | null> {
    return (
      (await this.readMany(tenantId, [customerId], client)).get(customerId) ??
      null
    );
  }

  /** Blocks of several customers of the session sucursal (absent = none). */
  async readMany(
    tenantId: string,
    customerIds: readonly string[],
    client?: RawSqlClient,
  ): Promise<Map<string, LinkedStoreCreditBlock>> {
    const ids = [...new Set(customerIds)];
    if (ids.length === 0) return new Map();
    const db = client ?? this.prisma;
    if (!(await this.settings.read(client)).sharedStoreCredit) return new Map();
    const rows = await db.$queryRaw<LinkedStoreCreditRow[]>(Prisma.sql`
      SELECT m1."customerId" AS "of", m2."tenantId", t."name",
             m2."customerId", c."storeCreditBalanceCents" AS "balance"
      FROM "customer_link_members" m1
      JOIN "customer_link_members" m2 ON m2."groupId" = m1."groupId"
      JOIN "customers" c
        ON c."id" = m2."customerId" AND c."tenantId" = m2."tenantId"
      JOIN "tenants" t ON t."id" = m2."tenantId"
      WHERE m1."tenantId" = ${tenantId} AND m1."customerId" = ANY(${ids})
      ORDER BY m1."customerId", m2."tenantId", m2."customerId"`);
    return toLinkedStoreCreditBlocks(tenantId, rows);
  }
}
