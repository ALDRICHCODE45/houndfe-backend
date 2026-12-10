import {
  Post,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
  Patch,
  Body,
  Query,
  UseGuards,
  HttpCode,
  Headers,
  HttpException,
  InternalServerErrorException,
  UseInterceptors,
  HttpStatus,
  Req,
  Res,
  UploadedFile,
  UseFilters,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { ChatbotApiService } from '../application/chatbot-api.service';
import { CustomerPetError } from '../../customer-pets/domain/customer-pet-error';
import { CUSTOMER_PET_SCOPES } from '../../customer-pets/domain/customer-pet-scopes';
import { toPetHttpError } from '../../customer-pets/presentation/customer-pet-http-error';
import type { ServiceCredential } from '../domain/service-credential.entity';
import { RequiredScopes } from './decorators/required-scopes.decorator';
import { IdempotencyKey } from './decorators/idempotency-key.decorator';
import { CatalogSearchQueryDto } from './dto/catalog-search.query';
import { EvaluateCartRequestDto } from './dto/evaluate-cart.request';
import { CheckoutContextQueryDto } from './dto/checkout-context.query';
import {
  CustomerPhoneLookupQueryDto,
  CustomerUpsertRequestDto,
} from './dto/customer-upsert.request';
import { ServiceAuthGuard } from './guards/service-auth.guard';
import { RegisterBotSaleRequestDto } from './dto/register-bot-sale.request';
import { AttachReceiptRequestDto } from './dto/attach-receipt.request';
import { DeliveryMetadataRequestDto } from './dto/delivery-metadata.request';
import { CancelBotSaleRequestDto } from './dto/cancel-bot-sale.request';
import { BotAuditInterceptor } from './interceptors/bot-audit.interceptor';
import { ReceiptUploadExceptionFilter } from './filters/receipt-upload-exception.filter';
import { ParseIdempotencyKeyPipe } from './pipes/parse-idempotency-key.pipe';
import { ReceiptUploadService } from '../../receipts/application/receipt-upload.service';
import { ReceiptStatusService } from '../../receipts/application/receipt-status.service';
import { ReceiptReadExceptionFilter } from '../../receipts/presentation/receipt-read-exception.filter';
import { RECEIPT_MAX_BYTES } from '../../receipts/domain/receipt-file';
import { ReceiptUploadError } from '../../receipts/domain/receipt-upload.errors';
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { InvalidArgumentError } from '../../shared/domain/domain-error';

/**
 * S6 privacy correction — the sole unexpected-failure code emitted by the
 * additive checkout-context route. A raw read failure can carry sender
 * phone or saved-address text (driver/ORM message), so this new route maps
 * any non-HTTP error to a fixed, safe 500 envelope instead of echoing it on
 * the wire or into `audit.errorMessage`. Legacy filters/interceptors and
 * every other route keep their existing behavior.
 */
const CHECKOUT_CONTEXT_READ_FAILED = 'CHECKOUT_CONTEXT_READ_FAILED';

/**
 * bot-sale-cancel / T1 (S2; bot contract §4.1) — the cancel's OPTIONAL
 * `X-Idempotency-Key`: absent → no key; otherwise 1–128 printable characters
 * (no control characters, not blank), else 400 INVALID_IDEMPOTENCY_KEY.
 */
function parseOptionalCancelKey(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (
    typeof raw !== 'string' ||
    raw.length < 1 ||
    raw.length > 128 ||
    raw.trim().length === 0 ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(raw)
  ) {
    throw new InvalidArgumentError(
      'INVALID_IDEMPOTENCY_KEY',
      'INVALID_IDEMPOTENCY_KEY',
    );
  }
  return raw;
}

@Controller('chatbot-api')
@UseGuards(ServiceAuthGuard)
@UseInterceptors(BotAuditInterceptor)
@RequiredScopes('catalog:read')
export class ChatbotApiController {
  constructor(
    private readonly chatbotApiService: ChatbotApiService,
    private readonly receiptUploadService: ReceiptUploadService,
    private readonly receiptStatusService: ReceiptStatusService,
  ) {}

  /** branch-location — pickup sucursal card (class scope `catalog:read`). */
  @Get('branch')
  getBranch() {
    return this.chatbotApiService.getBranch();
  }

  @Get('catalog/search')
  searchCatalog(@Query() query: CatalogSearchQueryDto) {
    return this.chatbotApiService.searchCatalog({
      q: query.q,
      limit: query.limit,
    });
  }

  @Get('catalog/:productId/stock')
  checkStock(@Param('productId', ParseUUIDPipe) productId: string) {
    return this.chatbotApiService.checkStock(productId);
  }

  @Post('pricing/evaluate-cart')
  @RequiredScopes('pricing:evaluate')
  evaluateCart(@Body() body: EvaluateCartRequestDto) {
    return this.chatbotApiService.evaluateCart({
      phoneCountryCode: body.phoneCountryCode,
      phone: body.phone,
      items: body.items.map((item) => ({
        productId: item.productId,
        variantId: item.variantId ?? null,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
      })),
    });
  }

  @Get('customers/checkout-context')
  @RequiredScopes('customers:read')
  async getCheckoutContext(@Query() query: CheckoutContextQueryDto) {
    try {
      return await this.chatbotApiService.getCheckoutContext({
        phoneCountryCode: query.phoneCountryCode,
        phone: query.phone,
        limit: query.limit,
        afterAddressId: query.afterAddressId,
      });
    } catch (error) {
      // Expected contract failures (e.g. INVALID_ADDRESS_CURSOR) are already
      // safe HTTP exceptions and must pass through untouched.
      if (error instanceof HttpException) {
        throw error;
      }
      // Unexpected read failure: never surface its message. It can contain the
      // sender phone or saved-address text, and the bot audit interceptor logs
      // `error.message` verbatim. Scoped to this new route only.
      throw new InternalServerErrorException({
        statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
        error: CHECKOUT_CONTEXT_READ_FAILED,
        message: CHECKOUT_CONTEXT_READ_FAILED,
      });
    }
  }

  @Get('customers/by-phone')
  @RequiredScopes('customers:read')
  findCustomerByPhone(
    @Query() query: CustomerPhoneLookupQueryDto,
    @Req() request: { serviceCredential?: ServiceCredential },
  ) {
    // Additive `customer.pets` (contract §7): only for a credential that also
    // holds `pets:read`; every other credential gets the unchanged response.
    const includePets =
      request.serviceCredential?.hasScope(CUSTOMER_PET_SCOPES.read) === true;
    return this.chatbotApiService.findCustomerByPhone(
      {
        phoneCountryCode: query.phoneCountryCode,
        phone: query.phone,
      },
      { includePets },
    );
  }

  @Put('customers/by-phone')
  @RequiredScopes('customers:write')
  upsertCustomerProfile(@Body() body: CustomerUpsertRequestDto) {
    return this.chatbotApiService.upsertCustomerProfile(body);
  }

  // ── Bot Sale Routes ─────────────────────────────────────────────────────────

  @Post('sales')
  @RequiredScopes('sales:create')
  registerBotSale(
    @Body() body: RegisterBotSaleRequestDto,
    // Q3 / WU2 — custom param decorator composes `Headers('x-idempotency-key')`
    // with `ParseIdempotencyKeyPipe`. NestJS's built-in `@Headers(property)`
    // does not accept a pipe second argument (only `@Param` and `@Query` do),
    // so the decorator reads the raw header value and runs it through the
    // pipe BEFORE the service is invoked. Missing / empty / oversized
    // keys are rejected with `INVALID_IDEMPOTENCY_KEY` → 400 via
    // `DomainExceptionFilter`, before any DB read on `saleIdempotency`.
    @IdempotencyKey()
    idempotencyKey: string,
  ) {
    // The service enforces the optional owner ceiling before idempotency.
    return this.chatbotApiService.registerBotSale({
      ...(body.shipping ? { shipping: body.shipping } : {}),
      cashierUserId: body.cashierUserId,
      customerId: body.customerId,
      shippingAddressId: body.shippingAddressId ?? null,
      items: body.items.map((item) => ({
        productId: item.productId,
        variantId: item.variantId ?? null,
        productName: item.productName,
        variantName: item.variantName ?? null,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
      })),
      idempotencyKey,
      // Q2 / WU3 — pass through the optional re-quote guard so the
      // server can compare the bot's pre-computed total against the
      // engine-recomputed total. Undefined when omitted (no comparison).
      expectedTotalCents: body.expectedTotalCents,
    });
  }

  /**
   * Multipart upload (`file` + text fields, required `X-Idempotency-Key` =
   * WhatsApp media id) stored privately. The legacy JSON `mediaUrl` body is
   * still accepted, without idempotency, until the chatbot confirms the
   * migration. Both paths enforce the same sale rules.
   */
  @Post('sales/:saleId/receipts')
  @RequiredScopes('sales:write')
  @UseFilters(ReceiptUploadExceptionFilter)
  @UseInterceptors(
    FileInterceptor('file', {
      // Multer aborts the stream once a part exceeds the limit.
      limits: {
        fileSize: RECEIPT_MAX_BYTES,
        files: 1,
        fields: 8,
        fieldSize: 8 * 1024,
      },
    }),
  )
  async attachReceipt(
    @Param('saleId', ParseUUIDPipe) saleId: string,
    @Req() request: Request,
    // Untyped on purpose: the global ValidationPipe skips plain objects, and
    // each path below validates its own body strictly.
    @Body() body: Record<string, unknown>,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    if (!request.is('multipart/form-data')) {
      const legacy = (await createAppValidationPipe().transform(body, {
        type: 'body',
        metatype: AttachReceiptRequestDto,
      })) as AttachReceiptRequestDto;
      return this.receiptUploadService.attachLegacyUrl({
        saleId,
        mediaUrl: legacy.mediaUrl,
        declaredAmountCents: legacy.declaredAmountCents ?? null,
        declaredDate: legacy.declaredDate
          ? new Date(legacy.declaredDate)
          : null,
        declaredReference: legacy.declaredReference ?? null,
      });
    }

    const idempotencyKey = new ParseIdempotencyKeyPipe().transform(
      request.headers['x-idempotency-key'],
      { type: 'custom' },
    );
    if (!file) {
      throw new ReceiptUploadError(
        'RECEIPT_FILE_REQUIRED',
        'A non-empty receipt file is required in the "file" field',
      );
    }
    return this.receiptUploadService.upload({
      saleId,
      idempotencyKey,
      file: file.buffer,
      fields: { ...body },
    });
  }

  /**
   * Review outcome poll: { status, customerReason? (REJECTED only),
   * sale: { debtCents, paymentStatus } }. Scope `sales:read` (exact match;
   * `sales:write` does not imply it). Missing or foreign → 404.
   */
  @Get('receipts/:receiptId')
  @RequiredScopes('sales:read')
  @UseFilters(ReceiptReadExceptionFilter)
  getReceiptOutcome(@Param('receiptId', ParseUUIDPipe) receiptId: string) {
    return this.receiptStatusService.getForBot(receiptId);
  }

  @Patch('sales/:saleId/delivery')
  @HttpCode(200)
  @RequiredScopes('sales:write')
  async setDeliveryMetadata(
    @Param('saleId', ParseUUIDPipe) saleId: string,
    @Body() body: DeliveryMetadataRequestDto,
  ) {
    await this.chatbotApiService.setDeliveryMetadata({
      saleId,
      carrierName: body.carrierName ?? null,
      trackingRef: body.trackingRef ?? null,
      estimatedDeliveryAt: body.estimatedDeliveryAt
        ? new Date(body.estimatedDeliveryAt)
        : null,
    });
    return {};
  }

  @Get('customers/by-phone/:phone/orders')
  @RequiredScopes('customers:read')
  async getOrderHistoryByPhone(
    @Param('phone') phone: string,
    @Query('phoneCountryCode') phoneCountryCode: string,
    // Optional pet filter (contract §4.1): a malformed uuid is a 400.
    @Query('petId', new ParseUUIDPipe({ optional: true })) petId?: string,
  ) {
    try {
      return await this.chatbotApiService.getOrderHistoryByPhone({
        phoneCountryCode: phoneCountryCode ?? '',
        phone,
        ...(petId !== undefined ? { petId } : {}),
      });
    } catch (error) {
      // Only the contract's pet error is re-shaped (`PET_NOT_FOUND`, 404);
      // everything else keeps the route's previous behavior.
      if (error instanceof CustomerPetError) throw toPetHttpError(error);
      throw error;
    }
  }

  /**
   * POST /chatbot-api/sales/:saleId/cancel — the customer cancels one of
   * their sales through the bot (bot-sale-cancel / T1;
   * docs/chatbot-handoff/sale-cancel-bot-contract.md §4). Requires
   * `sales:write`. `phoneCountryCode` + `phone` scope it to the customer's
   * own sales (S1); the optional `X-Idempotency-Key` (1–128 printable
   * characters, else 400 INVALID_IDEMPOTENCY_KEY) is per credential (S2).
   */
  @Post('sales/:saleId/cancel')
  @HttpCode(HttpStatus.OK)
  @RequiredScopes('sales:write')
  async cancelBotSale(
    @Param('saleId', ParseUUIDPipe) saleId: string,
    @Body() body: CancelBotSaleRequestDto,
    @Headers('x-idempotency-key') rawKey: unknown,
    @Req() request: Request & { serviceCredential?: ServiceCredential },
    @Res({ passthrough: true }) response: Response,
  ) {
    const key = parseOptionalCancelKey(rawKey);
    const credentialId = request.serviceCredential?.id;
    const result = await this.chatbotApiService.cancelBotSale({
      saleId,
      phoneCountryCode: body.phoneCountryCode,
      phone: body.phone,
      reason: body.reason,
      ...(body.cashierUserId !== undefined
        ? { cashierUserId: body.cashierUserId }
        : {}),
      ...(body.refundDestination !== undefined
        ? { refundDestination: body.refundDestination }
        : {}),
      ...(key !== undefined && credentialId
        ? { idempotency: { credentialId, key } }
        : {}),
    });
    // bot-sale-cancel / T2 (S9; contract §4.7) — 202 PENDING_APPROVAL when
    // the branch requires approval (a CANCELLATION request holds it).
    if (result.outcome === 'PENDING_APPROVAL') {
      response.status(HttpStatus.ACCEPTED);
    }
    return result;
  }

  /**
   * Q1 / WU1 — GET /chatbot-api/payment-details — return the active tenant
   * bank account (CLABE / beneficiary / account number) the customer
   * should transfer to. Method-level `@RequiredScopes` overrides the
   * class-level `catalog:read` default (D3 — `ServiceAuthGuard` uses
   * `getAllAndOverride`, so method scopes REPLACE class scopes).
   * Returns 404 NO_ACTIVE_PAYMENT_DETAIL when no active row exists.
   */
  @Get('payment-details')
  @RequiredScopes('payment-details:read')
  getActivePaymentDetail() {
    return this.chatbotApiService.getActivePaymentDetail();
  }
}
