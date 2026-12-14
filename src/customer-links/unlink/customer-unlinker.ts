/**
 * linked-customers / T6 (S5, doc 76 §5.5; doc 75 §6.4) — `DELETE
 * /customers/:id/link`: take the customer out of its group. update:Customer
 * only in the session branch (the route's guard): the other members stay
 * linked among themselves and nothing of theirs is written.
 *
 * The customer must be of the session branch (404 like `GET
 * /customers/:id`) and in a real group (2+ members), else 404
 * CUSTOMER_NOT_LINKED. In ONE transaction, under the customer lock and then
 * the group lock: the UNLINK audit row, the member row, and the group itself
 * when ≤ 1 member is left. No customer field is touched.
 */
import { Injectable } from '@nestjs/common';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import { customerNotLinked, isRealCustomerGroup } from './customer-not-linked';
import { CustomerUnlinkStore } from './customer-unlink.store';

@Injectable()
export class CustomerUnlinker {
  constructor(private readonly store: CustomerUnlinkStore) {}

  async unlink(
    actorId: string,
    sessionTenantId: string,
    customerId: string,
  ): Promise<void> {
    if (!(await this.store.customerExists(sessionTenantId, customerId))) {
      throw new EntityNotFoundError('Customer', customerId);
    }
    const ref = { tenantId: sessionTenantId, customerId };
    await this.store.transaction(async (tx) => {
      await this.store.lockCustomer(tx, ref);
      const membership = await this.store.lockedMembership(tx, ref);
      if (!isRealCustomerGroup(membership)) throw customerNotLinked();
      await this.store.recordUnlink(tx, {
        groupId: membership.groupId,
        actorId,
        tenantId: sessionTenantId,
        customerId,
      });
      await this.store.removeMember(tx, membership.groupId, ref);
    });
  }
}
