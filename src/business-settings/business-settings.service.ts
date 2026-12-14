/**
 * linked-customers / T12 (S6, doc 76 §9.4) — the business-wide switches:
 *
 *   GET  read:Customer in the session sucursal (controller guard).
 *   PUT  update:LinkedCustomerMoneySettings in EVERY active sucursal of the
 *        business (membership + CASL ability there, the cross-branch
 *        authority of linked products: BranchAuthority). Any sucursal
 *        without it → 403 NO_PERMISSION_IN_ALL_BRANCHES with the list. No
 *        global grant, no super-admin shortcut. Audited by the store.
 *
 * Switching moves no money and rewrites nothing (§9.4).
 */
import {
  BadRequestException,
  ForbiddenException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { BranchAuthority } from '../product-links/branch-authority';
import {
  BusinessSettingsStore,
  type ActiveBranch,
  type StoredLinkedCustomerMoneySettings,
} from './business-settings.store';
import {
  DEFAULT_LINKED_CUSTOMER_MONEY,
  NO_PERMISSION_IN_ALL_BRANCHES,
  type LinkedCustomerMoneyPatch,
  type LinkedCustomerMoneySettingsView,
} from './linked-customer-money-settings';

const toView = (
  stored: StoredLinkedCustomerMoneySettings | null,
): LinkedCustomerMoneySettingsView =>
  stored
    ? {
        sharedStoreCredit: stored.sharedStoreCredit,
        sharedCredit: stored.sharedCredit,
        updatedAt: stored.updatedAt.toISOString(),
        updatedBy: stored.updatedBy,
      }
    : { ...DEFAULT_LINKED_CUSTOMER_MONEY, updatedAt: null, updatedBy: null };

@Injectable()
export class BusinessSettingsService {
  constructor(
    private readonly store: BusinessSettingsStore,
    private readonly authority: BranchAuthority,
  ) {}

  async getLinkedCustomers(): Promise<LinkedCustomerMoneySettingsView> {
    return toView(await this.store.read());
  }

  async updateLinkedCustomers(
    userId: string,
    patch: LinkedCustomerMoneyPatch,
  ): Promise<LinkedCustomerMoneySettingsView> {
    const clean: LinkedCustomerMoneyPatch = {};
    if (patch.sharedStoreCredit !== undefined)
      clean.sharedStoreCredit = patch.sharedStoreCredit;
    if (patch.sharedCredit !== undefined)
      clean.sharedCredit = patch.sharedCredit;
    if (Object.keys(clean).length === 0) {
      throw new BadRequestException(
        'sharedStoreCredit or sharedCredit is required',
      );
    }
    const lacking = await this.branchesLackingKey(userId);
    if (lacking.length > 0) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        error: NO_PERMISSION_IN_ALL_BRANCHES,
        code: NO_PERMISSION_IN_ALL_BRANCHES,
        message:
          'update:LinkedCustomerMoneySettings is required in every active branch',
        branches: lacking,
      });
    }
    return toView(await this.store.update({ actorId: userId, patch: clean }));
  }

  /**
   * Active sucursales where the person is not a member or lacks the key. A
   * sucursal deactivated between the list and the check is not required.
   */
  private async branchesLackingKey(userId: string): Promise<ActiveBranch[]> {
    const lacking: ActiveBranch[] = [];
    for (const branch of await this.store.activeBranches()) {
      const access = await this.authority.accessIn(userId, branch.tenantId);
      if (access.kind === 'TENANT_INACTIVE') continue;
      if (
        access.kind === 'NOT_A_MEMBER' ||
        !access.ability.can('update', 'LinkedCustomerMoneySettings')
      ) {
        lacking.push(branch);
      }
    }
    return lacking;
  }
}
