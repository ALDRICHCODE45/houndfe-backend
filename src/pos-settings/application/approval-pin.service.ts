/**
 * pos-manager-approval / T1 (S3) — personal manager approval PIN.
 *
 * Scope: per USER (`user_approval_pins.userId`), not per membership. A person
 * has one PIN wherever they hold `validate:PriceOverride`, and the failure
 * streak / lock is shared across sucursales (a brute force cannot be spread
 * over several tenants). Consequence (documented): anyone who can submit an
 * approval can lock a manager's PIN for 15 minutes with 5 wrong tries.
 *
 * Security notes:
 *   - Stored as a bcrypt hash (`HashedPin`, cost 10); verified with
 *     `bcrypt.compare` (constant-time hash comparison).
 *   - Setting / changing the PIN requires the user's CURRENT password
 *     (`HashedPassword.compare`); an unknown/inactive user and a wrong
 *     password fail identically (`CURRENT_PASSWORD_INVALID`). Wrong current
 *     passwords are throttled per user (5 per 15 min, shared rate bucket
 *     table): 429 `APPROVAL_PIN_PASSWORD_RATE_LIMITED`.
 *   - Lockout (verify fix L8): every attempt is CLAIMED with one atomic
 *     UPDATE guarded by "not locked" BEFORE the bcrypt comparison — the
 *     counter grows and the claim that reaches 5 sets the 15-minute lock in
 *     the same statement. Concurrent attempts serialize on the row, so at
 *     most 5 attempts per streak ever reach `compare`; nothing claimable →
 *     APPROVAL_PIN_LOCKED. A right PIN resets the streak only while no lock is
 *     active (it never lifts a lock — not even the one its own 5th claim set:
 *     the 5th attempt approves when right, then the PIN stays locked). Writes
 *     run on the base client (never inside the caller's sale transaction, so
 *     a rejected request cannot roll a failure back).
 *   - The PIN, its hash and the counter never leave this service: callers see
 *     `{ hasPin, lockedUntil, pinSetAt }` or an error code. Nothing here logs.
 */
import { HttpException, Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { HashedPassword } from '../../auth/domain/value-objects/hashed-password.value-object';
import { HashedPin } from '../../auth/domain/value-objects/hashed-pin.value-object';
import { PrismaService } from '../../shared/prisma/prisma.service';
import {
  APPROVAL_PIN_MAX_FAILED_ATTEMPTS,
  isLocked,
  lockUntilFrom,
} from '../domain/approval-pin-policy';
import {
  ApprovalPinInvalidError,
  ApprovalPinLockedError,
  ApprovalPinNotSetError,
  CurrentPasswordInvalidError,
} from '../domain/manager-approval.errors';

export const APPROVAL_PIN_CLOCK = Symbol('APPROVAL_PIN_CLOCK');

/** Wrong current passwords allowed per user and window on setPin. */
export const APPROVAL_PIN_PASSWORD_MAX_FAILURES = 5;
export const APPROVAL_PIN_PASSWORD_WINDOW_MS = 15 * 60_000;

/** Rate bucket id of a user's setPin current-password budget (sha256). */
export function approvalPinPasswordBucketKey(userId: string): string {
  return createHash('sha256')
    .update(JSON.stringify(['approval-pin-current-password', userId]))
    .digest('hex');
}

export function approvalPinPasswordRateLimited(
  retryAfter: number,
): HttpException {
  return new HttpException(
    {
      statusCode: 429,
      error: 'Too Many Requests',
      code: 'APPROVAL_PIN_PASSWORD_RATE_LIMITED',
      message: 'APPROVAL_PIN_PASSWORD_RATE_LIMITED',
      retryAfter,
    },
    429,
  );
}

export interface ApprovalPinStatus {
  hasPin: boolean;
  /** ISO timestamp while the PIN is locked, otherwise null. */
  lockedUntil: string | null;
  /** ISO timestamp of the last PIN set (never moved by failures/locks). */
  pinSetAt: string | null;
}

interface ClaimedAttempt {
  pinHash: string;
  failedAttempts: number;
  lockedUntil: Date | null;
}

/** `timestamp(3)` columns hold UTC (Prisma convention): pin parameters to UTC. */
const utc = (date: Date) =>
  Prisma.sql`(${date}::timestamptz AT TIME ZONE 'UTC')`;

@Injectable()
export class ApprovalPinService {
  private readonly now: () => Date;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(APPROVAL_PIN_CLOCK) clock?: () => Date,
  ) {
    this.now = clock ?? (() => new Date());
  }

  async status(userId: string): Promise<ApprovalPinStatus> {
    const row = await this.prisma.userApprovalPin.findUnique({
      where: { userId },
    });
    if (!row) return { hasPin: false, lockedUntil: null, pinSetAt: null };
    return {
      hasPin: true,
      lockedUntil: isLocked(row.lockedUntil, this.now())
        ? row.lockedUntil!.toISOString()
        : null,
      pinSetAt: row.pinSetAt.toISOString(),
    };
  }

  async setPin(
    userId: string,
    currentPassword: string,
    pin: string,
  ): Promise<ApprovalPinStatus> {
    const now = this.now();
    // Claim one unit of the wrong-password budget BEFORE comparing (atomic
    // upsert, so a concurrent burst cannot exceed it); a right password
    // refunds it below, so only wrong passwords count.
    const retryAfter = await this.claimPasswordAttempt(userId, now);
    if (retryAfter > 0) throw approvalPinPasswordRateLimited(retryAfter);

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { hashedPassword: true, isActive: true },
    });
    const passwordOk =
      user !== null &&
      user.isActive &&
      (await HashedPassword.fromPersistence(user.hashedPassword).compare(
        currentPassword,
      ));
    if (!passwordOk) throw new CurrentPasswordInvalidError();
    await this.refundPasswordAttempt(userId);

    const pinHash = (await HashedPin.fromPlain(pin)).value;
    const row = await this.prisma.userApprovalPin.upsert({
      where: { userId },
      create: {
        userId,
        pinHash,
        failedAttempts: 0,
        lockedUntil: null,
        pinSetAt: now,
      },
      update: { pinHash, failedAttempts: 0, lockedUntil: null, pinSetAt: now },
    });
    return {
      hasPin: true,
      lockedUntil: null,
      pinSetAt: row.pinSetAt.toISOString(),
    };
  }

  /**
   * Resolves when `pin` is the user's PIN; otherwise throws
   * APPROVAL_PIN_NOT_SET / APPROVAL_PIN_LOCKED {unlockAt} /
   * APPROVAL_PIN_INVALID {remainingAttempts}.
   */
  async verify(userId: string, pin: string): Promise<void> {
    const now = this.now();
    const claim = await this.claimAttempt(userId, now);
    if (!claim) {
      const row = await this.prisma.userApprovalPin.findUnique({
        where: { userId },
        select: { lockedUntil: true },
      });
      if (!row) throw new ApprovalPinNotSetError();
      // Not claimable = locked (a lock that expired in between reports the
      // stored instant; the next attempt claims normally).
      throw new ApprovalPinLockedError(row.lockedUntil ?? lockUntilFrom(now));
    }

    if (await HashedPin.fromPersistence(claim.pinHash).compare(pin)) {
      // Reset the streak, but never lift an active lock.
      await this.prisma.$executeRaw(Prisma.sql`
        UPDATE "user_approval_pins"
        SET "failedAttempts" = 0, "lockedUntil" = NULL, "updatedAt" = ${utc(now)}
        WHERE "userId" = ${userId}
          AND ("lockedUntil" IS NULL OR "lockedUntil" <= ${utc(now)})
      `);
      return;
    }

    if (isLocked(claim.lockedUntil, now)) {
      throw new ApprovalPinLockedError(claim.lockedUntil!);
    }
    throw new ApprovalPinInvalidError(
      Math.max(0, APPROVAL_PIN_MAX_FAILED_ATTEMPTS - claim.failedAttempts),
    );
  }

  /**
   * One atomic UPDATE (every SET expression reads the OLD row), only on a
   * row that is NOT locked:
   *   - an expired lock starts a fresh streak (this attempt = 1);
   *   - otherwise the streak grows by one;
   *   - the claim that reaches the limit sets the lock (now + 15 min) and
   *     keeps the counter at the limit until the lock expires.
   * Returns null when there is no row or it is locked. Concurrent claims
   * serialize on the row lock and re-check the WHERE on the new version, so
   * no claim slips past a lock set by another.
   */
  private async claimAttempt(
    userId: string,
    now: Date,
  ): Promise<ClaimedAttempt | null> {
    const next = Prisma.sql`(CASE WHEN "lockedUntil" IS NOT NULL THEN 1 ELSE "failedAttempts" + 1 END)`;
    const rows = await this.prisma.$queryRaw<ClaimedAttempt[]>(Prisma.sql`
      UPDATE "user_approval_pins"
      SET
        "failedAttempts" = ${next},
        "lockedUntil" = CASE
          WHEN ${next} >= ${APPROVAL_PIN_MAX_FAILED_ATTEMPTS} THEN ${utc(lockUntilFrom(now))}
          ELSE NULL
        END,
        "updatedAt" = ${utc(now)}
      WHERE "userId" = ${userId}
        AND ("lockedUntil" IS NULL OR "lockedUntil" <= ${utc(now)})
      RETURNING "pinHash", "failedAttempts", "lockedUntil"
    `);
    return rows[0] ?? null;
  }

  /**
   * Consumes one unit of the user's setPin budget (same fixed-window upsert
   * as the login buckets). Returns 0 when allowed, else Retry-After seconds.
   */
  private async claimPasswordAttempt(
    userId: string,
    now: Date,
  ): Promise<number> {
    const bucket = approvalPinPasswordBucketKey(userId);
    const limit = APPROVAL_PIN_PASSWORD_MAX_FAILURES;
    const cutoff = utc(
      new Date(now.getTime() - APPROVAL_PIN_PASSWORD_WINDOW_MS),
    );
    const rows = await this.prisma.$queryRaw<
      Array<{ count: number; windowStart: Date }>
    >(Prisma.sql`
      INSERT INTO "auth_rate_buckets" ("key", "count", "windowStart")
      VALUES (${bucket}, 1, ${utc(now)})
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE WHEN "auth_rate_buckets"."windowStart" <= ${cutoff}
          THEN 1 ELSE LEAST("auth_rate_buckets"."count" + 1, ${limit + 1}) END,
        "windowStart" = CASE WHEN "auth_rate_buckets"."windowStart" <= ${cutoff}
          THEN ${utc(now)} ELSE "auth_rate_buckets"."windowStart" END
      RETURNING "count", "windowStart"
    `);
    const row = rows[0];
    if (!row || row.count <= limit) return 0;
    return Math.max(
      1,
      Math.ceil(
        (row.windowStart.getTime() +
          APPROVAL_PIN_PASSWORD_WINDOW_MS -
          now.getTime()) /
          1000,
      ),
    );
  }

  private async refundPasswordAttempt(userId: string): Promise<void> {
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE "auth_rate_buckets"
      SET "count" = GREATEST("count" - 1, 0)
      WHERE "key" = ${approvalPinPasswordBucketKey(userId)}
    `);
  }
}
