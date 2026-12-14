/**
 * linked-customers / T2 (S3, S5, S8, doc 76 §3.3) — `GET
 * /customers/:id/linked`: the other branches of the customer's link group,
 * each with the person's `access` THERE («permisos por sucursal, nunca
 * roles»):
 *   - EDIT: member of an active branch with `read:Customer` + `update:Customer`;
 *   - READ: member of an active branch with `read:Customer`;
 *   - NONE: not a member, inactive branch, or no `read:Customer` there. Only
 *     the customer's name and the branch are shown (S5 «Nombre y sucursal,
 *     nada más»); nothing else is read from that branch.
 * READ / EDIT add `customerId`, `archived`, `differingFields` (§6.1 scalar
 * keys) and `differingValues` (that branch's value of each); `phone` only
 * with `read:CustomerPhone` in BOTH branches.
 *
 * `decisions`: the customer's PENDING / DISTINCT pair decisions, listed even
 * without a group (S3: «es otro cliente» visible on both customers); the
 * other customer's id only with `read:Customer` there, its name always.
 *
 * The session customer must exist in the session branch (archived
 * included), else the same 404 the customer detail answers. A group with
 * <= 1 member reads as unlinked. Never money, `isTrusted` or sales (S8).
 */
import { Injectable } from '@nestjs/common';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import {
  BranchAuthority,
  type BranchAccess,
} from '../../product-links/branch-authority';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import {
  differingCustomerFields,
  differingCustomerValues,
  type LinkedCustomerSnapshot,
} from './linked-customer-fields';
import {
  LinkedCustomersRepository,
  type LinkedCustomerDecisionRow,
  type LinkedCustomerMember,
} from './linked-customers.repository';

export type LinkedCustomerAccess =
  | {
      access: 'NONE';
      reason: 'NOT_A_MEMBER' | 'TENANT_INACTIVE' | 'NO_PERMISSION';
    }
  | { access: 'EDIT' | 'READ'; ability: AppAbility };

/**
 * The §3.3 access of a branch from BranchAuthority.accessIn. Shared with the
 * phase-3 preview.
 */
export function linkedCustomerAccess(
  outcome: BranchAccess,
): LinkedCustomerAccess {
  if (outcome.kind !== 'OK') return { access: 'NONE', reason: outcome.kind };
  const { ability } = outcome;
  if (!ability.can('read', 'Customer'))
    return { access: 'NONE', reason: 'NO_PERMISSION' };
  return {
    access: ability.can('update', 'Customer') ? 'EDIT' : 'READ',
    ability,
  };
}

export interface LinkedCustomerBranchNone {
  tenantId: string;
  name: string;
  access: 'NONE';
  customerId: null;
  customerName: string;
  archived: null;
}

export interface LinkedCustomerBranchVisible {
  tenantId: string;
  name: string;
  access: 'EDIT' | 'READ';
  customerId: string;
  customerName: string;
  archived: boolean;
  differingFields: string[];
  differingValues: Record<string, unknown>;
}

export type LinkedCustomerBranchView =
  | LinkedCustomerBranchNone
  | LinkedCustomerBranchVisible;

export interface LinkedCustomerDecisionView {
  id: string;
  status: 'PENDING' | 'DISTINCT';
  other: {
    tenantId: string;
    name: string;
    customerId: string | null;
    customerName: string;
  };
  matchedBy: string[];
  by: { userId: string; name: string } | null;
  at: string;
}

export interface LinkedCustomersView {
  groupId: string | null;
  branches: LinkedCustomerBranchView[];
  decisions: LinkedCustomerDecisionView[];
}

const byBranchName = (a: LinkedCustomerMember, b: LinkedCustomerMember) =>
  a.branchName.localeCompare(b.branchName) ||
  a.tenantId.localeCompare(b.tenantId);

const none = (m: LinkedCustomerMember): LinkedCustomerBranchNone => ({
  tenantId: m.tenantId,
  name: m.branchName,
  access: 'NONE',
  customerId: null,
  customerName: m.customerName,
  archived: null,
});

@Injectable()
export class LinkedCustomersReader {
  constructor(
    private readonly repo: LinkedCustomersRepository,
    private readonly authority: BranchAuthority,
  ) {}

  async read(
    userId: string,
    sessionTenantId: string,
    customerId: string,
  ): Promise<LinkedCustomersView> {
    const source = await this.repo.snapshot(sessionTenantId, customerId);
    if (!source) throw new EntityNotFoundError('Customer', customerId);

    // One access lookup per branch, shared by branches and decisions.
    const accessCache = new Map<string, Promise<LinkedCustomerAccess>>();
    const accessIn = (tenantId: string) => {
      let cached = accessCache.get(tenantId);
      if (!cached) {
        cached = this.authority
          .accessIn(userId, tenantId)
          .then(linkedCustomerAccess);
        accessCache.set(tenantId, cached);
      }
      return cached;
    };

    const [{ groupId, branches }, decisionRows] = await Promise.all([
      this.branches(userId, sessionTenantId, customerId, source, accessIn),
      this.repo.decisions(sessionTenantId, customerId),
    ]);
    const decisions = await Promise.all(
      decisionRows.map((row) => this.decisionView(row, accessIn)),
    );
    return { groupId, branches, decisions };
  }

  private async branches(
    userId: string,
    sessionTenantId: string,
    customerId: string,
    source: LinkedCustomerSnapshot,
    accessIn: (tenantId: string) => Promise<LinkedCustomerAccess>,
  ): Promise<Pick<LinkedCustomersView, 'groupId' | 'branches'>> {
    const unlinked = { groupId: null, branches: [] };
    const groupId = await this.repo.groupOf(sessionTenantId, customerId);
    if (!groupId) return unlinked;
    const members = await this.repo.members(groupId);
    const others = members
      .filter((m) => m.tenantId !== sessionTenantId)
      .sort(byBranchName);
    if (members.length <= 1 || others.length === 0) return unlinked;

    // Loaded once, only when some branch is visible.
    let sessionAbility: Promise<AppAbility> | undefined;
    const sessionReadsPhone = async () =>
      (
        await (sessionAbility ??= this.authority.abilityIn(
          userId,
          sessionTenantId,
        ))
      ).can('read', 'CustomerPhone');

    // Bounded by the group size (at most one customer per branch).
    const branches = await Promise.all(
      others.map(async (member): Promise<LinkedCustomerBranchView> => {
        const branch = await accessIn(member.tenantId);
        if (branch.access === 'NONE') return none(member);
        const target = await this.repo.snapshot(
          member.tenantId,
          member.customerId,
        );
        if (!target) return none(member);
        const comparePhone =
          branch.ability.can('read', 'CustomerPhone') &&
          (await sessionReadsPhone());
        const keys = differingCustomerFields(source, target, { comparePhone });
        return {
          tenantId: member.tenantId,
          name: member.branchName,
          access: branch.access,
          customerId: target.customerId,
          customerName: target.name,
          archived: target.archived,
          differingFields: keys,
          differingValues: differingCustomerValues(target, keys),
        };
      }),
    );
    return { groupId, branches };
  }

  private async decisionView(
    row: LinkedCustomerDecisionRow,
    accessIn: (tenantId: string) => Promise<LinkedCustomerAccess>,
  ): Promise<LinkedCustomerDecisionView> {
    const access = await accessIn(row.other.tenantId);
    return {
      id: row.id,
      status: row.status,
      other: {
        tenantId: row.other.tenantId,
        name: row.other.branchName,
        customerId: access.access === 'NONE' ? null : row.other.customerId,
        customerName: row.other.customerName,
      },
      matchedBy: row.matchedBy,
      by: row.by,
      at: row.at.toISOString(),
    };
  }
}
