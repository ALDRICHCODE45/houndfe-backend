/**
 * linked-customers / T6 (S5, S7, S8, doc 76 §5.3, §8) — «Traer sus datos»:
 * `GET /customers/:id/linked/:tenantId/prefill` returns the linked customer
 * of `:tenantId` field by field so the person picks what to bring into the
 * session customer's form (S7). Writes nothing.
 *
 *   - The session customer must exist in the session branch (archived
 *     included), else the customer-detail 404.
 *   - It must be in a real group (2+ members) with a member in `:tenantId`
 *     (never the session branch itself), else 404 CUSTOMER_NOT_LINKED.
 *   - Membership of an active `:tenantId` with `read:Customer` there, else
 *     403 (S5: without access, only name and branch via GET /linked).
 *   - `fields`: every §6.1 scalar key as `{ value }`; `phone` only with
 *     `read:CustomerPhone` THERE, else `{ redacted: true }`.
 *   - `addresses`: all of them (with id); `pets`: ACTIVE ones (with id).
 *   - Never credit, store credit, isTrusted, archive or sales (S8): the
 *     snapshot does not carry them.
 */
import { ForbiddenException, HttpStatus, Injectable } from '@nestjs/common';
import { BranchAuthority } from '../../product-links/branch-authority';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import {
  LINKED_CUSTOMER_FIELDS,
  LINKED_PHONE_FIELDS,
  type LinkedCustomerField,
} from '../linked-read/linked-customer-fields';
import {
  customerNotLinked,
  isRealCustomerGroup,
} from '../unlink/customer-not-linked';
import {
  CustomerPrefillRepository,
  type PrefillAddress,
  type PrefillPet,
} from './customer-prefill.repository';

export type PrefillField = { value: unknown } | { redacted: true };

export interface CustomerPrefillView {
  fields: Record<LinkedCustomerField, PrefillField>;
  addresses: PrefillAddress[];
  pets: PrefillPet[];
}

@Injectable()
export class CustomerPrefill {
  constructor(
    private readonly repo: CustomerPrefillRepository,
    private readonly authority: BranchAuthority,
  ) {}

  async prefill(
    userId: string,
    sessionTenantId: string,
    customerId: string,
    tenantId: string,
  ): Promise<CustomerPrefillView> {
    if (!(await this.repo.customerExists(sessionTenantId, customerId))) {
      throw new EntityNotFoundError('Customer', customerId);
    }
    const membership = await this.repo.membership(sessionTenantId, customerId);
    const target =
      tenantId !== sessionTenantId && isRealCustomerGroup(membership)
        ? membership.members.find((m) => m.tenantId === tenantId)
        : undefined;
    if (!target) throw customerNotLinked();

    const access = await this.authority.accessIn(userId, tenantId);
    if (access.kind !== 'OK' || !access.ability.can('read', 'Customer')) {
      throw new ForbiddenException({
        statusCode: HttpStatus.FORBIDDEN,
        error: 'Forbidden',
        message: `Bringing linked data needs read:Customer in branch ${tenantId}`,
      });
    }
    const readsPhone = access.ability.can('read', 'CustomerPhone');

    const [snapshot, addresses, pets] = await Promise.all([
      this.repo.snapshot(tenantId, target.customerId),
      this.repo.addresses(tenantId, target.customerId),
      this.repo.pets(tenantId, target.customerId),
    ]);
    // Deleted meanwhile (its member row goes with it).
    if (!snapshot) throw customerNotLinked();

    const fields = {} as Record<LinkedCustomerField, PrefillField>;
    for (const key of LINKED_CUSTOMER_FIELDS) {
      fields[key] =
        LINKED_PHONE_FIELDS.has(key) && !readsPhone
          ? { redacted: true }
          : { value: snapshot.fields[key] };
    }
    return { fields, addresses, pets };
  }
}
