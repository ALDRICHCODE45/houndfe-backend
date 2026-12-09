/**
 * pos-manager-approval / T1 (S2, S3) — `ManagerApprovalPort` implementation.
 *
 * An approver must, in the sale's tenant:
 *   1. be an ACTIVE user with at least one membership there, and
 *   2. hold `validate:PriceOverride` (CASL over their roles in that tenant;
 *      a role carrying `manage:all` implies it);
 * otherwise APPROVAL_NOT_ALLOWED — checked BEFORE the PIN, so a
 * non-approver's PIN counter is never touched and no PIN oracle exists for
 * people who cannot approve. Then the PIN is verified (lockout included).
 *
 * Self-approval: the actor may name themselves as approver; the same rule
 * applies, so it works only when the actor holds `validate:PriceOverride`
 * (and still types their own PIN). No role names are inferred anywhere.
 *
 * reserved-stock / T2 (S6) — `purpose: 'RESERVED_STOCK'` swaps the permission
 * for `approve:ReservedStockOverride`; everything else (membership, PIN,
 * lockout) is identical.
 *
 * customer-credit / T1 (S4) — `purpose: 'CREDIT_LIMIT'` likewise requires
 * `approve:CreditLimitOverride` (a charge over the credit limit or with
 * overdue debt under an ALLOW_WITH_PIN branch policy).
 */
import { Injectable } from '@nestjs/common';
import { CaslAbilityFactory } from '../../auth/authorization/casl-ability.factory';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { ApprovalNotAllowedError } from '../domain/manager-approval.errors';
import { canApprove, type ApprovalPurpose } from '../domain/approver-rule';
import { ApprovalPinService } from './approval-pin.service';
import type { ManagerApprovalPort } from './manager-approval.port';
import { PosSettingsService } from './pos-settings.service';

@Injectable()
export class ManagerApprovalService implements ManagerApprovalPort {
  constructor(
    private readonly prisma: PrismaService,
    private readonly caslAbilityFactory: CaslAbilityFactory,
    private readonly pins: ApprovalPinService,
    private readonly settings: PosSettingsService,
  ) {}

  thresholdPercent(tenantId: string): Promise<number | null> {
    return this.settings.thresholdPercent(tenantId);
  }

  async verify(input: {
    tenantId: string;
    approverUserId: string;
    pin: string;
    purpose?: ApprovalPurpose;
  }): Promise<void> {
    const membership = await this.prisma.tenantMembership.findFirst({
      where: {
        userId: input.approverUserId,
        tenantId: input.tenantId,
        user: { isActive: true },
      },
      select: { id: true },
    });
    if (!membership) throw new ApprovalNotAllowedError();

    const ability = await this.caslAbilityFactory.createForUser(
      input.approverUserId,
      { tenantId: input.tenantId, isSuperAdmin: false },
    );
    if (!canApprove(ability, input.purpose)) {
      throw new ApprovalNotAllowedError();
    }

    await this.pins.verify(input.approverUserId, input.pin);
  }
}
