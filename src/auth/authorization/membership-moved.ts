/**
 * move-user-customer / T6 (doc 80 §3.4; S7) — «Se le avisa y pasa a Norte».
 * A request whose JWT branch no longer has a membership for the person,
 * when the LATEST staff move touching that branch took the person OUT of it
 * (`fromTenantId` = that branch, `keepOrigin = false`), answers 403
 * MEMBERSHIP_MOVED with where to: the FE shows «Te movieron a Norte» and
 * calls POST /auth/switch-tenant. The server never switches by itself (one
 * refresh token per user: re-issuing it would log the other devices out).
 *
 * «Not re-added»: a later move INTO the branch is the latest one and clears
 * it; a membership that exists clears it. A plain DELETE (no StaffMove)
 * keeps today's answers. Known limit: re-added with POST members and then
 * removed with a plain DELETE still points at the old move (no membership
 * history to tell them apart).
 *
 * Used by PermissionsGuard (only on its denial path: no extra query for an
 * allowed request), AuthService.refreshTokens and AuthService.getProfile.
 */
import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../shared/prisma/prisma.service';

export const MEMBERSHIP_MOVED = 'MEMBERSHIP_MOVED';

export interface MembershipMove {
  movedTo: { tenantId: string; name: string };
  movedAt: Date;
  movedBy: { name: string };
}

/** Minimal Prisma surface (root client). */
type MovesClient = Pick<PrismaService, 'tenantMembership' | 'staffMove'>;

/**
 * The move that took the person out of `tenantId`, or null (still a member,
 * never moved out of it, or moved back in later). One query when the person
 * is a member; two otherwise.
 */
export async function findMembershipMove(
  prisma: MovesClient,
  userId: string,
  tenantId: string,
): Promise<MembershipMove | null> {
  const member = await prisma.tenantMembership.findFirst({
    where: { userId, tenantId },
    select: { id: true },
  });
  if (member) return null;
  const latest = await prisma.staffMove.findFirst({
    where: {
      userId,
      OR: [{ fromTenantId: tenantId }, { toTenantId: tenantId }],
    },
    orderBy: [{ movedAt: 'desc' }, { id: 'desc' }],
    select: {
      fromTenantId: true,
      keepOrigin: true,
      movedAt: true,
      toTenant: { select: { id: true, name: true } },
      movedBy: { select: { name: true } },
    },
  });
  if (!latest || latest.keepOrigin || latest.fromTenantId !== tenantId)
    return null;
  return {
    movedTo: { tenantId: latest.toTenant.id, name: latest.toTenant.name },
    movedAt: latest.movedAt,
    movedBy: { name: latest.movedBy.name },
  };
}

/** 403 `{ code: MEMBERSHIP_MOVED, message, movedTo, movedAt, movedBy }`. */
export function membershipMovedError(move: MembershipMove): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    error: MEMBERSHIP_MOVED,
    code: MEMBERSHIP_MOVED,
    message: `Te movieron a ${move.movedTo.name}.`,
    movedTo: move.movedTo,
    movedAt: move.movedAt.toISOString(),
    movedBy: move.movedBy,
  });
}

@Injectable()
export class MembershipMoves {
  constructor(private readonly prisma: PrismaService) {}

  find(userId: string, tenantId: string): Promise<MembershipMove | null> {
    return findMembershipMove(this.prisma, userId, tenantId);
  }

  /** Throws 403 MEMBERSHIP_MOVED when the person was moved out of it. */
  async assertNotMovedOut(userId: string, tenantId: string): Promise<void> {
    const move = await this.find(userId, tenantId);
    if (move) throw membershipMovedError(move);
  }
}
