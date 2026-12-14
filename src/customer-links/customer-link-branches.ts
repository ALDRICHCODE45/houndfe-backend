/**
 * linked-customers / T1 (S1, S5, doc 76 §3.1, §8) — `GET
 * /customer-links/branches`: the branches the FE may offer in «Copiar a» and
 * the linked-customer actions. Active member branches except the session
 * one, each with the person's CUSTOMER permissions evaluated in THAT branch
 * («permisos por sucursal, nunca roles»). A member branch without any
 * customer permission is still listed (all flags false): linking only needs
 * membership there (doc 76 §5.2, S5).
 */
import { Injectable } from '@nestjs/common';
import { BranchAuthority } from '../product-links/branch-authority';
import type { LinkableBranch } from '../product-links/product-link-branches';

@Injectable()
export class CustomerLinkBranches {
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
          canRead: ability.can('read', 'Customer'),
          canCreate: ability.can('create', 'Customer'),
          canEdit: ability.can('update', 'Customer'),
        };
      }),
    );
    return { items };
  }
}
