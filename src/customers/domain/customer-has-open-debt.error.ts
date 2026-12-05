import { EntityAlreadyExistsError } from '../../shared/domain/domain-error';

/**
 * audit-fixes D14 / CLIENTES-01 — `DELETE /customers/:id` while the customer
 * still owes money on a CONFIRMED sale (owner: «Bloquear el borrado mientras
 * deba; ofrecer “Archivar”»). Answers 409; the POS offers
 * `POST /customers/:id/archive` instead.
 *
 * Same shape as `CustomerHasActiveBackordersError`: extends
 * `EntityAlreadyExistsError` so the shared `DomainExceptionFilter` answers 409
 * with its standard body (`statusCode`, `error`, `message`, `timestamp`)
 * without a filter change.
 */
export const CUSTOMER_HAS_OPEN_DEBT = 'CUSTOMER_HAS_OPEN_DEBT';

export class CustomerHasOpenDebtError extends EntityAlreadyExistsError {
  constructor() {
    super('Customer', CUSTOMER_HAS_OPEN_DEBT);
    // `code` is readonly on the base class; narrow it to this error's code.
    Object.assign(this, {
      code: CUSTOMER_HAS_OPEN_DEBT,
      message:
        'El cliente tiene deuda pendiente; no se puede eliminar. Archívalo en su lugar.',
    });
  }
}
