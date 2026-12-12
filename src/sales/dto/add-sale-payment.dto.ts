import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Min,
  Validate,
  ValidateIf,
  ValidateNested,
  ValidationArguments,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import {
  COLLECTION_METHODS,
  type CollectionMethod,
} from '../domain/tender-method';

// audit-fixes D31 — every tender (vales / otro included) can pay a debt;
// bot-sale-cancel / S11 follow-up — plus the fixed `store_credit` («Saldo a
// favor», `POST /sales/:id/payments` only; the handover refuses it).
type CollectionPaymentMethod = CollectionMethod;

@ValidatorConstraint({ name: 'collectionPaymentShape', async: false })
class CollectionPaymentShapeConstraint implements ValidatorConstraintInterface {
  validate(value: unknown, args?: ValidationArguments): boolean {
    const dto = args?.object as AddSalePaymentDto | undefined;
    if (!dto) return false;

    const hasLegacy = dto.method !== undefined || dto.amountCents !== undefined;
    const hasArray = dto.payments !== undefined;

    if (hasLegacy && hasArray) {
      return false;
    }

    if (hasArray) {
      return (dto.payments?.length ?? 0) > 0;
    }

    return dto.method !== undefined && dto.amountCents !== undefined;
  }
}

export class AddSalePaymentEntryDto {
  @IsIn(COLLECTION_METHODS)
  method: CollectionPaymentMethod;

  @IsInt()
  @Min(1)
  amountCents: number;

  @IsOptional()
  @IsString()
  reference?: string;

  // Custom Payment Methods (custom-payment-methods / WU2) — optional
  // catalog reference. Mirrors `ChargePaymentEntryDto.paymentMethodId`;
  // resolution semantics are identical (the sales service looks the
  // row up via `IPaymentMethodResolver.resolveActive()` and snapshots
  // it under `metadataJson.catalog`).
  @IsOptional()
  @IsUUID('all', { message: 'INVALID_PAYMENT_METHOD_ID' })
  paymentMethodId?: string;

  // linked-customers / T13a (doc 76 §9.7) — `store_credit` only: the
  // sucursal whose balance (of the same, linked, customer) pays this part.
  // Absent or this sucursal = the sale customer's own balance. The service
  // answers 400 STORE_CREDIT_SOURCE_INVALID on any other tender (also on
  // the handover and the route stop, which refuse `store_credit` itself).
  // Only omission is optional: null is a 400, never «no source».
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsString()
  @IsNotEmpty()
  sourceTenantId?: string;
}

export class AddSalePaymentDto {
  @Validate(CollectionPaymentShapeConstraint)
  private readonly shapeAndReferenceValidation = true;

  @IsOptional()
  @IsIn(COLLECTION_METHODS)
  method?: CollectionPaymentMethod;

  @IsOptional()
  @IsInt()
  @Min(1)
  amountCents?: number;

  @IsOptional()
  @IsString()
  reference?: string;

  // Optional single-payment catalog reference — mirrors the per-entry
  // `paymentMethodId` on the `payments[]` branch.
  @IsOptional()
  @IsUUID('all', { message: 'INVALID_PAYMENT_METHOD_ID' })
  paymentMethodId?: string;

  // linked-customers / T13a — the single-payment form of
  // `payments[].sourceTenantId`.
  // Only omission is optional: null is a 400, never «no source».
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsString()
  @IsNotEmpty()
  sourceTenantId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => AddSalePaymentEntryDto)
  payments?: AddSalePaymentEntryDto[];

  // Cash-register closing / T4 — optional explicit POS cash-session binding.
  // When present the collection is a session-bound POS operation; the
  // reviewer/bot auth mode is rejected and the session is fenced before any
  // payment write. Omitted keeps the legacy external flow and the exact
  // legacy idempotency requestHash.
  // Only omission is optional; null must not bypass session validation.
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsUUID('all', { message: 'INVALID_CASH_SESSION_ID' })
  cashSessionId?: string;
}
