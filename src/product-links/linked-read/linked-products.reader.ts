/**
 * linked-products / T2 (S6, S7, S9, doc 75 §3.3, §9) — `GET
 * /products/:id/linked`: the other branches of the product's link group,
 * each with the person's `access` THERE («permisos por sucursal, nunca
 * roles»):
 *   - EDIT: member of an active branch with `read:Product` + `update:Product`;
 *   - READ: member of an active branch with `read:Product`;
 *   - NONE: not a member, inactive branch, or no `read:Product` there. Only
 *     the branch name is shown and nothing is read from that branch.
 * READ / EDIT add `stock` (doc 70 / 73), `differingFields` (§5.1 keys) and
 * `differingValues` (T8: that branch's value of each of those keys); cost
 * keys only when `read:ProductCost` holds in BOTH branches.
 *
 * The session product must exist in the session branch, else the same 404
 * the product detail answers. A group with <= 1 member reads as unlinked.
 */
import { Injectable } from '@nestjs/common';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import { BranchAuthority, type BranchAccess } from '../branch-authority';
import { differingFields } from './linked-differing-fields';
import { differingValues } from './linked-differing-values';
import {
  LinkedProductsRepository,
  type LinkedMember,
} from './linked-products.repository';
import type { LinkedProductSnapshot } from './linked-snapshot';
import { linkedStock, type LinkedStock } from './linked-stock';

export type LinkedBranchAccess = 'EDIT' | 'READ' | 'NONE';

/** Why a branch is NONE (T5 preview `skipReason`). */
export type LinkedNoneReason =
  | 'NOT_A_MEMBER'
  | 'TENANT_INACTIVE'
  | 'NO_PERMISSION';

export type LinkedAccess =
  | { access: 'NONE'; reason: LinkedNoneReason }
  | { access: 'EDIT' | 'READ'; ability: AppAbility };

/**
 * The §3.3 access of a branch from BranchAuthority.accessIn: EDIT = member
 * of an active branch with `read:Product` + `update:Product`; READ = with
 * `read:Product`; else NONE with its reason. Shared with T5 preview.
 */
export function linkedAccess(outcome: BranchAccess): LinkedAccess {
  if (outcome.kind !== 'OK') return { access: 'NONE', reason: outcome.kind };
  const { ability } = outcome;
  if (!ability.can('read', 'Product'))
    return { access: 'NONE', reason: 'NO_PERMISSION' };
  return {
    access: ability.can('update', 'Product') ? 'EDIT' : 'READ',
    ability,
  };
}

export interface LinkedBranchNone {
  tenantId: string;
  name: string;
  access: 'NONE';
  productId: null;
  productName: null;
  archived: null;
}

export interface LinkedBranchVisible {
  tenantId: string;
  name: string;
  access: 'EDIT' | 'READ';
  productId: string;
  productName: string;
  archived: boolean;
  stock: LinkedStock;
  differingFields: string[];
  /**
   * T8 — this branch's value of exactly each `differingFields` key, in the
   * preview value shape (§5.2).
   */
  differingValues: Record<string, unknown>;
}

export type LinkedBranchView = LinkedBranchNone | LinkedBranchVisible;

export interface LinkedProductsView {
  groupId: string | null;
  branches: LinkedBranchView[];
}

const UNLINKED: LinkedProductsView = { groupId: null, branches: [] };

const byName = (a: LinkedMember, b: LinkedMember) =>
  a.name.localeCompare(b.name) || a.tenantId.localeCompare(b.tenantId);

const none = (m: LinkedMember): LinkedBranchNone => ({
  tenantId: m.tenantId,
  name: m.name,
  access: 'NONE',
  productId: null,
  productName: null,
  archived: null,
});

@Injectable()
export class LinkedProductsReader {
  constructor(
    private readonly repo: LinkedProductsRepository,
    private readonly authority: BranchAuthority,
  ) {}

  async read(
    userId: string,
    sessionTenantId: string,
    productId: string,
  ): Promise<LinkedProductsView> {
    if (!(await this.repo.productExists(sessionTenantId, productId)))
      throw new EntityNotFoundError('Product', productId);

    const groupId = await this.repo.groupOf(sessionTenantId, productId);
    if (!groupId) return { ...UNLINKED, branches: [] };
    const members = await this.repo.members(groupId);
    const others = members
      .filter((m) => m.tenantId !== sessionTenantId)
      .sort(byName);
    if (members.length <= 1 || others.length === 0)
      return { ...UNLINKED, branches: [] };

    const sessionAbility = await this.authority.abilityIn(
      userId,
      sessionTenantId,
    );
    // Loaded once, only when some branch is visible.
    let source: Promise<LinkedProductSnapshot | null> | undefined;
    const sourceSnapshot = () =>
      (source ??= this.repo.snapshot(sessionTenantId, productId, groupId));

    // Bounded by the group size (at most one product per branch).
    const branches = await Promise.all(
      others.map(async (member): Promise<LinkedBranchView> => {
        const branch = linkedAccess(
          await this.authority.accessIn(userId, member.tenantId),
        );
        if (branch.access === 'NONE') return none(member);
        const { access, ability } = branch;

        const [target, src, reserved] = await Promise.all([
          this.repo.snapshot(member.tenantId, member.productId, groupId),
          sourceSnapshot(),
          this.repo.reserved(member.tenantId, member.productId),
        ]);
        if (!target || !src) return none(member);

        const compareCost =
          sessionAbility.can('read', 'ProductCost') &&
          ability.can('read', 'ProductCost');
        const keys = differingFields(src, target, { compareCost });
        return {
          tenantId: member.tenantId,
          name: member.name,
          access,
          productId: target.productId,
          productName: target.name,
          archived: target.archived,
          stock: linkedStock(target, reserved),
          differingFields: keys,
          differingValues: differingValues(target, keys),
        };
      }),
    );
    return { groupId, branches };
  }
}
