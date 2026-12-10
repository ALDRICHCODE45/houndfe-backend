import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * bot-sale-cancel / S11 follow-up (owner 2026-12-10: «¿Se puede borrar un
 * cliente que tiene saldo a favor? — No, bloquear mientras tenga saldo») —
 * `DELETE /customers/:id` while `storeCreditBalanceCents > 0`. Answers 409
 * with the balance; the POS offers to archive the customer (or to pay the
 * balance out / adjust it to 0) instead.
 *
 * Same body as `CUSTOMER_HAS_OPEN_DEBT` (`statusCode`, `error`, `message`,
 * `timestamp`) plus `balanceCents` at the root and under `details` (the
 * STORE_CREDIT_INSUFFICIENT convention). An `HttpException` because the
 * shared `DomainExceptionFilter` only spreads `details` on 422 business-rule
 * errors and has no 409 mapping for this code; Nest serializes the object
 * response as-is.
 */
export const CUSTOMER_HAS_STORE_CREDIT = 'CUSTOMER_HAS_STORE_CREDIT';

export class CustomerHasStoreCreditError extends HttpException {
  readonly code = CUSTOMER_HAS_STORE_CREDIT;

  constructor(readonly balanceCents: number) {
    super(
      {
        statusCode: HttpStatus.CONFLICT,
        error: CUSTOMER_HAS_STORE_CREDIT,
        message:
          'El cliente tiene saldo a favor; no se puede eliminar. Archívalo en su lugar.',
        timestamp: new Date().toISOString(),
        balanceCents,
        details: { balanceCents },
      },
      HttpStatus.CONFLICT,
    );
  }
}
