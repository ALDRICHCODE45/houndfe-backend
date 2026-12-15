/**
 * linked-customers / T8 (S2, S5, doc 76 §6; doc 75 §5.2) — POST
 * /customers/:id/linked/preview. Read-only, no side effects.
 *
 *   - `source.values`: the SAVED values of the keys in the session branch
 *     (operations: the wanted state, `archiveCustomer` true,
 *     `restoreCustomer` false; `addAddress` / `addPet`: the source address /
 *     pet); `phone` goes to `source.redacted` instead without
 *     `read:CustomerPhone` there.
 *   - one entry per other member of the group, ordered by branch name, with
 *     the person's access THERE (same rule as GET /customers/:id/linked):
 *       NONE → the customer's name and the branch (+ `skipReason`) only
 *         (S5); nothing is read in that branch;
 *       READ / EDIT → its values, `sameAsSource` and token.
 *     `skipReason` comes from the SAME per-key permission check apply uses
 *     (permittedIn): NO_PERMISSION exactly when apply would skip the branch
 *     for permissions; a member with `update:Customer` but no
 *     `read:Customer` shows NONE without `skipReason` (apply would write).
 *   - per key: `{ value, sameAsSource }` or `{ redacted: true }` (phone
 *     without `read:CustomerPhone` there). `sameAsSource` compares with the
 *     SAVED session customer; for phone it is null when the session phone is
 *     not readable (never compared against what the person cannot see).
 *     `addAddress`: the identical address there, or null; `addPet`: the
 *     ACTIVE pet with the same name there, or null.
 *   - `token`: see customer-change-view.ts.
 *
 * A customer without a real group answers `groupId: null, branches: []`
 * (like /linked), not 404: the FE may call preview on every save.
 */
import { Injectable } from '@nestjs/common';
import { BranchAuthority } from '../../product-links/branch-authority';
import {
  LinkedCustomersRepository,
  type LinkedCustomerMember,
} from '../linked-read/linked-customers.repository';
import { linkedCustomerAccess } from '../linked-read/linked-customers.reader';
import { CustomerApplyStore } from './customer-apply.store';
import {
  isPhoneKey,
  needsOf,
  permittedIn,
  readSource,
  sameValue,
} from './customer-change-handlers';
import { parseCustomerChangeKeys } from './customer-change-keys';
import {
  fieldViews,
  linkedCustomerToken,
  sourceView,
} from './customer-change-view';
import type {
  CustomerApplySnapshot,
  CustomerChange,
} from './customer-change.types';
import { loadCustomerSource } from './customer-changes.source';
import type {
  LinkedCustomerPreview,
  PreviewBranch,
  PreviewField,
  PreviewSkipReason,
} from './customer-changes.types';

const byName = (a: LinkedCustomerMember, b: LinkedCustomerMember) =>
  a.branchName.localeCompare(b.branchName) ||
  a.tenantId.localeCompare(b.tenantId);

@Injectable()
export class LinkedCustomerChangesPreview {
  constructor(
    private readonly repo: LinkedCustomersRepository,
    private readonly store: CustomerApplyStore,
    private readonly authority: BranchAuthority,
  ) {}

  async preview(
    userId: string,
    sessionTenantId: string,
    customerId: string,
    keys: readonly string[],
  ): Promise<LinkedCustomerPreview> {
    const changes = parseCustomerChangeKeys(keys);
    const {
      groupId,
      members,
      snapshot: source,
    } = await loadCustomerSource(
      this.repo,
      this.store,
      sessionTenantId,
      customerId,
      changes,
    );
    const session = await this.authority.abilityIn(userId, sessionTenantId);
    const sessionPhone = session.can('read', 'CustomerPhone');

    const values: Record<string, unknown> = {};
    const redacted: string[] = [];
    for (const c of changes) {
      const view = sourceView(c, source, sessionPhone);
      if ('redacted' in view) redacted.push(c.key);
      else values[c.key] = view.value;
    }

    if (!groupId)
      return { groupId: null, source: { values, redacted }, branches: [] };

    const others = members
      .filter((m) => m.tenantId !== sessionTenantId)
      .sort(byName);
    // Bounded by the group size (at most one customer per branch).
    const branches = await Promise.all(
      others.map((m) => this.branch(userId, m, changes, source, sessionPhone)),
    );
    return { groupId, source: { values, redacted }, branches };
  }

  private async branch(
    userId: string,
    member: LinkedCustomerMember,
    changes: readonly CustomerChange[],
    source: CustomerApplySnapshot,
    sessionPhone: boolean,
  ): Promise<PreviewBranch> {
    const outcome = await this.authority.accessIn(userId, member.tenantId);
    const access = linkedCustomerAccess(outcome);
    const none = (skipReason?: PreviewSkipReason): PreviewBranch => ({
      tenantId: member.tenantId,
      name: member.branchName,
      access: 'NONE',
      customerId: null,
      customerName: member.customerName,
      ...(skipReason ? { skipReason } : {}),
    });
    const allowed =
      outcome.kind === 'OK' && permittedIn(changes, outcome.ability);
    if (access.access === 'NONE') {
      // Apply would write there, but nothing may be read (no read:Customer).
      if (access.reason === 'NO_PERMISSION' && allowed) return none();
      return none(access.reason);
    }

    const target = await this.store.snapshot(
      member.tenantId,
      member.customerId,
      needsOf(changes),
    );
    // Deleted since the group was read: nothing to show.
    if (!target) return none('NO_PERMISSION');
    // move-user-customer / T8 — apply never writes a customer moved away.
    const moved = await this.store.movedTo(member.tenantId, member.customerId);

    const targetPhone = access.ability.can('read', 'CustomerPhone');
    const views = fieldViews(changes, target, targetPhone);
    const fields: Record<string, PreviewField> = {};
    for (const c of changes) {
      const view = views[c.key];
      if (!('value' in view)) {
        fields[c.key] = view;
        continue;
      }
      const comparable = !isPhoneKey(c) || sessionPhone;
      fields[c.key] = {
        value: view.value,
        sameAsSource: comparable
          ? sameValue(c, readSource(c, source), view.value)
          : null,
      };
    }
    return {
      tenantId: member.tenantId,
      name: member.branchName,
      access: access.access,
      customerId: target.customer.customerId,
      customerName: target.customer.name,
      archived: target.customer.archived,
      ...(moved
        ? { skipReason: 'CUSTOMER_MOVED' as const }
        : allowed
          ? {}
          : { skipReason: 'NO_PERMISSION' as const }),
      token: linkedCustomerToken(
        member.tenantId,
        target.customer.customerId,
        views,
      ),
      fields,
    };
  }
}
