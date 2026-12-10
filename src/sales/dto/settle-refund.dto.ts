import {
  IsIn,
  IsInt,
  IsISO8601,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import type {
  RefundSettlementMethod,
  SaleRefundMethod,
} from '../domain/sale.repository';

/**
 * rfs-3a — runtime mirror of the domain `SaleRefundMethod` union.
 *
 * `satisfies` keeps every literal checked against the domain type, so this
 * request contract can never speak a tender method the domain does not carry.
 */
export const SALE_REFUND_METHODS = [
  'cash',
  'card_credit',
  'card_debit',
  'transfer',
  'voucher',
  'other',
  'credit',
] as const satisfies readonly SaleRefundMethod[];

/**
 * bot-sale-cancel / T3 (doc 74 §5.6) — what a settlement accepts: the refund
 * tenders plus `bank_transfer` (SPEI to the customer's CLABE). `store_credit`
 * is NOT accepted here (400): the T4 store-credit destination settles itself.
 */
export const REFUND_SETTLEMENT_METHODS = [
  ...SALE_REFUND_METHODS,
  'bank_transfer',
] as const satisfies readonly RefundSettlementMethod[];

/** PostgreSQL/Prisma `Int` ceiling — cents can never exceed 2147483647. */
export const MAX_CENTS = 2147483647;

/** rfs-3a — `settledAt` MUST carry an explicit zone (`Z` or `±HH:MM`): a
 * timezone-less ISO datetime names no instant. */
export const EXPLICIT_TIMEZONE_SUFFIX = /(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * rfs-3a — request contract for one partial refund settlement.
 *
 * `settledAt` stays the client-supplied ISO-8601 string: the DTO performs no
 * date transform, so the application layer owns the `Date` conversion and
 * keeps the client's cash-event instant.
 */
export class SettleRefundDto {
  @IsInt()
  @Min(1)
  @Max(MAX_CENTS)
  amountCents: number;

  @IsIn(REFUND_SETTLEMENT_METHODS)
  method: RefundSettlementMethod;

  // Optional but string-only: unlike `UpdateSalePaymentReferenceDto` (whose
  // `null` clears the value), a settlement gains nothing from `null`, so an
  // explicit null is rejected and the service normalizes absence to `null`.
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsString()
  reference?: string;

  @IsISO8601()
  @Matches(EXPLICIT_TIMEZONE_SUFFIX)
  settledAt: string;

  // Cash-register closing / T4 — optional explicit POS cash-session binding.
  // Only actual settlements may bind: a session-bound `credit` refund is
  // rejected at the service layer because credit is not an actual tender.
  // Omitted keeps the legacy flow and the exact legacy idempotency hash.
  // Only omission is optional; null must not bypass session validation.
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsUUID('all', { message: 'INVALID_CASH_SESSION_ID' })
  cashSessionId?: string;
}
