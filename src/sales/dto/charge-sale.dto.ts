import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import {
  MANUAL_PRICE_REASON_MAX,
  MANUAL_PRICE_REASON_MIN,
  ManagerApprovalDto,
  trimReason,
} from './manager-approval.dto';
import { CHARGE_METHODS, type ChargeMethod } from '../domain/tender-method';

export class ChargePaymentEntryDto {
  @IsIn(CHARGE_METHODS)
  method: ChargeMethod;

  @IsInt()
  @Min(0)
  amountCents: number;

  @IsOptional()
  @IsString()
  reference?: string;

  // Custom Payment Methods (custom-payment-methods / WU2) — optional
  // catalog reference. When present, the sales service resolves the
  // row via `IPaymentMethodResolver.resolveActive()` and snapshots
  // `{ paymentMethodId, name, subtitle? }` under `metadataJson.catalog`.
  // When absent, the row carries no `catalog` key and the legacy path
  // (D5) is byte-identical to pre-change behavior.
  @IsOptional()
  @IsUUID('all', { message: 'INVALID_PAYMENT_METHOD_ID' })
  paymentMethodId?: string;

  // linked-customers / T13a (doc 76 §9.7) — `store_credit` only: the
  // sucursal whose balance (of the same, linked, customer) pays this part.
  // Absent or this sucursal = the customer's own balance (unchanged). The
  // service answers 400 STORE_CREDIT_SOURCE_INVALID on another tender and
  // STORE_CREDIT_SOURCE_DUPLICATE for the same other sucursal twice.
  // Only omission is optional: null is a 400, never «no source».
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsString()
  @IsNotEmpty()
  sourceTenantId?: string;
}

/**
 * zero-price-lines / S3 — one line nothing prices, approved to be charged at
 * $0.00: `approval` has the exact shape of the zero-total approval
 * (`{ approverUserId, pin }`, `validate:PriceOverride` + PIN with lockout);
 * `reason` is optional (trimmed, 3–200 chars when sent, like every other
 * approval reason).
 */
export class UnpricedLineApprovalDto {
  @IsUUID('all', { message: 'unpricedLineApprovals.itemId must be a UUID' })
  itemId!: string;

  @IsObject()
  @ValidateNested()
  @Type(() => ManagerApprovalDto)
  approval!: ManagerApprovalDto;

  @IsOptional()
  @Transform(trimReason)
  @IsString()
  @Length(MANUAL_PRICE_REASON_MIN, MANUAL_PRICE_REASON_MAX)
  reason?: string;
}

/** zero-price-lines / S3 — most approvals one charge can carry. */
export const MAX_UNPRICED_LINE_APPROVALS = 100;

export class ChargeSaleDto {
  @IsOptional()
  @IsIn(CHARGE_METHODS)
  method?: ChargeMethod;

  @IsOptional()
  @IsInt()
  @Min(0)
  amountCents?: number;

  // Optional single-payment catalog reference — mirrors the per-entry
  // `paymentMethodId` on the `payments[]` branch. The legacy
  // `method + amountCents` shape continues to work without it.
  @IsOptional()
  @IsUUID('all', { message: 'INVALID_PAYMENT_METHOD_ID' })
  paymentMethodId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => ChargePaymentEntryDto)
  payments?: ChargePaymentEntryDto[];

  @IsOptional()
  @IsISO8601()
  dueDate?: string;

  // Cash-register closing / T4 — optional explicit POS cash-session binding.
  // When present, the charge is a session-bound POS operation: the ledger
  // fences the session before any sale/stock/folio write and records the
  // initial tender + change. Omitted keeps the legacy external flow and the
  // exact legacy idempotency requestHash.
  // Only omission is optional; null must not bypass session validation.
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsUUID('all', { message: 'INVALID_CASH_SESSION_ID' })
  cashSessionId?: string;

  // pos-sale-delivery — POS cashier flag to confirm the sale as
  // `deliveryStatus: 'PENDING'` (route-eligible) instead of inheriting the
  // draft's `'DELIVERED'`. Omitted / `undefined` / `false` reproduce today's
  // behavior; a non-boolean is rejected at the DTO layer with a 400
  // class-validator error. Non-null `shippingAddressId` is required for
  // `true` and is enforced by `Sale.markForDelivery()` (`sale.entity.ts`).
  @IsOptional()
  @IsBoolean()
  delivery?: boolean;

  // audit-fixes D9 / VENTAS-06 — a charge whose total is $0.00 is refused
  // with 422 ZERO_TOTAL_APPROVAL_REQUIRED unless it carries a manager
  // `approval { approverUserId, pin }` (same shape and verification as the
  // manual price approval) plus a `reason` (3–200 chars, trimmed;
  // APPROVAL_REASON_REQUIRED when missing). Ignored when the total is > 0,
  // and (owner decision 2026-12-09) when every line is a $0 line already
  // approved on its own — a gift or an approved `unpricedLineApprovals` line.
  // Neither field participates in the idempotency hash.
  @IsOptional()
  @Transform(trimReason)
  @IsString()
  @Length(MANUAL_PRICE_REASON_MIN, MANUAL_PRICE_REASON_MAX)
  reason?: string;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ManagerApprovalDto)
  approval?: ManagerApprovalDto;

  // zero-price-lines / S3 — per-line approvals for lines nothing prices
  // (otherwise 422 LINE_PRICE_MISSING). One entry per line (`itemId` unique);
  // an entry for a priced or unknown line is 422
  // UNPRICED_LINE_APPROVAL_NOT_APPLICABLE. Not part of the idempotency hash
  // (same rule as `approval` / `reason`).
  // reserved-stock / T2 (S6) — manager approval `{ approverUserId, pin }`
  // (`approve:ReservedStockOverride` + PIN with lockout) to sell units held by
  // deferred sales when the branch policy is ALLOW_WITH_PIN. Read only when
  // the charge is short and deferred-sale holds cover it; ignored otherwise
  // (and always under BLOCK). Not part of the idempotency hash.
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ManagerApprovalDto)
  reservedStockApproval?: ManagerApprovalDto;

  // customer-credit / T1 (S4) — manager approval `{ approverUserId, pin }`
  // (`approve:CreditLimitOverride` + PIN with lockout) for a charge that leaves
  // debt over the customer's credit limit or with overdue debt when the branch
  // policy is ALLOW_WITH_PIN. Read only then; ignored otherwise (and always
  // under BLOCK). Not part of the idempotency hash.
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ManagerApprovalDto)
  creditApproval?: ManagerApprovalDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_UNPRICED_LINE_APPROVALS)
  @ArrayUnique((entry: UnpricedLineApprovalDto) => entry?.itemId, {
    message: 'unpricedLineApprovals.itemId must be unique',
  })
  @ValidateNested({ each: true })
  @Type(() => UnpricedLineApprovalDto)
  unpricedLineApprovals?: UnpricedLineApprovalDto[];
}
