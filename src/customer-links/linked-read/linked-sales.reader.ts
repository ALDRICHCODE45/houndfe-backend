/**
 * move-user-customer / T8 (doc 80 §4.4, phase 4) — «Ventas en Centro»:
 * `GET /customers/:id/linked/:tenantId/sales?cursor=&limit=`, the sales of
 * the customer linked to `:id` in another branch, read-only.
 *
 * Order of the checks (nothing of the other branch is read before 2):
 *   1. `:id` must be a customer of the session branch (archived included),
 *      else the 404 of the customer detail;
 *   2. the caller in `:tenantId`, through BranchAuthority (membership +
 *      the CASL ability THERE, never the session's): not a member → 403
 *      NOT_A_MEMBER, inactive branch → 403 TENANT_INACTIVE, no `read:Sale`
 *      there → 403 NO_PERMISSION. No count travels with a 403;
 *   3. the customer of `:tenantId` in the same link group as `:id` (doc 76),
 *      else 404 (also for the session branch itself) — any linked
 *      customer, not only one moved by doc 80.
 *
 * The page: its sales without drafts (CONFIRMED, CANCELED, MOVED), newest
 * first by (createdAt, id), keyset cursor (opaque base64url of the last
 * row's key), `limit` 20 by default, 100 max (the DTO), `total` = all of
 * them. Root client: every query names the branch explicitly.
 */
import { HttpException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BranchAuthority } from '../../product-links/branch-authority';
import {
  EntityNotFoundError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { LinkedCustomersRepository } from './linked-customers.repository';

export const LINKED_SALES_DEFAULT_LIMIT = 20;
export const LINKED_SALES_MAX_LIMIT = 100;

export interface LinkedSaleItem {
  id: string;
  folio: string | null;
  status: string;
  paymentStatus: string | null;
  totalCents: number;
  confirmedAt: string | null;
  createdAt: string;
}

export interface LinkedSalesPage {
  items: LinkedSaleItem[];
  nextCursor: string | null;
  total: number;
}

interface CursorKey {
  createdAt: Date;
  id: string;
}

export function encodeLinkedSalesCursor(key: CursorKey): string {
  return Buffer.from(
    JSON.stringify({ c: key.createdAt.toISOString(), i: key.id }),
  ).toString('base64url');
}

export function decodeLinkedSalesCursor(
  raw: string | undefined,
): CursorKey | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error('not base64url');
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidArgumentError('cursor is invalid');
  }
  const { c, i } = (parsed ?? {}) as { c?: unknown; i?: unknown };
  const createdAt = typeof c === 'string' ? new Date(c) : null;
  if (
    !createdAt ||
    Number.isNaN(createdAt.getTime()) ||
    typeof i !== 'string' ||
    i.length === 0
  )
    throw new InvalidArgumentError('cursor is invalid');
  return { createdAt, id: i };
}

/** `{ statusCode, error, code, message }` (the doc 79 / 80 refusal shape). */
const forbidden = (code: string, message: string) =>
  new HttpException({ statusCode: 403, error: code, code, message }, 403);

@Injectable()
export class LinkedSalesReader {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: LinkedCustomersRepository,
    private readonly authority: BranchAuthority,
  ) {}

  async page(
    userId: string,
    sessionTenantId: string,
    customerId: string,
    tenantId: string,
    query: { cursor?: string; limit?: number } = {},
  ): Promise<LinkedSalesPage> {
    const cursor = decodeLinkedSalesCursor(query.cursor);
    const limit = query.limit ?? LINKED_SALES_DEFAULT_LIMIT;

    // 1. The session customer.
    const source = await this.prisma.customer.findFirst({
      where: { id: customerId, tenantId: sessionTenantId },
      select: { id: true },
    });
    if (!source) throw new EntityNotFoundError('Customer', customerId);

    // 2. The caller THERE (permission of that branch).
    const access = await this.authority.accessIn(userId, tenantId);
    if (access.kind === 'NOT_A_MEMBER')
      throw forbidden('NOT_A_MEMBER', 'No eres miembro de esa sucursal.');
    if (access.kind !== 'OK')
      throw forbidden('TENANT_INACTIVE', 'Esa sucursal está desactivada.');
    if (!access.ability.can('read', 'Sale'))
      throw forbidden(
        'NO_PERMISSION',
        'Necesitas acceso a ventas de esa sucursal.',
      );

    // 3. The linked customer of that branch (same link group).
    const linkedId =
      tenantId === sessionTenantId
        ? null
        : await this.linkedCustomerIn(sessionTenantId, customerId, tenantId);
    if (!linkedId)
      throw new EntityNotFoundError(
        'LinkedCustomer',
        `${customerId}@${tenantId}`,
      );

    const where: Prisma.SaleWhereInput = {
      tenantId,
      customerId: linkedId,
      status: { not: 'DRAFT' },
    };
    const [rows, total] = await Promise.all([
      this.prisma.sale.findMany({
        where: cursor
          ? {
              ...where,
              OR: [
                { createdAt: { lt: cursor.createdAt } },
                { createdAt: cursor.createdAt, id: { lt: cursor.id } },
              ],
            }
          : where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        select: {
          id: true,
          folio: true,
          status: true,
          paymentStatus: true,
          totalCents: true,
          confirmedAt: true,
          createdAt: true,
        },
      }),
      this.prisma.sale.count({ where }),
    ]);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => ({
        id: row.id,
        folio: row.folio,
        status: row.status,
        paymentStatus: row.paymentStatus,
        totalCents: row.totalCents,
        confirmedAt: row.confirmedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
      })),
      nextCursor:
        rows.length > limit && last
          ? encodeLinkedSalesCursor({ createdAt: last.createdAt, id: last.id })
          : null,
      total,
    };
  }

  private async linkedCustomerIn(
    sessionTenantId: string,
    customerId: string,
    tenantId: string,
  ): Promise<string | null> {
    const groupId = await this.repo.groupOf(sessionTenantId, customerId);
    if (!groupId) return null;
    const member = await this.prisma.customerLinkMember.findFirst({
      where: { groupId, tenantId },
      select: { customerId: true },
    });
    return member?.customerId ?? null;
  }
}
