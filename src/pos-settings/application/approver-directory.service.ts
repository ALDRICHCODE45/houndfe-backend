/**
 * pos-manager-approval / T6 (S8) — who can approve a manual price in a branch.
 *
 * Returns the users that `ManagerApprovalService.verify` would accept as
 * approver in `tenantId` (before the PIN step):
 *   1. ACTIVE user with at least one membership in the tenant, and
 *   2. `validate:PriceOverride` per the REAL `CaslAbilityFactory` rule
 *      construction over all their roles in that tenant (`manage:all` implies
 *      it), built with `isSuperAdmin: false` exactly like verify — the
 *      platform super-admin flag never makes someone an approver; only their
 *      membership roles in this tenant count.
 *
 * Queries: ONE `tenantMembership.findMany` (users, PIN lock, role
 * permissions). The factory is then fed those rows through an in-memory
 * reader (`createForUser` asks for the user's memberships in the tenant; the
 * reader answers from the prefetched rows), so the ability is built by the
 * very same code as verify's, with no per-user query.
 *
 * Output per approver: `{ id, name, hasPin, lockedUntil }`, sorted by name.
 * `lockedUntil` is an ISO string only while the lock is in the future. The PIN
 * hash, failure counter and pinSetAt are never selected.
 */
import { Inject, Injectable, Optional } from '@nestjs/common';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { isLocked } from '../domain/approval-pin-policy';
import { canApprove, type ApprovalPurpose } from '../domain/approver-rule';
import { APPROVAL_PIN_CLOCK } from './approval-pin.service';

export interface PosApprover {
  id: string;
  name: string;
  hasPin: boolean;
  /** ISO timestamp while the approver's PIN is locked, otherwise null. */
  lockedUntil: string | null;
}

interface MembershipRow {
  userId: string;
  user: {
    id: string;
    name: string;
    approvalPin: { lockedUntil: Date | null } | null;
  };
  role: {
    permissions: Array<{ permission: { action: string; subject: string } }>;
  };
}

@Injectable()
export class ApproverDirectoryService {
  private readonly now: () => Date;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(APPROVAL_PIN_CLOCK) clock?: () => Date,
  ) {
    this.now = clock ?? (() => new Date());
  }

  /**
   * reserved-stock / T2 (S6) — `purpose: 'RESERVED_STOCK'` lists who holds
   * `approve:ReservedStockOverride` instead of `validate:PriceOverride`.
   */
  async list(
    tenantId: string | null,
    purpose: ApprovalPurpose = 'PRICE_OVERRIDE',
  ): Promise<PosApprover[]> {
    // No branch context (platform super admin outside a tenant): nobody can
    // approve a sale there, so nobody is listed.
    if (!tenantId) return [];

    const rows: MembershipRow[] = await this.prisma.tenantMembership.findMany({
      where: { tenantId, user: { isActive: true } },
      select: {
        userId: true,
        user: {
          select: {
            id: true,
            name: true,
            approvalPin: { select: { lockedUntil: true } },
          },
        },
        role: {
          select: {
            permissions: {
              select: {
                permission: { select: { action: true, subject: true } },
              },
            },
          },
        },
      },
    });

    const byUser = new Map<string, MembershipRow[]>();
    for (const row of rows) {
      const list = byUser.get(row.userId);
      if (list) list.push(row);
      else byUser.set(row.userId, [row]);
    }

    const factory = new CaslAbilityFactory(prefetchedMemberships(byUser));
    const now = this.now();
    const approvers: PosApprover[] = [];
    for (const [userId, memberships] of byUser) {
      const ability = await factory.createForUser(userId, {
        tenantId,
        isSuperAdmin: false,
      });
      if (!canApprove(ability, purpose)) continue;
      const { name, approvalPin } = memberships[0].user;
      const lockedUntil = approvalPin?.lockedUntil ?? null;
      approvers.push({
        id: userId,
        name,
        hasPin: approvalPin !== null,
        lockedUntil:
          lockedUntil && isLocked(lockedUntil, now)
            ? lockedUntil.toISOString()
            : null,
      });
    }

    return approvers.sort(
      (a, b) =>
        a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }) ||
        a.id.localeCompare(b.id),
    );
  }
}

/**
 * Minimal `PrismaService` stand-in for `CaslAbilityFactory`: answers its
 * `tenantMembership.findMany({ where: { userId, tenantId } })` from the rows
 * already loaded for that tenant (same `role.permissions[].permission` shape).
 */
function prefetchedMemberships(
  byUser: Map<string, MembershipRow[]>,
): PrismaService {
  const reader = {
    tenantMembership: {
      findMany: ({ where }: { where: { userId: string } }) =>
        Promise.resolve(
          (byUser.get(where.userId) ?? []).map((row) => ({ role: row.role })),
        ),
    },
  };
  return reader as unknown as PrismaService;
}
