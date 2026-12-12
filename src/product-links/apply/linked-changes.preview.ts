/**
 * linked-products / T5 (S9, S11, S12, doc 75 §5.2) — POST
 * /products/:id/linked/preview. Read-only, no side effects.
 *
 *   - `source.values`: the SAVED values of the keys in the session branch;
 *     cost keys go to `source.redacted` instead without `read:ProductCost`
 *     there.
 *   - one entry per other member of the group, ordered by branch name, with
 *     the person's access THERE (same rule as GET /products/:id/linked):
 *       NONE → name (+ `skipReason`); nothing is read in that branch;
 *       READ / EDIT → its values and token.
 *     T7 — `skipReason` comes from the SAME per-key permission check apply
 *     uses (permittedIn): NO_PERMISSION exactly when apply would skip the
 *     branch for permissions (e.g. a removeVariant-only change with
 *     delete:Product and no update:Product is not skipped; update:Product
 *     without delete:Product is). NONE keeps NOT_A_MEMBER / TENANT_INACTIVE;
 *     a member without `read:Product` whose keys apply would still write
 *     shows NONE without `skipReason`.
 *   - `source.values` of an operation key is the wanted state it copies
 *     (`removeVariant` null, `archiveProduct` true, `restoreProduct` false).
 *     Per key: `{ value, sameAsSource }`, `{ missing: true }` (variant not
 *     linked there) or `{ redacted: true }` (cost without `read:ProductCost`
 *     there). `sameAsSource` of a cost key is null when the session cost is
 *     not readable (never compared against what the person cannot see).
 *   - `token`: see linked-change-view.ts.
 *
 * A product without a real group answers `groupId: null, branches: []`
 * (like /linked), not 404: the FE may call preview on every save.
 */
import { Injectable } from '@nestjs/common';
import { BranchAuthority } from '../branch-authority';
import {
  LinkedProductsRepository,
  type LinkedMember,
} from '../linked-read/linked-products.repository';
import { linkedAccess } from '../linked-read/linked-products.reader';
import type { LinkedProductSnapshot } from '../linked-read/linked-snapshot';
import { parseChangeKeys } from './linked-change-keys';
import { permittedIn } from './linked-change-handlers';
import {
  fieldViews,
  linkedToken,
  readSource,
  sourceView,
} from './linked-change-view';
import type { LinkedChange } from './linked-change.types';
import { loadLinkedSource } from './linked-changes.source';
import type {
  LinkedPreview,
  PreviewBranch,
  PreviewField,
} from './linked-changes.types';

const byName = (a: LinkedMember, b: LinkedMember) =>
  a.name.localeCompare(b.name) || a.tenantId.localeCompare(b.tenantId);

@Injectable()
export class LinkedChangesPreview {
  constructor(
    private readonly repo: LinkedProductsRepository,
    private readonly authority: BranchAuthority,
  ) {}

  async preview(
    userId: string,
    sessionTenantId: string,
    productId: string,
    keys: readonly string[],
  ): Promise<LinkedPreview> {
    const changes = parseChangeKeys(keys);
    const {
      groupId,
      members,
      snapshot: source,
    } = await loadLinkedSource(this.repo, sessionTenantId, productId, changes);
    const sessionAbility = await this.authority.abilityIn(
      userId,
      sessionTenantId,
    );
    const sessionCost = sessionAbility.can('read', 'ProductCost');

    const values: Record<string, unknown> = {};
    const redacted: string[] = [];
    for (const c of changes) {
      const view = sourceView(c, source, sessionCost);
      if ('redacted' in view) redacted.push(c.key);
      else if ('value' in view) values[c.key] = view.value;
    }

    if (!groupId)
      return { groupId: null, source: { values, redacted }, branches: [] };

    const others = members
      .filter((m) => m.tenantId !== sessionTenantId)
      .sort(byName);
    // Bounded by the group size (at most one product per branch).
    const branches = await Promise.all(
      others.map((m) =>
        this.branch(userId, m, groupId, changes, source, sessionCost),
      ),
    );
    return { groupId, source: { values, redacted }, branches };
  }

  private async branch(
    userId: string,
    member: LinkedMember,
    groupId: string,
    changes: readonly LinkedChange[],
    source: LinkedProductSnapshot,
    sessionCost: boolean,
  ): Promise<PreviewBranch> {
    const outcome = await this.authority.accessIn(userId, member.tenantId);
    const access = linkedAccess(outcome);
    const none = (
      skipReason: 'NOT_A_MEMBER' | 'TENANT_INACTIVE' | 'NO_PERMISSION',
    ): PreviewBranch => ({
      tenantId: member.tenantId,
      name: member.name,
      access: 'NONE',
      skipReason,
    });
    // T7 — the same per-key check as apply (permittedIn) decides whether
    // apply would skip the branch; `access` only says what may be shown.
    const allowed =
      outcome.kind === 'OK' && permittedIn(changes, outcome.ability);
    if (access.access === 'NONE') {
      if (access.reason === 'NO_PERMISSION' && allowed) {
        // Apply would write there, but nothing may be read (no read:Product).
        return { tenantId: member.tenantId, name: member.name, access: 'NONE' };
      }
      return none(access.reason);
    }

    const target = await this.repo.snapshot(
      member.tenantId,
      member.productId,
      groupId,
    );
    // Deleted since the group was read: nothing to show.
    if (!target) return none('NO_PERMISSION');

    const targetCost = access.ability.can('read', 'ProductCost');
    const views = fieldViews(changes, target, targetCost);
    const fields: Record<string, PreviewField> = {};
    for (const c of changes) {
      const view = views[c.key];
      if (!('value' in view)) {
        fields[c.key] = view;
        continue;
      }
      const comparable = !c.handler.isCost(c) || sessionCost;
      const sourceRead = readSource(c, source);
      fields[c.key] = {
        value: view.value,
        sameAsSource:
          comparable && sourceRead.found
            ? c.handler.same(c, sourceRead.value ?? null, view.value)
            : null,
      };
    }
    const common = {
      tenantId: member.tenantId,
      name: member.name,
      productId: target.productId,
      token: linkedToken(member.tenantId, target.productId, views),
      fields,
    };
    const level = access.access;
    return allowed
      ? { ...common, access: level }
      : { ...common, access: level, skipReason: 'NO_PERMISSION' };
  }
}
