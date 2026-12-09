import { Prisma } from '@prisma/client';
import { EntityAlreadyExistsError } from '../../shared/domain/domain-error';

/**
 * customer-credit / T3 (verify N1) — a transaction lost a row-lock race with
 * a concurrent writer (PostgreSQL deadlock victim, SQLSTATE `40P01`, or the
 * Prisma write-conflict `P2034`): nothing was committed and the client can
 * simply retry. Answers 409 `CONCURRENT_UPDATE_CONFLICT` instead of a 500.
 *
 * Same shape as `CustomerHasOpenDebtError`: extends `EntityAlreadyExistsError`
 * so the shared `DomainExceptionFilter` answers 409 with its standard body
 * without a filter change. Also thrown by the POS charge when the draft's
 * customer changed between the unlocked read and the sale row lock.
 */
export const CONCURRENT_UPDATE_CONFLICT = 'CONCURRENT_UPDATE_CONFLICT';

export class ConcurrentLockConflictError extends EntityAlreadyExistsError {
  constructor() {
    super('Lock', CONCURRENT_UPDATE_CONFLICT);
    // `code` is readonly on the base class; narrow it to this error's code.
    Object.assign(this, {
      code: CONCURRENT_UPDATE_CONFLICT,
      message:
        'Otra operación modificó los mismos datos al mismo tiempo; reintenta.',
    });
  }
}

/** PostgreSQL SQLSTATE of a deadlock victim. */
const DEADLOCK_SQLSTATE = '40P01';

/**
 * A deadlock in any Prisma error shape: `P2034`, a raw query's `P2010` with
 * `meta.code === '40P01'` (or only in the message), or an unknown request
 * error saying so. Only Prisma errors are inspected, so an application error
 * whose message mentions «deadlock» is never remapped. Timeouts (`P2028`,
 * `P2024`) are deliberately NOT included.
 */
export function isDeadlockError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2034') return true;
    const metaCode = (error.meta as { code?: unknown } | undefined)?.code;
    return (
      metaCode === DEADLOCK_SQLSTATE ||
      error.message.includes(DEADLOCK_SQLSTATE)
    );
  }
  if (error instanceof Prisma.PrismaClientUnknownRequestError) {
    return (
      error.message.includes(DEADLOCK_SQLSTATE) ||
      /deadlock detected/i.test(error.message)
    );
  }
  return false;
}

/** Runs `work`; a deadlock becomes the retryable 409, anything else passes. */
export async function mapDeadlockToConflict<T>(
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isDeadlockError(error)) throw new ConcurrentLockConflictError();
    throw error;
  }
}
