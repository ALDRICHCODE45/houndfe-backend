import {
  Body,
  Controller,
  Get,
  Headers,
  HttpException,
  Post,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  CheckoutService,
  checkoutError,
} from '../application/checkout.service';
import {
  BusinessRuleViolationError,
  DomainError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import { BackorderCheckoutError } from '../../sales/domain/backorder-checkout.port';
import { CustomerPetError } from '../../customer-pets/domain/customer-pet-error';
import { RequiredScopes } from './decorators/required-scopes.decorator';
import {
  CheckoutRequestDto,
  ExistingCheckoutAddressDto,
} from './dto/checkout.request';
import { PickupBotSaleShippingDto } from './dto/register-bot-sale.request';
import { ParseIdempotencyKeyPipe } from './pipes/parse-idempotency-key.pipe';
import { ServiceAuthGuard } from './guards/service-auth.guard';
import { BotAuditInterceptor } from './interceptors/bot-audit.interceptor';

const CONFLICTS = new Set([
  'CUSTOMER_PHONE_AMBIGUOUS',
  'ADDRESS_VERSION_CONFLICT',
  'IDEMPOTENCY_KEY_CONFLICT',
  'IDEMPOTENCY_KEY_IN_FLIGHT',
  'PRICE_OUT_OF_DATE',
  'PROMO_RE_QUOTE',
  'STOCK_INSUFFICIENT_AT_CONFIRM',
  'SHIPPING_APPROVAL_ALREADY_USED',
  'PROMO_CAPACITY_RE_QUOTE',
  'PROMOTION_CAPACITY_EXCEEDED',
  'PROMOTION_CAPACITY_CLAIM_MISMATCH',
  // shipping-zones / T7 (S8)
  'SHIPPING_QUOTE_EXPIRED',
  'SHIPPING_QUOTE_MISMATCH',
  'SHIPPING_QUOTE_ALREADY_USED',
]);
const MISSING = new Set([
  'CUSTOMER_NOT_FOUND',
  'SHIPPING_ADDRESS_NOT_FOUND',
  'CASHIER_NOT_FOUND',
  'SELLER_NOT_FOUND',
  'SHIPPING_QUOTE_NOT_FOUND',
]);
const MISMATCH_PARTS = new Set(['CUSTOMER', 'LINES', 'DESTINATION']);
/** bot-sale-cancel / T4 — the detail member kept on each store credit code. */
const STORE_CREDIT_DETAIL: Readonly<Record<string, string>> = {
  STORE_CREDIT_INSUFFICIENT: 'availableCents',
  STORE_CREDIT_EXCEEDS_TOTAL: 'totalCents',
};

/** New boundary only: never persist or return raw driver/domain message/details. */
function safeError(error: unknown): HttpException {
  // restock-backorder / T3: contract §7 codes with their small detail member.
  if (error instanceof BackorderCheckoutError) {
    return new HttpException(
      {
        statusCode: error.status,
        error: error.code,
        message: error.code,
        ...error.details,
      },
      error.status,
    );
  }
  // customer-pets / T3 (contract §8): PET_NOT_FOUND 404, PET_CUSTOMER_MISMATCH /
  // PET_ARCHIVED 422, code-only like every checkout error.
  if (error instanceof CustomerPetError) {
    return checkoutError(error.status, error.code);
  }
  // bot-sale-cancel / T4 (bot contract §8.2): the store credit refusals keep
  // their one numeric detail (root + `details`, like every T3/T4 detail).
  if (
    error instanceof BusinessRuleViolationError &&
    STORE_CREDIT_DETAIL[error.code] !== undefined
  ) {
    const key = STORE_CREDIT_DETAIL[error.code];
    const value = error.details?.[key];
    return new HttpException(
      {
        statusCode: 422,
        error: error.code,
        message: error.code,
        ...(typeof value === 'number'
          ? { [key]: value, details: { [key]: value } }
          : {}),
      },
      422,
    );
  }
  if (error instanceof DomainError && /^[A-Z][A-Z_]{1,79}$/.test(error.code)) {
    const status = CONFLICTS.has(error.code)
      ? 409
      : MISSING.has(error.code)
        ? 404
        : error instanceof InvalidArgumentError
          ? 400
          : 422;
    return checkoutError(status, error.code);
  }
  if (error instanceof HttpException) {
    const payload = error.getResponse();
    if (
      typeof payload === 'object' &&
      payload !== null &&
      'error' in payload &&
      'message' in payload &&
      payload.error === payload.message &&
      typeof payload.error === 'string' &&
      /^[A-Z][A-Z_]{1,79}$/.test(payload.error)
    ) {
      // The only detail kept: which quote binding parts mismatched.
      const mismatches =
        'mismatches' in payload && Array.isArray(payload.mismatches)
          ? payload.mismatches.filter(
              (part): part is string =>
                typeof part === 'string' && MISMATCH_PARTS.has(part),
            )
          : [];
      if (payload.error === 'SHIPPING_QUOTE_MISMATCH' && mismatches.length) {
        return new HttpException(
          {
            statusCode: error.getStatus(),
            error: payload.error,
            message: payload.error,
            mismatches,
          },
          error.getStatus(),
        );
      }
      return checkoutError(error.getStatus(), payload.error);
    }
  }
  return checkoutError(500, 'CHECKOUT_CREATE_FAILED');
}

function parseRequest(value: unknown): CheckoutRequestDto {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw checkoutError(400, 'INVALID_CHECKOUT_REQUEST');
  let dto: CheckoutRequestDto;
  try {
    dto = plainToInstance(CheckoutRequestDto, value);
    if (
      validateSync(dto, {
        whitelist: true,
        forbidNonWhitelisted: true,
        forbidUnknownValues: true,
      }).length
    )
      throw new Error('invalid');
    if (
      dto.sale.items.some(
        (item) =>
          !Number.isSafeInteger(item.quantity) ||
          !Number.isSafeInteger(item.unitPriceCents) ||
          item.unitPriceCents > 2_147_483_647,
      )
    )
      throw new Error('invalid');
    // restock-backorder / T3: a backorder is confirmed by one line only.
    const backorderIds = dto.sale.items.flatMap((item) =>
      item.backorderId ? [item.backorderId.toLowerCase()] : [],
    );
    if (new Set(backorderIds).size !== backorderIds.length)
      throw new Error('invalid');
    // customer-pets / T3: the sale merges lines of one product/variant into a
    // single line, which has ONE pet, so such lines must agree on it (a
    // backorder line stays a line of its own).
    const petOfLine = new Map<string, string | null>();
    for (const item of dto.sale.items) {
      if (item.backorderId) continue;
      const line = `${item.productId.toLowerCase()}|${item.variantId?.toLowerCase() ?? ''}`;
      const pet = item.petId?.toLowerCase() ?? null;
      if (petOfLine.has(line) && petOfLine.get(line) !== pet)
        throw new Error('invalid');
      petOfLine.set(line, pet);
    }
    // The delivery address may be omitted only for store pickup.
    if (
      !dto.deliveryAddress &&
      !(dto.sale.shipping instanceof PickupBotSaleShippingDto)
    )
      throw new Error('invalid');
    if (
      dto.deliveryAddress instanceof ExistingCheckoutAddressDto &&
      new Date(dto.deliveryAddress.expectedVersion).toISOString() !==
        dto.deliveryAddress.expectedVersion
    )
      throw new Error('invalid');
  } catch {
    throw checkoutError(400, 'INVALID_CHECKOUT_REQUEST');
  }
  return dto;
}

@Controller('chatbot-api/checkouts')
@UseGuards(ServiceAuthGuard)
@UseInterceptors(BotAuditInterceptor)
@RequiredScopes('customers:write', 'sales:create')
export class CheckoutController {
  constructor(private readonly checkout: CheckoutService) {}

  @Post()
  async create(
    @Body() body: unknown,
    @Headers('x-idempotency-key') rawKey: unknown,
  ) {
    try {
      const key = new ParseIdempotencyKeyPipe().transform(rawKey, {
        type: 'custom',
      });
      return await this.checkout.create(parseRequest(body), key);
    } catch (error) {
      throw safeError(error);
    }
  }

  @Get('status')
  async status(@Headers('x-idempotency-key') rawKey: unknown) {
    try {
      const key = new ParseIdempotencyKeyPipe().transform(rawKey, {
        type: 'custom',
      });
      return await this.checkout.status(key);
    } catch (error) {
      throw safeError(error);
    }
  }
}
