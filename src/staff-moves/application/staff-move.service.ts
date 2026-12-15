/**
 * move-user-customer / T6 (doc 80 §3; S2-S4, S6) — move a staff member to
 * another sucursal: eligibility, preview (signed token) and the move, all or
 * nothing in ONE transaction.
 *
 * Who / where (S6, §2): `move:User` in the origin (the session branch) and in
 * the target, both through BranchAuthority (membership + the CASL ability of
 * that branch, never a role); the target is re-checked inside the move's
 * transaction. The membership rank rules apply: INSUFFICIENT_RANK (strict
 * rank in the origin), the grant rule per target role (`grantable`,
 * ROLE_NOT_GRANTABLE) and ACCOUNT_MANAGED_ELSEWHERE with the §7.2 rule
 * (only the person's other branches where the mover lacks `move:User`).
 *
 * Lock order of the move (§3.3):
 *   1. advisory `staff-move:<userId>` (one move of a person at a time; a
 *      replay with the same key waits here and then finds the trail);
 *   2. the person's `users` row FOR UPDATE — the lock TenantsMembershipService
 *      takes for PATCH / DELETE / POST of a membership, so a membership edit
 *      and a move serialize (the second one re-checks what the first wrote);
 *   3. the person's tills and driver cash are re-read (OPEN_TILL /
 *      CASH_IN_HANDS). Opening a till does NOT take this user lock, so a
 *      till opened after this re-read and before the commit is not blocked
 *      (known window, review F2: the move ends in milliseconds; that till
 *      then belongs to someone outside the branch and is closed by hand);
 *   4. the open-work rows FOR UPDATE, table by table (sales, quotations,
 *      delivery_routes, chatbot_requests), each ordered by id;
 *   5. the chosen reassignees' `users` rows FOR SHARE, ordered by id (they
 *      conflict with the FOR UPDATE of a membership edit of that person),
 *      then each one is re-checked as a candidate of its group: one removed
 *      or stripped of the permission meanwhile → 409 CONFLICT
 *      `changed: ["openWork"]` (the same answer as when that happened before
 *      the move started; a new preview lists the candidates of now). Two
 *      moves that pick each other as reassignee can deadlock here → 409
 *      CONCURRENT_UPDATE_CONFLICT (retryable).
 * The membership / ability checks of BranchAuthority and CaslAbilityFactory
 * read through the root client (their own connection), like the doc 79 move.
 *
 * Then under the locks: the token (400 MOVE_TOKEN_INVALID / 409
 * MOVE_TOKEN_EXPIRED / 409 CONFLICT `changed`), the blockers (422
 * MOVE_BLOCKED), the roles, the resolutions; then the writes: the target
 * role set (replaced when she is already a member there), the origin
 * memberships deleted (keepOrigin=false), the reassignments, the StaffMove
 * trail (with the replay answer). Deadlocks, serialization failures, lock /
 * transaction / pool timeouts → 409 CONCURRENT_UPDATE_CONFLICT (retryable).
 *
 * Live chats (§3.3 step 4): NOT ended here. Ending a session safely needs the
 * chatbot-requests lock order (request → conversation → feed → group →
 * realtime last) and its bot feed; that code is outside this module, so the
 * preview only warns (LIVE_CHAT_WILL_END) and the session ends through the
 * live-session idle sweep once the person (no longer a member) stops
 * answering.
 *
 * Phase 4 (§3.3 step 6, §3.5): the STAFF_MOVED notice of each branch is an
 * outbox row written in the move's transaction (like SALE_MOVED, doc 79):
 * a rollback leaves none and a replay (which returns before any write)
 * writes none. `history` reads the trail of one person for one branch.
 */
import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  assertAccountManageable,
  grantsHeld,
  unmanagedBranches,
  type RankActor,
} from '../../auth/authorization/account-rank';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { applyRequestPatch } from '../../chatbot-requests/infrastructure/chatbot-request-writes';
import type { TenantClient } from '../../chatbot-requests/infrastructure/chatbot-request-writes';
import { enqueueStaffMovedNotices } from '../../notifications/infrastructure/move-notices.writer';
import { BranchAuthority } from '../../product-links/branch-authority';
import { PrismaService } from '../../shared/prisma/prisma.service';
import {
  MoveRuleError,
  normalizeMoveReason,
  normalizeTargetRoleIds,
  planResolutions,
  staffMoveRequestHash,
  type OpenWorkGroup,
  type PersonBlockerCode,
  type PlannedReassign,
  type StaffMoveBlocker,
  type StaffMoveRequest,
  type TargetBlockerCode,
} from '../domain/staff-move-rules';
import {
  StaffMoveTokenSigner,
  staffSectionHashes,
  type StaffMoveTokenState,
} from '../domain/staff-move-token';
import { StaffMoveReader, type Db } from '../infrastructure/staff-move.reader';

export const MAX_IDEMPOTENCY_KEY = 200;
const MOVE_TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

export interface TargetView {
  tenantId: string;
  name: string | null;
  canMoveHere: boolean;
  isMemberAlready: boolean;
  blockers: StaffMoveBlocker<TargetBlockerCode>[];
}

export interface StaffMoveEligibilityView {
  canMove: boolean;
  user: { id: string; name: string | null; email: string | null };
  originRoles: Array<{ id: string; name: string }>;
  otherBranches: Array<{ tenantId: string; name: string }>;
  blockers: StaffMoveBlocker<PersonBlockerCode>[];
  targets: TargetView[];
}

export interface TargetRoleView {
  id: string;
  name: string;
  grantable: boolean;
  reason?: 'INSUFFICIENT_RANK';
}

export interface StaffMoveWarning {
  code: 'ORPHANED_WORK' | 'LIVE_CHAT_WILL_END';
  message: string;
}

export interface StaffMovePreviewView {
  token: string;
  expiresAt: string;
  keepOrigin: boolean;
  targetRoles: TargetRoleView[];
  currentTargetRoleIds: string[];
  openWork: OpenWorkGroup[];
  warnings: StaffMoveWarning[];
}

export interface StaffMoveResult {
  moveId: string;
  userId: string;
  fromTenantId: string;
  toTenantId: string;
  keepOrigin: boolean;
  targetRoleIds: string[];
  reassigned: number;
  kept: number;
  movedAt: string;
  movedBy: { id: string; name: string };
}

/** §3.5 — one entry of GET /users/:userId/moves. */
export interface StaffMoveHistoryItem {
  id: string;
  from: { tenantId: string; name: string };
  to: { tenantId: string; name: string };
  keepOrigin: boolean;
  fromRoleNames: string[];
  toRoleNames: string[];
  reason: string;
  reassigned: number;
  kept: number;
  movedAt: string;
  movedBy: { id: string; name: string };
}

export interface StaffMoveHistoryView {
  items: StaffMoveHistoryItem[];
}

interface PersonAssessment {
  member: boolean;
  user: StaffMoveEligibilityView['user'];
  originRoles: StaffMoveEligibilityView['originRoles'];
  otherBranches: StaffMoveEligibilityView['otherBranches'];
  blockers: StaffMoveBlocker<PersonBlockerCode>[];
}

interface CurrentState {
  person: PersonAssessment;
  target: TargetView;
  blockers: StaffMoveBlocker[];
  targetRoles: TargetRoleView[];
  currentTargetRoleIds: string[];
  openWork: OpenWorkGroup[];
  warnings: StaffMoveWarning[];
  tokenState: StaffMoveTokenState;
}

const blocker = <C extends string>(
  code: C,
  message: string,
  ref?: Record<string, unknown>,
): StaffMoveBlocker<C> => ({ code, message, ...(ref ? { ref } : {}) });

const firstName = (name: string | null) =>
  (name ?? '').trim().split(/\s+/)[0] || 'La persona';

/** A rule refusal as HTTP: `{ statusCode, error, code, message, ...details }` (doc 79 shape). */
export function moveHttpError(error: MoveRuleError): HttpException {
  return new HttpException(
    {
      statusCode: error.status,
      error: error.code,
      code: error.code,
      message: error.message,
      ...error.details,
    },
    error.status,
  );
}

export function moveBlocked(blockers: StaffMoveBlocker[]): MoveRuleError {
  return new MoveRuleError(
    422,
    'MOVE_BLOCKED',
    'The person cannot be moved to that branch',
    { blockers },
  );
}

function isIdempotencyKeyRace(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code !== 'P2002') return false;
  const meta = JSON.stringify(error.meta ?? {});
  return /idempotencyKey/.test(meta) && /staff_moves|StaffMove/.test(meta);
}

export function isConcurrencyFailure(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (['P2034', 'P2028', 'P2024'].includes(error.code)) return true;
    // A role row created twice at the same time (unique user/tenant/role).
    if (error.code === 'P2002') return true;
  }
  const text = error instanceof Error ? error.message : String(error);
  return /40P01|40001|55P03|deadlock detected|could not serialize|lock timeout|Transaction already closed|expired transaction/i.test(
    text,
  );
}

const idempotencyKeyReused = () =>
  new MoveRuleError(
    409,
    'IDEMPOTENCY_KEY_REUSED',
    'This Idempotency-Key was already used for another move',
  );

@Injectable()
export class StaffMoveService {
  private readonly logger = new Logger(StaffMoveService.name);
  private readonly reader = new StaffMoveReader();

  constructor(
    private readonly prisma: PrismaService,
    private readonly authority: BranchAuthority,
    private readonly signer: StaffMoveTokenSigner,
  ) {}

  // ── §3.1 ────────────────────────────────────────────────────────────────
  /**
   * §3.5 (phase 4) — the person's moves that touch the session branch
   * (from or to it), newest first: the «Historial» of the profile. A move
   * between two other branches is never read (the WHERE names this branch),
   * so nothing of another branch's trail leaks. `reassigned` / `kept` come
   * from the stored plan; the idempotency key and the request hash are never
   * exposed. Unknown person or no moves → `{ items: [] }`.
   */
  async history(
    sessionTenantId: string,
    userId: string,
  ): Promise<StaffMoveHistoryView> {
    const rows = await this.prisma.staffMove.findMany({
      where: {
        userId,
        OR: [
          { fromTenantId: sessionTenantId },
          { toTenantId: sessionTenantId },
        ],
      },
      orderBy: [{ movedAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        keepOrigin: true,
        fromRoleNames: true,
        toRoleNames: true,
        reason: true,
        resolutionsJson: true,
        movedAt: true,
        fromTenant: { select: { id: true, name: true } },
        toTenant: { select: { id: true, name: true } },
        movedBy: { select: { id: true, name: true } },
      },
    });
    const count = (value: unknown) => (Array.isArray(value) ? value.length : 0);
    return {
      items: rows.map((row) => {
        const json = (row.resolutionsJson ?? {}) as {
          reassigned?: unknown;
          kept?: unknown;
        };
        return {
          id: row.id,
          from: { tenantId: row.fromTenant.id, name: row.fromTenant.name },
          to: { tenantId: row.toTenant.id, name: row.toTenant.name },
          keepOrigin: row.keepOrigin,
          fromRoleNames: row.fromRoleNames,
          toRoleNames: row.toRoleNames,
          reason: row.reason,
          reassigned: count(json.reassigned),
          kept: count(json.kept),
          movedAt: row.movedAt.toISOString(),
          movedBy: { id: row.movedBy.id, name: row.movedBy.name },
        };
      }),
    };
  }

  async eligibility(
    actorId: string,
    originTenantId: string,
    userId: string,
    targetTenantId?: string,
  ): Promise<StaffMoveEligibilityView> {
    const person = await this.assessPerson(
      this.prisma,
      actorId,
      originTenantId,
      userId,
    );
    const targets =
      targetTenantId !== undefined
        ? [
            (
              await this.assessTarget(
                this.prisma,
                actorId,
                originTenantId,
                userId,
                targetTenantId,
                person.member,
              )
            ).view,
          ]
        : await this.listTargets(
            actorId,
            originTenantId,
            userId,
            person.member,
          );
    return {
      canMove:
        person.blockers.length === 0 && targets.some((t) => t.canMoveHere),
      user: person.user,
      originRoles: person.originRoles,
      otherBranches: person.otherBranches,
      blockers: person.blockers,
      targets,
    };
  }

  // ── §3.2 ────────────────────────────────────────────────────────────────
  async preview(
    actorId: string,
    originTenantId: string,
    userId: string,
    input: { targetTenantId: string; keepOrigin: boolean },
    now: Date = new Date(),
  ): Promise<StaffMovePreviewView> {
    try {
      const current = await this.current(this.prisma, {
        actorId,
        originTenantId,
        userId,
        targetTenantId: input.targetTenantId,
        keepOrigin: input.keepOrigin === true,
        lock: false,
      });
      if (current.blockers.length) throw moveBlocked(current.blockers);
      const token = this.signer.issue(
        staffSectionHashes(current.tokenState),
        now,
      );
      return {
        token,
        expiresAt: this.signer.expiresAt(now).toISOString(),
        keepOrigin: input.keepOrigin === true,
        targetRoles: current.targetRoles,
        currentTargetRoleIds: current.currentTargetRoleIds,
        openWork: current.openWork,
        warnings: current.warnings,
      };
    } catch (error) {
      if (error instanceof MoveRuleError) throw moveHttpError(error);
      throw error;
    }
  }

  // ── §3.3 ────────────────────────────────────────────────────────────────
  async move(
    input: {
      actorId: string;
      originTenantId: string;
      userId: string;
      idempotencyKey: string | undefined;
      body: StaffMoveRequest;
    },
    now: Date = new Date(),
  ): Promise<StaffMoveResult> {
    try {
      const key = (input.idempotencyKey ?? '').trim();
      if (!key)
        throw new MoveRuleError(
          400,
          'IDEMPOTENCY_KEY_REQUIRED',
          'The Idempotency-Key header is required',
        );
      if (key.length > MAX_IDEMPOTENCY_KEY)
        throw new MoveRuleError(
          400,
          'IDEMPOTENCY_KEY_TOO_LONG',
          `Idempotency-Key: at most ${MAX_IDEMPOTENCY_KEY} characters`,
        );
      const reason = normalizeMoveReason(input.body.reason);
      const roleIds = normalizeTargetRoleIds(input.body.targetRoleIds);
      const requestHash = staffMoveRequestHash(
        input.userId,
        input.body,
        reason,
        roleIds,
      );
      return await this.prisma.$transaction(
        (tx) =>
          this.run(tx, { ...input, key, reason, roleIds, requestHash }, now),
        MOVE_TX_OPTIONS,
      );
    } catch (error) {
      if (error instanceof MoveRuleError) throw moveHttpError(error);
      if (error instanceof HttpException) throw error;
      if (isIdempotencyKeyRace(error))
        throw moveHttpError(idempotencyKeyReused());
      if (isConcurrencyFailure(error)) {
        this.logger.warn(
          `Move of user ${input.userId} hit a concurrent update: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        throw new ConflictException({
          statusCode: 409,
          error: 'CONCURRENT_UPDATE_CONFLICT',
          code: 'CONCURRENT_UPDATE_CONFLICT',
          message: 'The person changed at the same time; try again',
        });
      }
      throw error;
    }
  }

  private async run(
    tx: Prisma.TransactionClient,
    input: {
      actorId: string;
      originTenantId: string;
      userId: string;
      key: string;
      reason: string;
      roleIds: string[];
      requestHash: string;
      body: StaffMoveRequest;
    },
    now: Date,
  ): Promise<StaffMoveResult> {
    const { actorId, originTenantId, userId, body } = input;
    const targetTenantId = body.targetTenantId;
    const keepOrigin = body.keepOrigin === true;

    // 1. One move of this person at a time; a replay finds the trail.
    await tx.$queryRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`staff-move:${userId}`}, 0))::text`,
    );
    const recorded = await tx.staffMove.findUnique({
      where: {
        fromTenantId_idempotencyKey: {
          fromTenantId: originTenantId,
          idempotencyKey: input.key,
        },
      },
      select: { userId: true, movedById: true, resolutionsJson: true },
    });
    if (recorded) return this.replay(recorded, input);

    // 2. The person's row (the membership edits' lock). User.id is TEXT.
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`,
    );

    // 3-4. Under the locks: everything the preview showed, recomputed.
    const current = await this.current(tx, {
      actorId,
      originTenantId,
      userId,
      targetTenantId,
      keepOrigin,
      lock: true,
    });
    const check = this.signer.verify(
      body.token,
      staffSectionHashes(current.tokenState),
      now,
    );
    if (check.result === 'MALFORMED')
      throw new MoveRuleError(
        400,
        'MOVE_TOKEN_INVALID',
        'The preview token is not valid; preview again',
      );
    if (check.result === 'EXPIRED')
      throw new MoveRuleError(
        409,
        'MOVE_TOKEN_EXPIRED',
        'The preview expired; preview again',
      );
    if (check.result === 'MISMATCH')
      throw new MoveRuleError(
        409,
        'CONFLICT',
        'Something shown in the preview changed; preview again',
        { changed: check.changed },
      );
    // The token proves nothing blocked at preview time and nothing changed;
    // kept as a guard (a blocker is never signed).
    if (current.blockers.length) throw moveBlocked(current.blockers);

    // Roles: each one of the target and grantable by the mover there.
    const roles = await tx.role.findMany({
      where: { id: { in: input.roleIds } },
      select: { id: true, tenantId: true, name: true },
    });
    if (
      roles.length !== input.roleIds.length ||
      roles.some((r) => r.tenantId !== targetTenantId)
    )
      throw new MoveRuleError(
        400,
        'ROLE_TENANT_MISMATCH',
        'Every role has to be a role of the target branch',
      );
    const grantable = new Map(
      current.targetRoles.map((r) => [r.id, r.grantable]),
    );
    if (input.roleIds.some((id) => grantable.get(id) !== true))
      throw new MoveRuleError(
        403,
        'ROLE_NOT_GRANTABLE',
        'A role holds permissions you do not have in the target branch',
      );

    const plan = planResolutions(current.openWork, body.resolutions);
    await this.lockReassignees(tx, originTenantId, userId, plan.reassign);
    const actorName = await this.userName(tx, actorId);

    // Writes. 1) The target role set (replaced when already a member).
    await tx.tenantMembership.deleteMany({
      where: { userId, tenantId: targetTenantId },
    });
    await tx.tenantMembership.createMany({
      data: input.roleIds.map((roleId) => ({
        userId,
        tenantId: targetTenantId,
        roleId,
      })),
    });
    // 2) Out of the origin.
    if (!keepOrigin)
      await tx.tenantMembership.deleteMany({
        where: { userId, tenantId: originTenantId },
      });
    // 3) The reassignments (rows already locked).
    for (const item of plan.reassign)
      await this.reassign(tx, originTenantId, userId, item, {
        id: actorId,
        name: actorName,
      });

    // 5) The trail, with the replay answer.
    const moveId = randomUUID();
    const result: StaffMoveResult = {
      moveId,
      userId,
      fromTenantId: originTenantId,
      toTenantId: targetTenantId,
      keepOrigin,
      targetRoleIds: input.roleIds,
      reassigned: plan.reassign.length,
      kept: plan.kept.length,
      movedAt: now.toISOString(),
      movedBy: { id: actorId, name: actorName },
    };
    const nameOf = new Map(roles.map((r) => [r.id, r.name]));
    // 6) Phase 4 (§3.3 step 6) — STAFF_MOVED for both branches, in this
    // transaction (a rollback or a replay writes none; delivered later).
    await enqueueStaffMovedNotices(tx, {
      moveId,
      userId,
      userName: current.person.user.name,
      fromTenantId: originTenantId,
      toTenantId: targetTenantId,
      keepOrigin,
      movedByUserId: actorId,
      movedByName: actorName,
      reason: input.reason,
    });
    await this.record(tx, {
      id: moveId,
      userId,
      fromTenantId: originTenantId,
      toTenantId: targetTenantId,
      keepOrigin,
      fromRoleNames: current.person.originRoles.map((r) => r.name),
      toRoleNames: input.roleIds.map((id) => nameOf.get(id) ?? id),
      reason: input.reason,
      movedById: actorId,
      movedAt: now,
      idempotencyKey: input.key,
      resolutionsJson: {
        v: 1,
        requestHash: input.requestHash,
        reassigned: plan.reassign,
        kept: plan.kept,
        response: { ...result },
      } as unknown as Prisma.InputJsonValue,
    });
    return result;
  }

  /**
   * Lock step 5: the reassignees' rows FOR SHARE (sorted by id), then each
   * one re-checked as a candidate of its group, read after the lock.
   */
  private async lockReassignees(
    tx: Prisma.TransactionClient,
    originTenantId: string,
    userId: string,
    reassign: PlannedReassign[],
  ): Promise<void> {
    const ids = [...new Set(reassign.map((r) => r.toUserId))].sort();
    if (ids.length === 0) return;
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "users" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR SHARE`,
    );
    const candidates = await this.reader.candidates(tx, originTenantId, userId);
    for (const item of reassign)
      if (!candidates[item.kind].some((c) => c.userId === item.toUserId))
        throw new MoveRuleError(
          409,
          'CONFLICT',
          'Something shown in the preview changed; preview again',
          { changed: ['openWork'] },
        );
  }

  /** The trail row (its own step so a test can fail it after the writes). */
  private async record(
    tx: Prisma.TransactionClient,
    data: Prisma.StaffMoveUncheckedCreateInput,
  ): Promise<void> {
    await tx.staffMove.create({ data });
  }

  private replay(
    recorded: { userId: string; movedById: string; resolutionsJson: unknown },
    input: { actorId: string; userId: string; requestHash: string },
  ): StaffMoveResult {
    const json = (recorded.resolutionsJson ?? {}) as {
      requestHash?: string;
      response?: StaffMoveResult;
    };
    if (
      recorded.userId !== input.userId ||
      recorded.movedById !== input.actorId ||
      json.requestHash !== input.requestHash ||
      !json.response
    )
      throw idempotencyKeyReused();
    return json.response;
  }

  /** One REASSIGN on its (locked) row; the field(s) that point at her. */
  private async reassign(
    tx: Prisma.TransactionClient,
    tenantId: string,
    userId: string,
    item: PlannedReassign,
    actor: { id: string; name: string },
  ): Promise<void> {
    const to = item.toUserId;
    switch (item.kind) {
      case 'DRAFT_SALE': {
        await tx.sale.updateMany({
          where: { id: item.id, tenantId, status: 'DRAFT', userId },
          data: { userId: to },
        });
        await tx.sale.updateMany({
          where: {
            id: item.id,
            tenantId,
            status: 'DRAFT',
            sellerUserId: userId,
          },
          data: { sellerUserId: to },
        });
        return;
      }
      case 'QUOTATION':
        await tx.quotation.updateMany({
          where: { id: item.id, tenantId, sellerUserId: userId },
          data: { sellerUserId: to },
        });
        return;
      case 'DELIVERY_ROUTE':
        await tx.deliveryRoute.updateMany({
          where: { id: item.id, tenantId, driverUserId: userId },
          data: { driverUserId: to },
        });
        return;
      case 'CHATBOT_REQUEST': {
        const row = await tx.chatbotRequest.findFirstOrThrow({
          where: { id: item.id, tenantId },
          select: {
            id: true,
            version: true,
            status: true,
            assigneeUserId: true,
            assigneeDisplayName: true,
          },
        });
        const toName = await this.userName(tx, to);
        const version = row.version + 1;
        // The `reassign` command's patch and event (chatbot-request.commands
        // `reassign`): assignee, claimedAt restarts, version + 1, REASSIGNED.
        await applyRequestPatch(
          tx as unknown as TenantClient,
          tenantId,
          { id: row.id, version: row.version },
          {
            version,
            assigneeUserId: to,
            assigneeDisplayName: toName,
            claimedAt: new Date(),
          },
          {
            type: 'REASSIGNED',
            actorKind: 'USER',
            actorId: actor.id,
            actorDisplayName: actor.name,
            fromStatus: row.status,
            toStatus: row.status,
            version,
            data: {
              fromUser: {
                id: row.assigneeUserId,
                displayName: row.assigneeDisplayName,
              },
              toUser: { id: to, displayName: toName },
              staffMove: true,
            },
          },
        );
        return;
      }
    }
  }

  private async userName(db: Db, id: string): Promise<string> {
    const user = await db.user.findUnique({
      where: { id },
      select: { name: true, email: true },
    });
    const name = user?.name.trim();
    return name || user?.email.split('@')[0] || 'Usuario';
  }

  // ── assessment ──────────────────────────────────────────────────────────
  private async current(
    db: Db,
    q: {
      actorId: string;
      originTenantId: string;
      userId: string;
      targetTenantId: string;
      keepOrigin: boolean;
      lock: boolean;
    },
  ): Promise<CurrentState> {
    const person = await this.assessPerson(
      db,
      q.actorId,
      q.originTenantId,
      q.userId,
    );
    const target = await this.assessTarget(
      db,
      q.actorId,
      q.originTenantId,
      q.userId,
      q.targetTenantId,
      person.member,
    );
    const blockers = [...person.blockers, ...target.view.blockers];

    const actor: RankActor = {
      userId: q.actorId,
      tenantId: q.targetTenantId,
      isSuperAdmin: false,
    };
    const targetRoles: TargetRoleView[] = target.ability
      ? (await this.reader.targetRoles(db, q.targetTenantId)).map((role) => {
          const ok = grantsHeld(
            actor,
            target.ability as AppAbility,
            role.permissions.map((p) => p.permission),
          );
          return ok
            ? { id: role.id, name: role.name, grantable: true }
            : {
                id: role.id,
                name: role.name,
                grantable: false,
                reason: 'INSUFFICIENT_RANK' as const,
              };
        })
      : [];
    const currentTargetRoleIds = target.view.isMemberAlready
      ? await this.reader.roleIdsIn(db, q.targetTenantId, q.userId)
      : [];
    const openWork = person.member
      ? await this.reader.openWork(
          db,
          q.originTenantId,
          q.userId,
          q.keepOrigin,
          q.lock,
        )
      : [];

    const warnings: StaffMoveWarning[] = [];
    if (!q.keepOrigin && person.member) {
      const items = openWork.reduce((n, g) => n + g.items.length, 0);
      if (items > 0)
        warnings.push({
          code: 'ORPHANED_WORK',
          message: `Lo que se quede como está (${items} pendiente${items === 1 ? '' : 's'}) seguirá a nombre de ${firstName(person.user.name)}, que ya no será miembro de esta sucursal.`,
        });
      const chats = await this.reader.liveChats(db, q.originTenantId, q.userId);
      if (chats > 0)
        warnings.push({
          code: 'LIVE_CHAT_WILL_END',
          message: `${firstName(person.user.name)} atiende ${chats} chat${chats === 1 ? '' : 's'} en vivo; al moverla deja de poder responder y se ${chats === 1 ? 'cierra' : 'cierran'} por inactividad. Mejor termínenlo antes.`,
        });
    }

    return {
      person,
      target: target.view,
      blockers,
      targetRoles,
      currentTargetRoleIds,
      openWork,
      warnings,
      tokenState: {
        blockers: {
          userId: q.userId,
          originTenantId: q.originTenantId,
          targetTenantId: q.targetTenantId,
          originRoleIds: person.originRoles.map((r) => r.id),
          isMemberAlready: target.view.isMemberAlready,
          blockers: blockers.map((b) => ({ code: b.code, ref: b.ref ?? null })),
        },
        openWork: { keepOrigin: q.keepOrigin, groups: openWork },
        targetRoles: { targetRoles, currentTargetRoleIds },
      },
    };
  }

  private async assessPerson(
    db: Db,
    actorId: string,
    originTenantId: string,
    userId: string,
  ): Promise<PersonAssessment> {
    const blockers: StaffMoveBlocker<PersonBlockerCode>[] = [];
    const originAbility = await this.authority.abilityIn(
      actorId,
      originTenantId,
    );
    if (!originAbility.can('move', 'User'))
      blockers.push(
        blocker(
          'NO_PERMISSION',
          'No tienes permiso para mover empleados en esta sucursal.',
        ),
      );
    const [user, originRoles] = await Promise.all([
      db.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, email: true },
      }),
      this.reader.originRoles(db, originTenantId, userId),
    ]);
    if (!user || originRoles.length === 0) {
      // No name / email of someone outside the branch (no directory oracle).
      blockers.push(
        blocker('NOT_IN_BRANCH', 'La persona no es miembro de esta sucursal.'),
      );
      return {
        member: false,
        user: { id: userId, name: null, email: null },
        originRoles: [],
        otherBranches: [],
        blockers,
      };
    }
    const name = firstName(user.name);
    if (userId === actorId)
      blockers.push(blocker('SELF', 'No puedes mover tu propia cuenta.'));
    if (await this.reader.isSuperAdmin(db, userId))
      blockers.push(
        blocker('SUPER_ADMIN', 'Las cuentas globales no se mueven.'),
      );
    const actor: RankActor = {
      userId: actorId,
      tenantId: originTenantId,
      isSuperAdmin: false,
    };
    if (userId !== actorId) {
      try {
        await assertAccountManageable(db, actor, originAbility, userId, {
          rank: true,
        });
      } catch (error) {
        if (
          !(error instanceof ForbiddenException) ||
          error.message !== 'INSUFFICIENT_RANK'
        )
          throw error;
        blockers.push(
          blocker(
            'INSUFFICIENT_RANK',
            `${name} tiene permisos que tú no tienes.`,
          ),
        );
      }
      // doc 80 §7.2 — only the branches where the mover lacks move:User.
      const unmanaged = await unmanagedBranches(db, actor, userId, (t) =>
        this.canMoveIn(actorId, t),
      );
      if (unmanaged.length)
        blockers.push(
          blocker(
            'ACCOUNT_MANAGED_ELSEWHERE',
            `${name} también trabaja en una sucursal donde no puedes mover empleados.`,
            { tenantIds: unmanaged },
          ),
        );
    }
    for (const till of await this.reader.openTills(db, originTenantId, userId))
      blockers.push(
        blocker(
          'OPEN_TILL',
          `${name} tiene la caja «${till.register.name}» abierta. Ciérrenla antes de moverla.`,
          { cashSessionId: till.id },
        ),
      );
    const cash = await this.reader.cashInHands(db, originTenantId, userId);
    if (cash.inHandsCount > 0 || cash.pendingHandovers > 0)
      blockers.push(
        blocker(
          'CASH_IN_HANDS',
          `${name} tiene efectivo de reparto en mano o una entrega de efectivo pendiente.`,
          {
            inHandsCents: cash.inHandsCents,
            pendingHandovers: cash.pendingHandovers,
          },
        ),
      );
    return {
      member: true,
      user,
      originRoles,
      otherBranches: await this.reader.otherBranches(
        db,
        originTenantId,
        userId,
      ),
      blockers,
    };
  }

  private async canMoveIn(actorId: string, tenantId: string) {
    const access = await this.authority.accessIn(actorId, tenantId);
    return access.kind === 'OK' && access.ability.can('move', 'User');
  }

  /**
   * §3.1 targets without `targetTenantId`: where the mover may move to, each
   * with the same verdict as the single-target form (L6: the destination
   * INSUFFICIENT_RANK rule included, so the two forms agree).
   */
  private async listTargets(
    actorId: string,
    originTenantId: string,
    userId: string,
    personInOrigin: boolean,
  ): Promise<TargetView[]> {
    const out: TargetView[] = [];
    for (const branch of await this.authority.memberBranches(actorId)) {
      if (branch.tenantId === originTenantId) continue;
      const ability = await this.authority.abilityIn(actorId, branch.tenantId);
      if (!ability.can('move', 'User')) continue;
      const { view } = await this.assessTarget(
        this.prisma,
        actorId,
        originTenantId,
        userId,
        branch.tenantId,
        personInOrigin,
      );
      out.push(view);
    }
    return out;
  }

  /**
   * One target's verdict (§3.1) and the mover's ability there.
   * `isMemberAlready` (and the rank verdict that depends on it) is only
   * looked at when the person is a member of the origin and the mover holds
   * move:User in that active target (L6): otherwise it is reported false, so
   * eligibility is no membership oracle for a person or a branch the mover
   * cannot act on. A blocked target cannot be moved to either way.
   */
  private async assessTarget(
    db: Db,
    actorId: string,
    originTenantId: string,
    userId: string,
    targetTenantId: string,
    personInOrigin: boolean,
  ): Promise<{ view: TargetView; ability: AppAbility | null }> {
    const view = (
      name: string | null,
      blockers: StaffMoveBlocker<TargetBlockerCode>[],
      isMemberAlready = false,
    ): TargetView => ({
      tenantId: targetTenantId,
      name,
      canMoveHere: blockers.length === 0,
      isMemberAlready,
      blockers,
    });
    const tenantName = async () =>
      (
        await db.tenant.findUnique({
          where: { id: targetTenantId },
          select: { name: true },
        })
      )?.name ?? null;
    if (targetTenantId === originTenantId)
      return {
        view: view(await tenantName(), [
          blocker('SAME_BRANCH', 'Ya está en esta sucursal.'),
        ]),
        ability: null,
      };
    const access = await this.authority.accessIn(actorId, targetTenantId);
    if (access.kind === 'NOT_A_MEMBER')
      return {
        view: view(null, [
          blocker('NOT_A_MEMBER', 'No eres miembro de esa sucursal.'),
        ]),
        ability: null,
      };
    const name = await tenantName();
    if (access.kind === 'TENANT_INACTIVE')
      return {
        view: view(name, [
          blocker('TARGET_INACTIVE', 'Esa sucursal está desactivada.'),
        ]),
        ability: null,
      };
    if (!access.ability.can('move', 'User'))
      return {
        view: view(name, [
          blocker(
            'NO_PERMISSION',
            'No tienes permiso para mover empleados en esa sucursal.',
          ),
        ]),
        ability: null,
      };
    const already =
      personInOrigin &&
      (await db.tenantMembership.count({
        where: { userId, tenantId: targetTenantId },
      })) > 0;
    // Her destination roles get replaced: the membership PATCH rank rule there.
    const rank: StaffMoveBlocker<TargetBlockerCode>[] = [];
    if (already && userId !== actorId) {
      try {
        await assertAccountManageable(
          db,
          { userId: actorId, tenantId: targetTenantId, isSuperAdmin: false },
          access.ability,
          userId,
          { rank: true },
        );
      } catch (error) {
        if (
          !(error instanceof ForbiddenException) ||
          error.message !== 'INSUFFICIENT_RANK'
        )
          throw error;
        rank.push(
          blocker(
            'INSUFFICIENT_RANK',
            'En esa sucursal tiene permisos que tú no tienes.',
          ),
        );
      }
    }
    return { view: view(name, rank, already), ability: access.ability };
  }
}
