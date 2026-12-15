/**
 * move-user-customer / T6 (doc 80 §3) — the reads of a staff move. Every
 * query names its tenant and person explicitly and runs on the client it is
 * given: the root client for eligibility / preview, the move's transaction
 * client for the re-checks under its locks. `lock: true` takes the open-work
 * rows FOR UPDATE, table by table, ordered by id (lock step 4 of §3.3).
 */
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import {
  OPEN_WORK_KINDS,
  OPEN_WORK_LABELS,
  candidateFits,
  money,
  type Candidate,
  type OpenWorkGroup,
  type OpenWorkItem,
  type OpenWorkKind,
} from '../domain/staff-move-rules';

export type Db = Prisma.TransactionClient | PrismaService;

export const OPEN_TILL_STATUSES = ['OPEN', 'COUNTING', 'SUBMITTED'] as const;
/** A live chat the person attends (ENDING / ENDED are already closing). */
const LIVE_STATES = ['STARTING', 'ACTIVE'];

/** Open work rows (§3.2 table) and the field(s) a REASSIGN rewrites. */
interface WorkRow {
  id: string;
  title: string;
  subtitle: string;
  updatedAt: Date;
  required: boolean;
}

const QUOTATION_STATUS: Record<string, string> = {
  DRAFT: 'Borrador',
  SENT: 'Enviada',
};

const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

export class StaffMoveReader {
  async originRoles(db: Db, tenantId: string, userId: string) {
    const rows = await db.tenantMembership.findMany({
      where: { userId, tenantId },
      select: { role: { select: { id: true, name: true } } },
    });
    return rows
      .map((r) => r.role)
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  /** The person's other sucursales (any state), by name. */
  async otherBranches(db: Db, tenantId: string, userId: string) {
    const rows = await db.tenantMembership.findMany({
      where: { userId, tenantId: { not: tenantId } },
      distinct: ['tenantId'],
      select: { tenant: { select: { id: true, name: true } } },
    });
    return rows
      .map(({ tenant }) => ({ tenantId: tenant.id, name: tenant.name }))
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name) || a.tenantId.localeCompare(b.tenantId),
      );
  }

  /** The login rule of a global super admin (auth.service.ts). */
  async isSuperAdmin(db: Db, userId: string): Promise<boolean> {
    const role = await db.role.findFirst({
      where: {
        tenantId: null,
        tenantMemberships: { some: { userId } },
        OR: [
          { isSystem: true, name: 'Super Admin' },
          {
            permissions: {
              some: { permission: { subject: 'all', action: 'manage' } },
            },
          },
        ],
      },
      select: { id: true },
    });
    return role !== null;
  }

  openTills(db: Db, tenantId: string, userId: string) {
    return db.cashSession.findMany({
      where: {
        tenantId,
        cashierUserId: userId,
        status: { in: [...OPEN_TILL_STATUSES] },
      },
      select: { id: true, status: true, register: { select: { name: true } } },
      orderBy: { id: 'asc' },
    });
  }

  async cashInHands(db: Db, tenantId: string, userId: string) {
    const [custody, pendingHandovers] = await Promise.all([
      db.driverCashCustody.aggregate({
        where: { tenantId, driverUserId: userId, status: 'IN_HANDS' },
        _sum: { amountCents: true },
        _count: { _all: true },
      }),
      db.driverCashHandover.count({
        where: { tenantId, driverUserId: userId, status: 'PENDING' },
      }),
    ]);
    return {
      inHandsCount: custody._count._all,
      inHandsCents: custody._sum.amountCents ?? 0,
      pendingHandovers,
    };
  }

  liveChats(db: Db, tenantId: string, userId: string) {
    return db.chatbotLiveSession.count({
      where: { tenantId, staffUserId: userId, state: { in: LIVE_STATES } },
    });
  }

  /** Every role of the target with its grants, by name (S3: none chosen). */
  targetRoles(db: Db, tenantId: string) {
    return db.role.findMany({
      where: { tenantId },
      select: {
        id: true,
        name: true,
        permissions: {
          select: { permission: { select: { subject: true, action: true } } },
        },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }

  async roleIdsIn(db: Db, tenantId: string, userId: string) {
    const rows = await db.tenantMembership.findMany({
      where: { userId, tenantId },
      select: { roleId: true },
    });
    return rows.map((r) => r.roleId).sort();
  }

  /** The four groups, always, in contract order (§3.2). */
  async openWork(
    db: Db,
    tenantId: string,
    userId: string,
    keepOrigin: boolean,
    lock: boolean,
  ): Promise<OpenWorkGroup[]> {
    const candidates = await this.candidates(db, tenantId, userId);
    const rows: Record<OpenWorkKind, WorkRow[]> = {
      DRAFT_SALE: await this.drafts(db, tenantId, userId, lock),
      QUOTATION: await this.quotations(db, tenantId, userId, lock),
      DELIVERY_ROUTE: await this.routes(db, tenantId, userId, keepOrigin, lock),
      CHATBOT_REQUEST: await this.requests(db, tenantId, userId, lock),
    };
    return OPEN_WORK_KINDS.map((kind) => ({
      kind,
      label: OPEN_WORK_LABELS[kind],
      items: rows[kind].map(
        (row): OpenWorkItem => ({
          id: row.id,
          title: row.title,
          subtitle: row.subtitle,
          updatedAt: row.updatedAt.toISOString(),
          required: row.required,
        }),
      ),
      candidates: candidates[kind],
    }));
  }

  /**
   * §3.2 candidates: active origin members, the person excluded. Also the
   * move's re-check of the chosen reassignees after locking their rows.
   */
  async candidates(
    db: Db,
    tenantId: string,
    userId: string,
  ): Promise<Record<OpenWorkKind, Candidate[]>> {
    const users = await db.user.findMany({
      where: {
        isActive: true,
        id: { not: userId },
        tenantMemberships: { some: { tenantId } },
      },
      select: {
        id: true,
        name: true,
        tenantMemberships: {
          where: { tenantId },
          select: {
            role: {
              select: {
                permissions: {
                  select: {
                    permission: { select: { subject: true, action: true } },
                  },
                },
              },
            },
          },
        },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    const out = {} as Record<OpenWorkKind, Candidate[]>;
    for (const kind of OPEN_WORK_KINDS)
      out[kind] = users
        .filter((u) =>
          candidateFits(
            kind,
            u.tenantMemberships.map((m) =>
              m.role.permissions.map((p) => p.permission),
            ),
          ),
        )
        .map((u) => ({ userId: u.id, name: u.name }));
    return out;
  }

  private async lockRows(db: Db, table: string, where: Prisma.Sql) {
    await db.$queryRaw(
      Prisma.sql`SELECT "id" FROM ${Prisma.raw(`"${table}"`)} WHERE ${where} ORDER BY "id" FOR UPDATE`,
    );
  }

  private async drafts(
    db: Db,
    tenantId: string,
    userId: string,
    lock: boolean,
  ): Promise<WorkRow[]> {
    if (lock)
      await this.lockRows(
        db,
        'sales',
        Prisma.sql`"tenantId" = ${tenantId} AND "status" = 'DRAFT' AND ("userId" = ${userId} OR "sellerUserId" = ${userId})`,
      );
    const rows = await db.sale.findMany({
      where: {
        tenantId,
        status: 'DRAFT',
        OR: [{ userId }, { sellerUserId: userId }],
      },
      select: {
        id: true,
        totalCents: true,
        updatedAt: true,
        customer: { select: { firstName: true, lastName: true } },
        _count: { select: { items: true } },
      },
      orderBy: { id: 'asc' },
    });
    return rows.map((s) => ({
      id: s.id,
      title: s.customer
        ? `Borrador de ${[s.customer.firstName, s.customer.lastName].filter(Boolean).join(' ')}`
        : 'Borrador sin cliente',
      subtitle: `${plural(s._count.items, 'producto', 'productos')} · ${money(s.totalCents)}`,
      updatedAt: s.updatedAt,
      required: false,
    }));
  }

  private async quotations(
    db: Db,
    tenantId: string,
    userId: string,
    lock: boolean,
  ): Promise<WorkRow[]> {
    if (lock)
      await this.lockRows(
        db,
        'quotations',
        Prisma.sql`"tenantId" = ${tenantId} AND "status" IN ('DRAFT', 'SENT') AND "sellerUserId" = ${userId}`,
      );
    const rows = await db.quotation.findMany({
      where: {
        tenantId,
        sellerUserId: userId,
        status: { in: ['DRAFT', 'SENT'] },
      },
      select: {
        id: true,
        folio: true,
        status: true,
        totalCents: true,
        updatedAt: true,
      },
      orderBy: { id: 'asc' },
    });
    return rows.map((q) => ({
      id: q.id,
      title: q.folio ?? 'Cotización sin folio',
      subtitle: `${QUOTATION_STATUS[q.status] ?? q.status} · ${money(q.totalCents)}`,
      updatedAt: q.updatedAt,
      required: false,
    }));
  }

  private async routes(
    db: Db,
    tenantId: string,
    userId: string,
    keepOrigin: boolean,
    lock: boolean,
  ): Promise<WorkRow[]> {
    if (lock)
      await this.lockRows(
        db,
        'delivery_routes',
        Prisma.sql`"tenantId" = ${tenantId} AND "status" IN ('DRAFT', 'ACTIVE') AND "driverUserId" = ${userId}`,
      );
    const rows = await db.deliveryRoute.findMany({
      where: {
        tenantId,
        driverUserId: userId,
        status: { in: ['DRAFT', 'ACTIVE'] },
      },
      select: {
        id: true,
        status: true,
        updatedAt: true,
        _count: { select: { stops: true } },
      },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => ({
      id: r.id,
      title: r.status === 'ACTIVE' ? 'Ruta en curso' : 'Ruta sin iniciar',
      subtitle: plural(r._count.stops, 'parada', 'paradas'),
      updatedAt: r.updatedAt,
      // §3.2 (2026-12-15) — a route in progress cannot stay with someone who
      // leaves the branch.
      required: r.status === 'ACTIVE' && !keepOrigin,
    }));
  }

  private async requests(
    db: Db,
    tenantId: string,
    userId: string,
    lock: boolean,
  ): Promise<WorkRow[]> {
    // NEW requests have no assignee (CHECK chatbot_requests_assignee_state_chk).
    if (lock)
      await this.lockRows(
        db,
        'chatbot_requests',
        Prisma.sql`"tenantId" = ${tenantId} AND "status" IN ('NEW', 'IN_PROGRESS') AND "assigneeUserId" = ${userId}`,
      );
    const rows = await db.chatbotRequest.findMany({
      where: {
        tenantId,
        assigneeUserId: userId,
        status: { in: ['NEW', 'IN_PROGRESS'] },
      },
      select: {
        id: true,
        folio: true,
        subtype: true,
        updatedAt: true,
      },
      orderBy: { id: 'asc' },
    });
    return rows.map((r) => ({
      id: r.id,
      title: `S-${String(r.folio).padStart(6, '0')}`,
      subtitle: r.subtype,
      updatedAt: r.updatedAt,
      required: false,
    }));
  }
}
