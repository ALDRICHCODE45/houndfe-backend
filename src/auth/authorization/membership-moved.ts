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
 *
 * L6 follow-ups: `movedTo` follows the move chain (Centro → Norte → Sur
 * points at Sur) to the branch where the person is a member now, with her
 * role names there, or is null when none is reachable; a refresh with
 * `targetTenantId` turns this 403 into tokens for that branch (S7 recovery
 * once the access token expired, AuthService.refreshTokens).
 */
import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../shared/prisma/prisma.service';

export const MEMBERSHIP_MOVED = 'MEMBERSHIP_MOVED';

export interface MembershipMove {
  /**
   * The branch where the person is a member NOW, reached by following the
   * later moves out (keepOrigin=false) from each destination; null when no
   * current membership (in an active branch) is reachable.
   */
  movedTo: { tenantId: string; name: string; roleNames: string[] } | null;
  /** The move that took the person out of the session's branch. */
  movedAt: Date;
  movedBy: { name: string };
}

/** Minimal Prisma surface (root client). */
type MovesClient = Pick<PrismaService, 'tenantMembership' | 'staffMove'>;

/** A chain longer than this is cut (movedTo null); real chains are short. */
const MAX_CHAIN = 20;

/**
 * The latest move touching `tenantId` when it took the person OUT of it
 * (keepOrigin=false), or null (never moved out, or moved back in later).
 */
function latestMoveOut(prisma: MovesClient, userId: string, tenantId: string) {
  return prisma.staffMove
    .findFirst({
      where: {
        userId,
        OR: [{ fromTenantId: tenantId }, { toTenantId: tenantId }],
      },
      orderBy: [{ movedAt: 'desc' }, { id: 'desc' }],
      select: {
        fromTenantId: true,
        keepOrigin: true,
        movedAt: true,
        toTenantId: true,
        movedBy: { select: { name: true } },
      },
    })
    .then((latest) =>
      !latest || latest.keepOrigin || latest.fromTenantId !== tenantId
        ? null
        : latest,
    );
}

/**
 * Where the person is now, starting at the destination of the move out:
 * a branch where she is a member (active branch) ends the walk with her
 * role names there; otherwise the walk follows the latest move out of that
 * branch. A dead end, a cycle or an over-long chain → null.
 */
async function currentBranch(
  prisma: MovesClient,
  userId: string,
  start: string,
): Promise<MembershipMove['movedTo']> {
  const seen = new Set<string>();
  let tenantId: string | null = start;
  while (tenantId && !seen.has(tenantId) && seen.size < MAX_CHAIN) {
    seen.add(tenantId);
    const rows = await prisma.tenantMembership.findMany({
      where: { userId, tenantId, tenant: { isActive: true } },
      select: {
        tenant: { select: { id: true, name: true } },
        role: { select: { name: true } },
      },
    });
    if (rows.length)
      return {
        tenantId: rows[0].tenant.id,
        name: rows[0].tenant.name,
        roleNames: [...new Set(rows.map((r) => r.role.name))].sort((a, b) =>
          a.localeCompare(b),
        ),
      };
    tenantId =
      (await latestMoveOut(prisma, userId, tenantId))?.toTenantId ?? null;
  }
  return null;
}

/**
 * The move that took the person out of `tenantId` and where she is now, or
 * null (still a member, never moved out of it, or moved back in later).
 * One query when the person is a member; more only on the moved path.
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
  const out = await latestMoveOut(prisma, userId, tenantId);
  if (!out) return null;
  return {
    movedTo: await currentBranch(prisma, userId, out.toTenantId),
    movedAt: out.movedAt,
    movedBy: { name: out.movedBy.name },
  };
}

/**
 * 403 `{ statusCode, error: MEMBERSHIP_MOVED, code, message, movedTo
 * {tenantId, name, roleNames} | null, movedAt, movedBy {name} }`.
 */
export function membershipMovedError(move: MembershipMove): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    error: MEMBERSHIP_MOVED,
    code: MEMBERSHIP_MOVED,
    message: move.movedTo
      ? `Te movieron a ${move.movedTo.name}.`
      : 'Te movieron de esta sucursal.',
    movedTo: move.movedTo,
    movedAt: move.movedAt.toISOString(),
    movedBy: move.movedBy,
  });
}

/** Is this the 403 MEMBERSHIP_MOVED built by `membershipMovedError`? */
export function isMembershipMovedError(error: unknown): boolean {
  if (!(error instanceof ForbiddenException)) return false;
  const body = error.getResponse();
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { code?: unknown }).code === MEMBERSHIP_MOVED
  );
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
