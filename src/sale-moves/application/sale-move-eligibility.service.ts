/**
 * move-sale / T1 (doc 79 §2) — GET /sales/:id/move/eligibility.
 *
 *   blockers — the sale's own blockers (move-blockers.ts), including
 *              NO_PERMISSION when the person lacks `move:Sale` in the
 *              session (origin) branch.
 *   targets  — the ACTIVE branches where the person is a member with
 *              `move:Sale`, the current one excluded, sorted by name; each
 *              with NO_OPEN_TILL_AT_TARGET when the person has no till there
 *              to register into.
 *   target   — only with `targetTenantId`: that branch's own verdict
 *              (SAME_BRANCH, NOT_A_MEMBER, TARGET_INACTIVE, NO_PERMISSION,
 *              NO_OPEN_TILL_AT_TARGET). A branch the person is not a member
 *              of (or that does not exist) is NOT_A_MEMBER with no name.
 *   canMove  — no sale blocker and: the requested target is clear, or
 *              (no target asked) at least one listed target is clear.
 *   warnings — never blocking (T3, doc 79 §6): POST_CLOSE_CORRECTION when a
 *              till holding the sale's money is already counted or closed
 *              (the move books a post-close correction there).
 *   CLOSED_TILL_TOO_OLD (T4, L23) — sale blocker when that till's cut is
 *              older than the ORIGIN branch allows (default 30 days; null =
 *              no limit). Re-checked under the move's locks (preview.current
 *              → assess with the move's clock).
 *
 * Permissions are always per branch through BranchAuthority (membership +
 * the CASL ability built for that branch), never by role.
 */
import { Injectable, NotFoundException } from '@nestjs/common';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { BranchAuthority } from '../../product-links/branch-authority';
import {
  closedTillTooOld,
  computeSaleBlockers,
  computeTargetBlockers,
  type MoveBlocker,
  type SaleMoveBlockerCode,
  type TargetMoveBlockerCode,
} from '../domain/move-blockers';
import {
  SaleMoveReader,
  type MoveSale,
  type OriginTill,
  type WritableTill,
} from '../infrastructure/sale-move.reader';

export interface MoveTargetView {
  tenantId: string;
  name: string | null;
  canMoveHere: boolean;
  blockers: MoveBlocker<TargetMoveBlockerCode>[];
}

/** move-sale / T3 — informative, never blocks (same shape as a blocker). */
export interface MoveWarningNotice {
  code: 'POST_CLOSE_CORRECTION';
  message: string;
}

export const POST_CLOSE_CORRECTION_WARNING: MoveWarningNotice = {
  code: 'POST_CLOSE_CORRECTION',
  message:
    'La caja donde se cobró ya está en arqueo o con el corte cerrado: el dinero saldrá como corrección posterior al corte (el corte no cambia).',
};

export interface MoveEligibilityView {
  canMove: boolean;
  blockers: MoveBlocker<SaleMoveBlockerCode>[];
  warnings: MoveWarningNotice[];
  targets: MoveTargetView[];
  target?: MoveTargetView;
}

export interface MoveAssessment {
  sale: MoveSale;
  view: MoveEligibilityView;
  /** The requested target's writable tills (only with a target). */
  targetTills: WritableTill[];
  /**
   * The person's ability in the requested target (null without a target or
   * when they are not an active member there): what the preview may show
   * of it (verify L1).
   */
  targetAbility: AppAbility | null;
  /** The sale's origin till (T3: read once, the preview shows it). */
  originTill: OriginTill | null;
}

export const SALE_NOT_FOUND = 'SALE_NOT_FOUND';

export function saleNotFound(): NotFoundException {
  return new NotFoundException({
    statusCode: 404,
    error: SALE_NOT_FOUND,
    code: SALE_NOT_FOUND,
    message: 'Sale not found',
  });
}

@Injectable()
export class SaleMoveEligibility {
  constructor(
    private readonly reader: SaleMoveReader,
    private readonly authority: BranchAuthority,
  ) {}

  async evaluate(
    userId: string,
    originTenantId: string,
    saleId: string,
    targetTenantId?: string,
    now: Date = new Date(),
  ): Promise<MoveEligibilityView> {
    return (
      await this.assess(userId, originTenantId, saleId, targetTenantId, now)
    ).view;
  }

  async assess(
    userId: string,
    originTenantId: string,
    saleId: string,
    targetTenantId?: string,
    now: Date = new Date(),
  ): Promise<MoveAssessment> {
    const sale = await this.reader.loadSale(originTenantId, saleId);
    if (!sale) throw saleNotFound();
    const [facts, originAbility, originTill] = await Promise.all([
      this.reader.saleFacts(sale),
      this.authority.abilityIn(userId, originTenantId),
      this.reader.originTill(sale),
    ]);
    const warnings = originTill?.anyClosed
      ? [POST_CLOSE_CORRECTION_WARNING]
      : [];
    // T4 (L23) — the ORIGIN branch's limit, read only when a closed / frozen
    // till holds the money.
    const maxDays = originTill?.oldestClosedAt
      ? await this.reader.closedTillCorrectionMaxDays(originTenantId)
      : null;
    const blockers = computeSaleBlockers({
      ...facts,
      canMoveInOrigin: originAbility.can('move', 'Sale'),
      closedTillTooOldMaxDays: closedTillTooOld(
        originTill?.oldestClosedAt ?? null,
        maxDays,
        now,
      )
        ? maxDays
        : null,
    });

    const targets: MoveTargetView[] = [];
    for (const branch of await this.authority.memberBranches(userId)) {
      if (branch.tenantId === originTenantId) continue;
      const ability = await this.authority.abilityIn(userId, branch.tenantId);
      if (!ability.can('move', 'Sale')) continue;
      const tills = await this.reader.writableTills(branch.tenantId, userId);
      const targetBlockers = computeTargetBlockers({
        originTenantId,
        targetTenantId: branch.tenantId,
        access: 'OK',
        canMoveInTarget: true,
        writableTillCount: tills.length,
      });
      targets.push({
        tenantId: branch.tenantId,
        name: branch.name,
        canMoveHere: targetBlockers.length === 0,
        blockers: targetBlockers,
      });
    }

    let target: MoveTargetView | undefined;
    let targetTills: WritableTill[] = [];
    let targetAbility: AppAbility | null = null;
    if (targetTenantId !== undefined) {
      ({
        target,
        tills: targetTills,
        ability: targetAbility,
      } = await this.assessTarget(userId, originTenantId, targetTenantId));
    }

    const canMove =
      blockers.length === 0 &&
      (target ? target.canMoveHere : targets.some((t) => t.canMoveHere));
    return {
      sale,
      view: {
        canMove,
        blockers,
        warnings,
        targets,
        ...(target ? { target } : {}),
      },
      targetTills,
      targetAbility,
      originTill,
    };
  }

  private async assessTarget(
    userId: string,
    originTenantId: string,
    targetTenantId: string,
  ): Promise<{
    target: MoveTargetView;
    tills: WritableTill[];
    ability: AppAbility | null;
  }> {
    if (targetTenantId === originTenantId) {
      const blockers = computeTargetBlockers({
        originTenantId,
        targetTenantId,
        access: 'OK',
        canMoveInTarget: true,
        writableTillCount: 0,
      });
      return {
        target: {
          tenantId: targetTenantId,
          name: await this.reader.tenantName(targetTenantId),
          canMoveHere: false,
          blockers,
        },
        tills: [],
        ability: null,
      };
    }
    const access = await this.authority.accessIn(userId, targetTenantId);
    if (access.kind !== 'OK') {
      const blockers = computeTargetBlockers({
        originTenantId,
        targetTenantId,
        access:
          access.kind === 'NOT_A_MEMBER' ? 'NOT_A_MEMBER' : 'TARGET_INACTIVE',
        canMoveInTarget: false,
        writableTillCount: 0,
      });
      return {
        target: {
          tenantId: targetTenantId,
          // Never reveal a branch the person does not belong to.
          name:
            access.kind === 'NOT_A_MEMBER'
              ? null
              : await this.reader.tenantName(targetTenantId),
          canMoveHere: false,
          blockers,
        },
        tills: [],
        ability: null,
      };
    }
    const tills = await this.reader.writableTills(targetTenantId, userId);
    const blockers = computeTargetBlockers({
      originTenantId,
      targetTenantId,
      access: 'OK',
      canMoveInTarget: access.ability.can('move', 'Sale'),
      writableTillCount: tills.length,
    });
    return {
      target: {
        tenantId: targetTenantId,
        name: await this.reader.tenantName(targetTenantId),
        canMoveHere: blockers.length === 0,
        blockers,
      },
      tills,
      ability: access.ability,
    };
  }
}
