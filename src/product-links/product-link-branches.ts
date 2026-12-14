/**
 * linked-products / T1 (doc 75 §3.1) — `GET /product-links/branches`: the
 * branches the FE may offer in «También crear en» / «Aplicar también en».
 * Active member branches except the session one, each with the person's
 * product permissions evaluated in THAT branch (S9).
 */
import { Injectable } from '@nestjs/common';
import { BranchAuthority } from './branch-authority';

export interface LinkableBranch {
  tenantId: string;
  name: string;
  canRead: boolean;
  canCreate: boolean;
  canEdit: boolean;
}

@Injectable()
export class ProductLinkBranches {
  constructor(private readonly authority: BranchAuthority) {}

  async list(
    userId: string,
    sessionTenantId: string,
  ): Promise<{ items: LinkableBranch[] }> {
    const others = (await this.authority.memberBranches(userId)).filter(
      (b) => b.tenantId !== sessionTenantId,
    );
    // Bounded by the person's memberships; one ability query per branch.
    const items = await Promise.all(
      others.map(async ({ tenantId, name }) => {
        const ability = await this.authority.abilityIn(userId, tenantId);
        return {
          tenantId,
          name,
          canRead: ability.can('read', 'Product'),
          canCreate: ability.can('create', 'Product'),
          canEdit: ability.can('update', 'Product'),
        };
      }),
    );
    return { items };
  }
}
