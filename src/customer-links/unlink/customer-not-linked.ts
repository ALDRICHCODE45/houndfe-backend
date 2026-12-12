/**
 * linked-customers / T6 (doc 76 §10) — 404 `CUSTOMER_NOT_LINKED`: prefill
 * or unlink of a customer without a real link group (2+ members), or, for
 * prefill, without a member in the requested branch. Same body shape as
 * the products' `PRODUCT_NOT_LINKED` (doc 75).
 */
import { HttpStatus, NotFoundException } from '@nestjs/common';

export const CUSTOMER_NOT_LINKED = 'CUSTOMER_NOT_LINKED';

export function customerNotLinked(): NotFoundException {
  return new NotFoundException({
    statusCode: HttpStatus.NOT_FOUND,
    error: CUSTOMER_NOT_LINKED,
    code: CUSTOMER_NOT_LINKED,
    message: 'The customer is not linked to other branches',
  });
}

/** A group is a link only with 2+ members (doc 76 §1). */
export function isRealCustomerGroup<T extends { members: readonly unknown[] }>(
  membership: T | null,
): membership is T {
  return !!membership && membership.members.length > 1;
}
