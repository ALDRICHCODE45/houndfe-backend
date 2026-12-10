/**
 * bot-sale-cancel / T3 (S10; bot contract §4.3, doc 74 §5.1, §5.3, §5.5) —
 * where a refund goes, chosen by the customer (bot cancel) or by staff (POS
 * cancel, PATCH …/destination):
 *
 *   BANK_TRANSFER  a CLABE (18 digits, 3-7-1 check digit → else 422
 *                  CLABE_INVALID) and the holder name (2–120 after trimming,
 *                  enforced by the request DTOs); the bank name is derived
 *                  from the CLABE prefix at read time.
 *   STORE_CREDIT   saldo a favor — T4 (S11): no other field; the refund is
 *                  settled at once into the customer's store credit (an
 *                  automatic `store_credit` settlement + a REFUND_CREDIT
 *                  movement), so it never stays pending.
 *
 * The CLABE is private data: it is stored as entered (the repo has no
 * field-encryption helper) and every read goes through `maskDestination`
 * (`clabeLast4`); only POST /sales/refunds/:id/bank-details/reveal returns
 * it. History rows carry `historyDestination` (type + last four digits).
 */
import { BusinessRuleViolationError } from '../../shared/domain/domain-error';
import { bankNameOfClabe, isValidClabe } from './clabe';

export type RefundDestinationType = 'BANK_TRANSFER' | 'STORE_CREDIT';

/** What a request sends (DTO-validated shape). */
export interface RefundDestinationInput {
  type: RefundDestinationType;
  clabe?: string;
  holderName?: string;
}

/** A stored BANK_TRANSFER destination (T3). */
export interface StoredBankDestination {
  type: 'BANK_TRANSFER';
  clabe: string;
  holderName: string;
}

/** bot-sale-cancel / T4 (S11) — a stored STORE_CREDIT destination. */
export interface StoredStoreCreditDestination {
  type: 'STORE_CREDIT';
}

export type StoredRefundDestination =
  | StoredBankDestination
  | StoredStoreCreditDestination;

export type MaskedRefundDestination =
  | {
      type: 'BANK_TRANSFER';
      holderName: string | null;
      bankName: string | null;
      clabeLast4: string;
    }
  | { type: 'STORE_CREDIT' };

/** The destination columns of a refund or a CANCELLATION request. */
export interface DestinationColumns {
  type: RefundDestinationType | null;
  clabe: string | null;
  holderName: string | null;
}

/**
 * Validates a requested destination: a bad CLABE → 422 CLABE_INVALID.
 * Returns the normalized destination to store (holder trimmed). T4:
 * STORE_CREDIT is accepted (the callers check that there is a customer).
 */
export function normalizeRefundDestination(
  input: RefundDestinationInput,
): StoredRefundDestination {
  if (input.type === 'STORE_CREDIT') return { type: 'STORE_CREDIT' };
  const clabe = input.clabe ?? '';
  if (!isValidClabe(clabe)) {
    throw new BusinessRuleViolationError('CLABE_INVALID', 'CLABE_INVALID');
  }
  return {
    type: 'BANK_TRANSFER',
    clabe,
    holderName: (input.holderName ?? '').trim(),
  };
}

/** The columns of a stored destination (or none). */
export function destinationColumns(
  destination: StoredRefundDestination | null,
): DestinationColumns {
  if (!destination) return { type: null, clabe: null, holderName: null };
  if (destination.type === 'STORE_CREDIT') {
    return { type: 'STORE_CREDIT', clabe: null, holderName: null };
  }
  return {
    type: destination.type,
    clabe: destination.clabe,
    holderName: destination.holderName,
  };
}

/** The stored destination of a row's columns (null = none). */
export function storedDestinationOf(
  columns: DestinationColumns,
): StoredRefundDestination | null {
  if (columns.type === 'STORE_CREDIT') return { type: 'STORE_CREDIT' };
  if (
    columns.type === 'BANK_TRANSFER' &&
    columns.clabe !== null &&
    columns.holderName !== null
  ) {
    return {
      type: 'BANK_TRANSFER',
      clabe: columns.clabe,
      holderName: columns.holderName,
    };
  }
  return null;
}

/** The masked destination of every read (never the full CLABE). */
export function maskDestination(
  columns: DestinationColumns,
): MaskedRefundDestination | null {
  if (columns.type === 'STORE_CREDIT') return { type: 'STORE_CREDIT' };
  if (columns.type !== 'BANK_TRANSFER' || !columns.clabe) return null;
  return {
    type: 'BANK_TRANSFER',
    holderName: columns.holderName,
    bankName: bankNameOfClabe(columns.clabe),
    clabeLast4: columns.clabe.slice(-4),
  };
}

/** The destination in a history snapshot: type + last four digits. */
export function historyDestination(
  columns: DestinationColumns,
): { type: RefundDestinationType; clabeLast4?: string } | null {
  if (columns.type === 'STORE_CREDIT') return { type: 'STORE_CREDIT' };
  if (columns.type !== 'BANK_TRANSFER' || !columns.clabe) return null;
  return { type: 'BANK_TRANSFER', clabeLast4: columns.clabe.slice(-4) };
}
