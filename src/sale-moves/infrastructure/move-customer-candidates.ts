/**
 * move-sale / T1 (doc 79 §3) — customer candidates of the target for a sale
 * whose customer is not linked there: exactly the duplicate-check rule of
 * linked-customers (doc 76 §5.1, src/customer-links/duplicates/
 * duplicate-check.service.ts) run for the sale's customer from the origin
 * branch, keeping the target's matches. Same phone / email keys, same
 * exclusions (archived, already linked, decided DISTINCT), same per-branch
 * access (no read:Customer there → name and branch only), `linkable` and a
 * `matchToken` sealed for (person, origin, target) that the phase-2 move
 * accepts with LINK_EXISTING. Read-only.
 */
import { Injectable } from '@nestjs/common';
import { DuplicateCheck } from '../../customer-links/duplicates/duplicate-check.service';
import type { MoveCustomerCandidate } from '../domain/move-preview';

export interface MoveCustomerContact {
  id: string;
  phoneCountryCode: string | null;
  phone: string | null;
  email: string | null;
}

@Injectable()
export class MoveCustomerCandidates {
  constructor(private readonly duplicates: DuplicateCheck) {}

  async find(
    userId: string,
    originTenantId: string,
    customer: MoveCustomerContact,
    targetTenantId: string,
  ): Promise<MoveCustomerCandidate[]> {
    // Only the target, before the 20-match cap (verify M4).
    const { matches } = await this.duplicates.check(
      userId,
      originTenantId,
      {
        customerId: customer.id,
        phoneCountryCode: customer.phoneCountryCode,
        phone: customer.phone,
        email: customer.email,
      },
      { onlyTenantId: targetTenantId },
    );
    return matches
      .filter((m) => m.tenantId === targetTenantId)
      .map((m) => ({
        customerId: m.customerId,
        customerName: m.customerName,
        branchName: m.branchName,
        matchedBy: m.matchedBy,
        access: m.access,
        linkable: m.linkable,
        ...(m.linkReason ? { linkReason: m.linkReason } : {}),
        decision: m.decision,
        matchToken: m.matchToken,
      }));
  }
}
