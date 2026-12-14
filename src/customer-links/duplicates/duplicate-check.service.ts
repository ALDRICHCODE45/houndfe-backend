/**
 * linked-customers / T5 (S3, S5, S7, doc 76 §5.1) — `POST
 * /customers/duplicate-check`: «este teléfono o correo ya existe en un
 * cliente de otra sucursal».
 *
 * - Searches only OTHER active branches where the person is a member
 *   (BranchAuthority.memberBranches), exact matches (customer-match.ts).
 * - Never returns: archived customers, customers linked with `customerId`,
 *   pairs decided DISTINCT with `customerId` («nunca se vuelve a
 *   preguntar»). A PENDING pair comes with `decision: "PENDING"`.
 * - `access` per branch: EDIT (update:Customer there), READ (read:Customer),
 *   NONE. `customerId` only with READ / EDIT; with NONE the name and the
 *   branch only (S5). Every match carries `matchToken` (match-token.ts),
 *   stable for the same input within the hour, for `POST
 *   /customer-links/decisions`.
 * - `linkable` (match-linkability.ts): false, with `linkReason:
 *   "GROUP_CONFLICT"`, when «Es el mismo» would be refused because the
 *   resulting group would hold two customers of one branch (the linking
 *   planner's own rule). The match stays: «Es otro cliente» / «Decidir
 *   después» still apply. Nothing about the conflicting member goes out.
 * - Cheap (S7): one SQL statement for all the branches, one batched read of
 *   the link groups of the matches, then one ability read per branch WITH
 *   matches; no writes. At most 20 matches, ordered by
 *   branch (name, id) then oldest customer.
 */
import { Injectable } from '@nestjs/common';
import { BranchAuthority } from '../../product-links/branch-authority';
import {
  fullName,
  hasMatchKeys,
  matchedByOf,
  matchKeysOf,
  type ContactFields,
  type MatchedBy,
} from './customer-match';
import { DuplicateCheckStore } from './duplicate-check.store';
import { isLinkable, linkGroupsFrom } from './match-linkability';
import { MatchTokenSealer } from './match-token';

export const MAX_DUPLICATE_MATCHES = 20;

export type MatchAccess = 'EDIT' | 'READ' | 'NONE';

export interface DuplicateCheckInput extends ContactFields {
  /** The customer being edited in the session branch; null for a new one. */
  customerId?: string | null;
}

export interface DuplicateMatch {
  tenantId: string;
  branchName: string;
  customerId: string | null;
  customerName: string;
  matchedBy: MatchedBy[];
  access: MatchAccess;
  linked: false;
  /** false: SAME would answer 409 GROUP_CONFLICT (see linkReason). */
  linkable: boolean;
  /** Only when `linkable` is false. */
  linkReason?: 'GROUP_CONFLICT';
  decision: 'PENDING' | null;
  matchToken: string;
}

@Injectable()
export class DuplicateCheck {
  constructor(
    private readonly store: DuplicateCheckStore,
    private readonly authority: BranchAuthority,
    private readonly tokens: MatchTokenSealer,
  ) {}

  /**
   * move-sale / T2 (verify M4) — `onlyTenantId` restricts the search to that
   * one branch (the move's target) BEFORE the 20-match cap, so matches of
   * other branches can never push the target's out.
   */
  async check(
    userId: string,
    sessionTenantId: string,
    input: DuplicateCheckInput,
    options: { onlyTenantId?: string } = {},
  ): Promise<{ matches: DuplicateMatch[] }> {
    const keys = matchKeysOf(input);
    if (!hasMatchKeys(keys)) return { matches: [] };
    const branches = (await this.authority.memberBranches(userId)).filter(
      (b) =>
        b.tenantId !== sessionTenantId &&
        (options.onlyTenantId === undefined ||
          b.tenantId === options.onlyTenantId),
    );
    if (!branches.length) return { matches: [] };

    const customerId = input.customerId || null;
    const excludeCustomerIds = customerId
      ? await this.store.linkedCustomerIds(sessionTenantId, customerId)
      : [];
    const rows = await this.store.find({
      ...keys,
      tenantIds: branches.map((b) => b.tenantId),
      source: customerId ? { tenantId: sessionTenantId, customerId } : null,
      excludeCustomerIds,
      limitPerTenant: MAX_DUPLICATE_MATCHES,
    });

    const order = new Map(branches.map((b, i) => [b.tenantId, i]));
    const names = new Map(branches.map((b) => [b.tenantId, b.name]));
    const picked = rows
      .filter((r) => order.has(r.tenantId))
      .sort(
        (a, b) =>
          order.get(a.tenantId)! - order.get(b.tenantId)! ||
          a.createdAt.getTime() - b.createdAt.getTime() ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      )
      .slice(0, MAX_DUPLICATE_MATCHES);
    if (!picked.length) return { matches: [] };

    const groups = linkGroupsFrom(
      await this.store.linkGroupsOf([
        ...(customerId ? [{ tenantId: sessionTenantId, customerId }] : []),
        ...picked.map((r) => ({ tenantId: r.tenantId, customerId: r.id })),
      ]),
    );

    const access = new Map<string, Promise<MatchAccess>>();
    const accessIn = (tenantId: string) => {
      let a = access.get(tenantId);
      if (!a) {
        a = this.authority
          .abilityIn(userId, tenantId)
          .then((ability) =>
            ability.can('update', 'Customer') && ability.can('read', 'Customer')
              ? 'EDIT'
              : ability.can('read', 'Customer')
                ? 'READ'
                : 'NONE',
          );
        access.set(tenantId, a);
      }
      return a;
    };

    const matches: DuplicateMatch[] = [];
    for (const r of picked) {
      const level = await accessIn(r.tenantId);
      const linkable = isLinkable(
        sessionTenantId,
        customerId,
        { tenantId: r.tenantId, customerId: r.id },
        groups,
      );
      matches.push({
        tenantId: r.tenantId,
        branchName: names.get(r.tenantId)!,
        customerId: level === 'NONE' ? null : r.id,
        customerName: fullName(r),
        matchedBy: matchedByOf(keys, r),
        access: level,
        linked: false,
        linkable,
        ...(linkable ? {} : { linkReason: 'GROUP_CONFLICT' as const }),
        decision: r.decision,
        matchToken: this.tokens.seal(
          { userId, sessionTenantId, otherTenantId: r.tenantId },
          r.id,
        ),
      });
    }
    return { matches };
  }
}
