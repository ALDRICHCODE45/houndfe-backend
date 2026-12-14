import { Logger } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import {
  CsvEnum,
  CsvString,
  CsvUuid,
  DateRange,
  MultiValue,
  NumericRange,
} from '../../shared/listing';

export enum ListSalesSortBy {
  confirmedAt = 'confirmedAt',
  totalCents = 'totalCents',
  createdAt = 'createdAt',
  /** Open debt: canceled sales sort as 0 (`Sale.openDebtCents`). */
  debtCents = 'debtCents',
}

export enum ListSalesSortOrder {
  asc = 'asc',
  desc = 'desc',
}

export enum ListSalesStatus {
  DRAFT = 'DRAFT',
  CONFIRMED = 'CONFIRMED',
  CANCELED = 'CANCELED',
  // move-sale / T4 (doc 79 §7) — the origin of a move. Like CANCELED: out
  // of the default list (CONFIRMED only) and of every KPI, listed with its
  // own status only when the filter asks for it.
  MOVED = 'MOVED',
}

export enum ListSalesPaymentStatus {
  PAID = 'PAID',
  PARTIAL = 'PARTIAL',
  CREDIT = 'CREDIT',
}

export enum ListSalesDeliveryStatus {
  PENDING = 'PENDING',
  SHIPPED = 'SHIPPED',
  DELIVERED = 'DELIVERED',
  NOT_APPLICABLE = 'NOT_APPLICABLE',
}

/** pos-orders-shipping / T3 (§10.3) — `ANY` = every order. */
export enum ListSalesDeliveryMethod {
  CARRIER = 'CARRIER',
  OWN_ROUTE = 'OWN_ROUTE',
  STORE_PICKUP = 'STORE_PICKUP',
  ANY = 'ANY',
}

/**
 * pos-orders-shipping / T3–T4 (§10.3) — CARRIER orders by shipment state:
 * `NONE` no active shipment (none, or only cancelled / failed ones);
 * `PURCHASING`, `PURCHASE_UNKNOWN`; `ACTIVE` (PURCHASED … OUT_FOR_DELIVERY,
 * EXCEPTION, RETURNED, CANCEL_REQUESTED); `DELIVERED`; `CANCELLED` (a
 * cancelled shipment and none active). Several values are OR-ed.
 */
export enum ListSalesShipmentStatus {
  NONE = 'NONE',
  PURCHASING = 'PURCHASING',
  PURCHASE_UNKNOWN = 'PURCHASE_UNKNOWN',
  ACTIVE = 'ACTIVE',
  DELIVERED = 'DELIVERED',
  CANCELLED = 'CANCELLED',
}

/**
 * Payment method values valid for the GET /sales paymentMethod filter.
 *
 * NOTE: `CREDIT` is intentionally NOT a member here. CREDIT-only sales have
 * ZERO rows in `sale_payments` — they cannot be matched by a method-equals
 * predicate. To match credit-only sales, use the explicit
 * `paymentMethodIncludeNull=true` flag (which translates to
 * `payments: { none: {} }` in Prisma).
 */
export enum ListSalesPaymentMethod {
  CASH = 'CASH',
  CARD_CREDIT = 'CARD_CREDIT',
  CARD_DEBIT = 'CARD_DEBIT',
  TRANSFER = 'TRANSFER',
  // audit-fixes D31 — «Vales» / «Otro» filters.
  VOUCHER = 'VOUCHER',
  OTHER = 'OTHER',
}

const deprecationLogger = new Logger('ListSalesQueryDto');
const LEGACY_ALIAS_WARN =
  '[DEPRECATION] sales-list query used legacy from/to alias';

const toBoolean = (value: unknown): unknown => {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return value;
};

const coerceOptionalDate = (value: unknown): unknown => {
  if (value === undefined || value === null || value === '') return value;
  return value instanceof Date ? value : new Date(value as string);
};

export class ListSalesQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;

  @IsOptional()
  @IsEnum(ListSalesSortBy)
  sortBy: ListSalesSortBy = ListSalesSortBy.confirmedAt;

  @IsOptional()
  @IsEnum(ListSalesSortOrder)
  sortOrder: ListSalesSortOrder = ListSalesSortOrder.desc;

  @IsOptional()
  @IsString()
  q?: string;

  @IsOptional()
  @CsvEnum(ListSalesStatus, { max: 50, field: 'status' })
  status?: MultiValue<ListSalesStatus>;

  @IsOptional()
  @CsvEnum(ListSalesPaymentStatus, { max: 50, field: 'paymentStatus' })
  paymentStatus?: MultiValue<ListSalesPaymentStatus>;

  @IsOptional()
  @CsvEnum(ListSalesDeliveryStatus, { max: 50, field: 'deliveryStatus' })
  deliveryStatus?: MultiValue<ListSalesDeliveryStatus>;

  @IsOptional()
  @CsvEnum(ListSalesPaymentMethod, { max: 50, field: 'paymentMethod' })
  paymentMethod?: MultiValue<ListSalesPaymentMethod>;

  /** pos-orders-shipping / T3 (§10.3) — repeatable / CSV; `ANY` = orders. */
  @IsOptional()
  @CsvEnum(ListSalesDeliveryMethod, { max: 10, field: 'deliveryMethod' })
  deliveryMethod?: MultiValue<ListSalesDeliveryMethod>;

  /** pos-orders-shipping / T3–T4 (§10.3) — repeatable / CSV, OR-ed. */
  @IsOptional()
  @CsvEnum(ListSalesShipmentStatus, { max: 10, field: 'shipmentStatus' })
  shipmentStatus?: MultiValue<ListSalesShipmentStatus>;

  /**
   * pos-orders-shipping / T3 (§10.3, owner Q2) — `true`: STORE_PICKUP orders
   * still PENDING whose `pickupBy` day is before today's local date in the
   * business timezone. A page filter, like `overdue`.
   */
  @IsOptional()
  @Transform(({ value }) => toBoolean(value))
  @IsBoolean()
  pickupOverdue: boolean = false;

  @IsOptional()
  @CsvString({ max: 200, field: 'folio' })
  folio?: MultiValue<string>;

  @IsOptional()
  @CsvUuid({ max: 200, field: 'cashierUserId' })
  cashierUserId?: MultiValue<string>;

  @IsOptional()
  @CsvUuid({ max: 200, field: 'customerId' })
  customerId?: MultiValue<string>;

  @IsOptional()
  @Transform(({ value }) => toBoolean(value))
  @IsBoolean()
  customerIncludeNull: boolean = false;

  /**
   * customer-pets / T3 (contract §5): the customer card's history of ONE pet —
   * sales with at least one line for it. Needs exactly one `customerId`; a pet
   * that is not of that customer (or unknown) answers `404 PET_NOT_FOUND`.
   */
  @IsOptional()
  @IsUUID()
  petId?: string;

  @IsOptional()
  @Transform(({ value }) => toBoolean(value))
  @IsBoolean()
  paymentMethodIncludeNull: boolean = false;

  /**
   * sales-history-redesign S3 (contract §7): `true` lists only overdue sales
   * (CONFIRMED, open debt > 0, due day — the UTC date of `dueDate` — before
   * today's local date in the business timezone).
   * A page filter: narrows `data`/`pagination`/`filterSummary`, never
   * `summary`/`counts`. `false` or absent = no filter.
   */
  @IsOptional()
  @Transform(({ value }) => toBoolean(value))
  @IsBoolean()
  overdue: boolean = false;

  @IsOptional()
  @Transform(({ value }) => toBoolean(value))
  @IsBoolean()
  dueDateIncludeNull: boolean = false;

  /**
   * reserved-stock / T2 (S7) — `true` lists only deferred sales with a stock
   * shortage («falta stock»). A page filter, like `overdue`.
   */
  @IsOptional()
  @Transform(({ value }) => toBoolean(value))
  @IsBoolean()
  hasStockShortage: boolean = false;

  @IsOptional()
  @NumericRange({ peer: 'totalMax', role: 'min', field: 'total' })
  totalMin?: number;

  @IsOptional()
  @NumericRange({ peer: 'totalMin', role: 'max', field: 'total' })
  totalMax?: number;

  @IsOptional()
  @NumericRange({ peer: 'debtMax', role: 'min', field: 'debt' })
  debtMin?: number;

  @IsOptional()
  @NumericRange({ peer: 'debtMin', role: 'max', field: 'debt' })
  debtMax?: number;

  @IsOptional()
  @Transform(({ value }) => coerceOptionalDate(value))
  @DateRange({ peer: 'confirmedTo', role: 'from', field: 'confirmedAt' })
  confirmedFrom: Date | undefined = undefined;

  @IsOptional()
  @Transform(({ value }) => coerceOptionalDate(value))
  @DateRange({ peer: 'confirmedFrom', role: 'to', field: 'confirmedAt' })
  confirmedTo: Date | undefined = undefined;

  @IsOptional()
  @DateRange({ peer: 'dueDateTo', role: 'from', field: 'dueDate' })
  dueDateFrom?: Date;

  @IsOptional()
  @DateRange({ peer: 'dueDateFrom', role: 'to', field: 'dueDate' })
  dueDateTo?: Date;

  /** @deprecated Use confirmedFrom instead. Will be removed in a future release. */
  @IsOptional()
  @Transform(({ value }) => coerceOptionalDate(value))
  from?: Date;

  /** @deprecated Use confirmedTo instead. Will be removed in a future release. */
  @IsOptional()
  @Transform(({ value }) => coerceOptionalDate(value))
  to?: Date;

  /**
   * Resolve legacy `from`/`to` aliases into the canonical `confirmedFrom`/`confirmedTo`
   * fields. Emits a single deprecation warning per request if legacy fields were used.
   *
   * Must be called AFTER class-validator validation succeeds.
   */
  resolveLegacyAlias(): void {
    const legacyUsed = this.from !== undefined || this.to !== undefined;
    if (legacyUsed) {
      deprecationLogger.warn(LEGACY_ALIAS_WARN);
    }
    if (this.confirmedFrom === undefined && this.from !== undefined) {
      this.confirmedFrom = this.from;
    }
    if (this.confirmedTo === undefined && this.to !== undefined) {
      this.confirmedTo = this.to;
    }

    // Make alias resolution idempotent for defensive reuse in tests/callers.
    this.from = undefined;
    this.to = undefined;
  }
}
