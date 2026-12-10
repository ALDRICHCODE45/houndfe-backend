import { HttpException, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type CustomerAddress } from '@prisma/client';
import { createHash } from 'node:crypto';
import {
  BackorderCheckoutError,
  type BackorderCheckoutLine,
} from '../../sales/domain/backorder-checkout.port';
import { SalesService } from '../../sales/sales.service';
import { SaleHoldService } from '../../sales/sale-hold.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { PickupLocationService } from '../../shipping/pickup/application/pickup-location.service';
import { ShippingQuoteVerifier } from '../../shipping/quotes/application/shipping-quote-verifier.service';
import {
  CheckoutRequestDto,
  ExistingCheckoutAddressDto,
  ExistingCheckoutCustomerDto,
  ExistingUpdatedCheckoutAddressDto,
  NewCheckoutAddressDto,
} from '../presentation/dto/checkout.request';
import type {
  CheckoutResponse,
  CheckoutStatusResponse,
} from '../presentation/dto/checkout.response';
import {
  canonicalShipping,
  classifyBotShipping,
  quoteRejection,
} from './bot-shipping';
import { BackorderCheckoutRegistry } from './backorder-checkout.registry';

export const CHECKOUT_OPERATION = 'bot_checkout_create';
const ADDRESS_FIELDS = [
  'label',
  'exteriorNumber',
  'interiorNumber',
  'zipCode',
  'neighborhood',
  'municipality',
  'city',
  'state',
  'visualReferences',
  'carrierPhone',
] as const;
const LOCATION_FIELDS = [
  'street',
  'exteriorNumber',
  'interiorNumber',
  'zipCode',
  'neighborhood',
  'municipality',
  'city',
  'state',
] as const;

/** New-route errors contain codes only, including when the audit interceptor sees them. */
export function checkoutError(statusCode: number, code: string): HttpException {
  return new HttpException(
    { statusCode, error: code, message: code },
    statusCode,
  );
}

/** Full intent hash: unlike legacy sale hashes, display names and all address fields count. */
export function computeCheckoutRequestHash(input: CheckoutRequestDto): string {
  const customer =
    input.customer instanceof ExistingCheckoutCustomerDto
      ? { mode: 'existing', customerId: input.customer.customerId }
      : {
          mode: 'createIfAbsent',
          firstName: input.customer.firstName,
          lastName: input.customer.lastName ?? null,
        };
  const address = !input.deliveryAddress
    ? null
    : input.deliveryAddress instanceof ExistingUpdatedCheckoutAddressDto
      ? {
          mode: 'existingUpdated',
          addressId: input.deliveryAddress.addressId,
          expectedVersion: input.deliveryAddress.expectedVersion,
          address: normalizedAddress(input.deliveryAddress.address),
        }
      : input.deliveryAddress instanceof ExistingCheckoutAddressDto
        ? {
            mode: 'existing',
            addressId: input.deliveryAddress.addressId,
            expectedVersion: input.deliveryAddress.expectedVersion,
          }
        : {
            mode: 'newSaved',
            address: normalizedAddress(input.deliveryAddress.address),
          };
  return createHash('sha256')
    .update(
      JSON.stringify({
        phoneCountryCode: input.phoneCountryCode,
        phone: input.phone,
        customer,
        deliveryAddress: address,
        sale: {
          cashierUserId: input.sale.cashierUserId,
          items: input.sale.items.map((item) => ({
            productId: item.productId,
            variantId: item.variantId ?? null,
            productName: item.productName,
            variantName: item.variantName ?? null,
            quantity: item.quantity,
            unitPriceCents: item.unitPriceCents,
            // restock-backorder / T3: joins the hash ONLY when present, so every
            // request without it hashes byte for byte as before (stored receipts replay).
            ...(item.backorderId ? { backorderId: item.backorderId } : {}),
            // customer-pets / T3: same rule, appended after backorderId.
            ...(item.petId ? { petId: item.petId } : {}),
          })),
          expectedTotalCents: input.sale.expectedTotalCents,
          // Legacy members hash exactly as before T7 (stored receipts replay).
          shipping: canonicalShipping(classifyBotShipping(input.sale.shipping)),
          // bot-sale-cancel / T4: joins the hash ONLY when present.
          ...(input.sale.storeCreditCents !== undefined
            ? { storeCreditCents: input.sale.storeCreditCents }
            : {}),
        },
      }),
    )
    .digest('hex');
}

function normalizedAddress(address: NewCheckoutAddressDto['address']) {
  return {
    street: address.street,
    ...Object.fromEntries(
      ADDRESS_FIELDS.map((field) => [field, address[field] ?? null]),
    ),
  } as { street: string } & Record<
    (typeof ADDRESS_FIELDS)[number],
    string | null
  >;
}

function cachedResponse(value: Prisma.JsonValue | null): CheckoutResponse {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value.status !== 'created' ||
    !value.customer ||
    // Pickup checkouts without a delivery address cache `address: null`.
    !('address' in value) ||
    !value.sale
  ) {
    throw checkoutError(500, 'CHECKOUT_CREATE_FAILED');
  }
  // SAFETY: this tenant-scoped operation writes the complete validated CheckoutResponse
  // atomically with the sale; JsonValue cannot express the response interface.
  return value as unknown as CheckoutResponse;
}

@Injectable()
export class CheckoutService {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly salesService: SalesService,
    private readonly config: ConfigService,
    private readonly quoteVerifier: ShippingQuoteVerifier,
    private readonly pickupLocations: PickupLocationService,
    // pay-in-store-pickup / T1 — live hold next to the cached receipt.
    // Always provided by SalesModule; optional only for partial test graphs.
    @Optional() private readonly holds?: SaleHoldService,
    // restock-backorder / T3 — the backorder module's checkout binding.
    @Optional() private readonly backorders?: BackorderCheckoutRegistry,
  ) {}

  async status(key: string): Promise<CheckoutStatusResponse> {
    const tenantId = this.tenantPrisma.getTenantId();
    const receipt = await this.tenantPrisma
      .getClient()
      .saleIdempotency.findUnique({
        where: {
          tenantId_operation_key: {
            tenantId,
            operation: CHECKOUT_OPERATION,
            key,
          },
        },
      });
    if (!receipt || receipt.status !== 'SUCCEEDED')
      return { status: 'not_observed', checkout: null };
    const checkout = cachedResponse(receipt.responseJson);
    if (!this.holds) return { status: 'succeeded', checkout };
    // `checkout` stays the byte-identical creation receipt; `hold` is the
    // sale's CURRENT pay-in-store hold (null when no intent was declared).
    // payment-reminders / T1 (S5): `paymentDueAt` and `paymentState` are live
    // reads next to it (the bot re-checks them before a payment reminder).
    const live = await this.holds.findBotSaleState(checkout.sale.saleId);
    if (!live) return { status: 'succeeded', checkout, hold: null };
    return {
      status: 'succeeded',
      checkout,
      hold: live.hold,
      paymentDueAt: live.paymentDueAt,
      paymentState: live.paymentState,
    };
  }

  async create(
    input: CheckoutRequestDto,
    key: string,
  ): Promise<CheckoutResponse> {
    const tenantId = this.tenantPrisma.getTenantId();
    const requestHash = computeCheckoutRequestHash(input);
    const identity = { tenantId, operation: CHECKOUT_OPERATION, key };
    const backorderLines: BackorderCheckoutLine[] = input.sale.items.flatMap(
      (item) =>
        item.backorderId
          ? [
              {
                backorderId: item.backorderId,
                productId: item.productId,
                variantId: item.variantId ?? null,
                quantity: item.quantity,
                unitPriceCents: item.unitPriceCents,
              },
            ]
          : [],
    );
    const backorderPort =
      backorderLines.length > 0 ? this.backorders?.get() : undefined;
    try {
      if (backorderLines.length > 0) {
        if (!backorderPort)
          throw checkoutError(503, 'BACKORDER_CHECKOUT_UNAVAILABLE');
        // A replay (or a key conflict) is answered by the transaction below,
        // before anything about the backorders is looked at.
        const known = await this.tenantPrisma
          .getClient()
          .saleIdempotency.findUnique({
            where: { tenantId_operation_key: identity },
            select: { id: true },
          });
        if (!known) {
          // Owner Q6: an expired lot is swapped or the reservation is lost, and
          // that is committed (with `backorder.reservation_lost`) before the
          // checkout transaction, so a refused checkout cannot roll it back.
          const lost = await backorderPort.settleExpiredLots(
            backorderLines.map((line) => line.backorderId),
          );
          if (lost)
            throw new BackorderCheckoutError('BACKORDER_RESERVATION_LOST');
        }
      }
      return await this.tenantPrisma.runInTransaction(async () => {
        const tx = this.tenantPrisma.getClient();
        // Separate namespaces prevent key/phone lock collisions from lock-order inversion.
        const lock = JSON.stringify(['bot_checkout_key', tenantId, key]);
        const acquired = await tx.$queryRaw<Array<{ acquired: boolean }>>`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${lock}, 0)) AS acquired
        `;
        if (!acquired[0]?.acquired)
          throw checkoutError(409, 'IDEMPOTENCY_KEY_IN_FLIGHT');
        const receipt = await tx.saleIdempotency.findUnique({
          where: { tenantId_operation_key: identity },
        });
        if (receipt) {
          if (receipt.requestHash !== requestHash)
            throw checkoutError(409, 'IDEMPOTENCY_KEY_CONFLICT');
          if (receipt.status !== 'SUCCEEDED')
            throw checkoutError(409, 'IDEMPOTENCY_KEY_IN_FLIGHT');
          return cachedResponse(receipt.responseJson);
        }

        const shipping = this.validateShipping(input);
        const botShipping = classifyBotShipping(input.sale.shipping);
        const membership = await tx.tenantMembership.findFirst({
          where: { tenantId, userId: input.sale.cashierUserId },
          select: { id: true },
        });
        if (!membership) throw checkoutError(404, 'CASHIER_NOT_FOUND');

        // All NEW checkout writers serialize the zero-row lookup, even with different keys.
        // Legacy/admin writers are intentionally not given a new uniqueness contract.
        const phoneLock = JSON.stringify([
          'bot_checkout_phone',
          tenantId,
          input.phoneCountryCode,
          input.phone,
        ]);
        await tx.$queryRaw(
          // pg_advisory_xact_lock returns void; cast only its result to a supported scalar.
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${phoneLock}, 0))::text`,
        );
        const where = {
          tenantId,
          phoneCountryCode: input.phoneCountryCode,
          phone: input.phone,
        };
        let matches = await tx.customer.findMany({ where, take: 2 });
        if (matches.length > 1)
          throw checkoutError(409, 'CUSTOMER_PHONE_AMBIGUOUS');
        let customer = matches[0];
        const customerResolution = customer ? 'existing' : 'created';
        if (customer) {
          // Protect the matched row from deletion/phone/profile changes during this order.
          await tx.$queryRaw(
            Prisma.sql`SELECT id FROM customers WHERE id = ${customer.id} AND "tenantId" = ${tenantId} FOR UPDATE`,
          );
          matches = await tx.customer.findMany({ where, take: 2 });
          if (matches.length > 1)
            throw checkoutError(409, 'CUSTOMER_PHONE_AMBIGUOUS');
          customer = matches.find((row) => row.id === customer.id)!;
          if (!customer) throw checkoutError(404, 'CUSTOMER_NOT_FOUND');
        }
        if (input.customer instanceof ExistingCheckoutCustomerDto) {
          if (!customer || customer.id !== input.customer.customerId)
            throw checkoutError(404, 'CUSTOMER_NOT_FOUND');
        } else if (!customer) {
          customer = await tx.customer.create({
            data: {
              tenantId,
              phoneCountryCode: input.phoneCountryCode,
              phone: input.phone,
              firstName: input.customer.firstName,
              lastName: input.customer.lastName ?? null,
            },
          });
        }

        let address: CustomerAddress | null = null;
        let addressResolution: NonNullable<
          CheckoutResponse['address']
        >['resolution'] =
          input.deliveryAddress instanceof ExistingCheckoutAddressDto
            ? 'existing'
            : 'created';
        if (!input.deliveryAddress) {
          // Only a pickup reaches here (the controller requires the address
          // otherwise): the sale carries no delivery address.
        } else if (
          input.deliveryAddress instanceof ExistingCheckoutAddressDto
        ) {
          const addressId = input.deliveryAddress.addressId;
          await tx.$queryRaw(
            Prisma.sql`SELECT id FROM customer_addresses WHERE id = ${addressId} AND "tenantId" = ${tenantId} AND "customerId" = ${customer.id} FOR UPDATE`,
          );
          address = await tx.customerAddress.findUnique({
            where: { id: addressId, tenantId, customerId: customer.id },
          });
          if (!address) throw checkoutError(404, 'SHIPPING_ADDRESS_NOT_FOUND');
          if (
            address.updatedAt.toISOString() !==
            input.deliveryAddress.expectedVersion
          )
            throw checkoutError(409, 'ADDRESS_VERSION_CONFLICT');
          if (
            input.deliveryAddress instanceof ExistingUpdatedCheckoutAddressDto
          ) {
            const corrected = normalizedAddress(input.deliveryAddress.address);
            const storedAddress = address;
            const changed = (['street', ...ADDRESS_FIELDS] as const).some(
              (field) => corrected[field] !== storedAddress[field],
            );
            if (changed) {
              const locationChanged = LOCATION_FIELDS.some(
                (field) => corrected[field] !== storedAddress[field],
              );
              address = await tx.customerAddress.update({
                where: { id: addressId, tenantId, customerId: customer.id },
                data: {
                  ...corrected,
                  ...(locationChanged
                    ? { latitude: null, longitude: null }
                    : {}),
                },
              });
              addressResolution = 'updated';
            }
          }
        } else {
          address = await tx.customerAddress.create({
            data: {
              tenantId,
              customerId: customer.id,
              ...normalizedAddress(input.deliveryAddress.address),
            },
          });
        }
        // shipping-zones / T7 (S8) — the quote must match this tenant, the
        // customer phone, the cart lines and the address being sold to.
        let shippingQuote:
          | { quoteRecordId: string; chargeCents: number }
          | undefined;
        if (botShipping.kind === 'quote') {
          if (!address) throw checkoutError(400, 'INVALID_CHECKOUT_REQUEST');
          const verified = await this.quoteVerifier.verify(
            botShipping.quoteId,
            {
              tenantId,
              customer: {
                phoneCountryCode: input.phoneCountryCode,
                phone: input.phone,
              },
              lines: input.sale.items.map((item) => ({
                productId: item.productId,
                variantId: item.variantId ?? null,
                quantity: item.quantity,
              })),
              destination: {
                zipCode: address.zipCode ?? '',
                state: address.state,
                municipality: address.municipality,
                neighborhood: address.neighborhood,
              },
            },
          );
          const rejection = quoteRejection(verified);
          if (rejection) throw rejection;
          if (verified.status === 'OK') {
            shippingQuote = {
              quoteRecordId: verified.quote.id,
              chargeCents: verified.quote.customerChargeCents,
            };
          }
        }
        const pickup = botShipping.kind === 'pickup';
        const sale = await this.salesService.confirmBotSale({
          cashierUserId: input.sale.cashierUserId,
          customerId: customer.id,
          // A pickup sale never carries an address (it would become routable).
          shippingAddressId: pickup ? null : (address?.id ?? null),
          items: input.sale.items,
          expectedTotalCents: input.sale.expectedTotalCents,
          // bot-sale-cancel / T4 (S11) — store credit applied as a tender.
          ...(input.sale.storeCreditCents !== undefined
            ? { storeCreditCents: input.sale.storeCreditCents }
            : {}),
          // Match the not_found quote even though the customer now has an ID.
          ...(customerResolution === 'created'
            ? { excludeRegisteredOnlyPromotions: true }
            : {}),
          ...(shipping ? { shipping } : {}),
          ...(shippingQuote
            ? { shippingQuote, fulfillmentMode: 'DELIVERY' as const }
            : {}),
          ...(pickup ? { fulfillmentMode: 'PICKUP' as const } : {}),
          ...(backorderPort
            ? {
                backorders: backorderPort.forCheckout({
                  customerId: customer.id,
                  lines: backorderLines,
                  productIds: input.sale.items.map((item) => item.productId),
                }),
              }
            : {}),
        });
        const response: CheckoutResponse = {
          status: 'created',
          customer: {
            resolution: customerResolution,
            customerId: customer.id,
            firstName: customer.firstName,
            lastName: customer.lastName,
          },
          address: address
            ? {
                resolution: addressResolution,
                id: address.id,
                version: address.updatedAt.toISOString(),
              }
            : null,
          sale,
          ...(pickup
            ? { pickupLocation: await this.pickupLocations.resolve(tenantId) }
            : {}),
        };
        // No independently committed IN_FLIGHT and no post-commit success stamp.
        await tx.saleIdempotency.create({
          data: {
            ...identity,
            requestHash,
            status: 'SUCCEEDED',
            saleId: sale.saleId,
            // SAFETY: all CheckoutResponse members are strings/numbers/null/plain objects;
            // sale timestamps are ISO strings, not Date instances or undefined values.
            responseJson: response as unknown as Prisma.InputJsonValue,
          },
        });
        return response;
      });
    } catch (error) {
      if (
        error instanceof BackorderCheckoutError &&
        error.code === 'BACKORDER_RESERVATION_LOST' &&
        backorderPort
      ) {
        // A lot expired between the settlement and the locks: the checkout
        // rolled back, so settle it again outside to commit the loss and its
        // feed item (the sweep is the backstop if this fails too).
        await backorderPort
          .settleExpiredLots(backorderLines.map((line) => line.backorderId))
          .catch(() => null);
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          // PostgreSQL aborted the transaction: this read is deliberately OUTSIDE it.
          const receipt = await this.tenantPrisma
            .getClient()
            .saleIdempotency.findUnique({
              where: { tenantId_operation_key: identity },
            });
          if (receipt) {
            if (receipt.requestHash !== requestHash)
              throw checkoutError(409, 'IDEMPOTENCY_KEY_CONFLICT');
            if (receipt.status === 'SUCCEEDED')
              return cachedResponse(receipt.responseJson);
            throw checkoutError(409, 'IDEMPOTENCY_KEY_IN_FLIGHT');
          }
        }
        if (['P2034', 'P2028', 'P2024'].includes(error.code))
          throw checkoutError(503, 'CHECKOUT_RETRY_REQUIRED');
      }
      throw error;
    }
  }

  /** DEPRECATED legacy `{ chargeCents, approvalId }` path, unchanged. */
  private validateShipping(input: CheckoutRequestDto) {
    const shipping = classifyBotShipping(input.sale.shipping);
    if (shipping.kind !== 'legacy') return undefined;
    const maximum = this.config.get<number>('BOT_SHIPPING_CHARGE_MAX_CENTS');
    if (!Number.isSafeInteger(maximum) || !maximum || maximum <= 0)
      throw checkoutError(422, 'SHIPPING_CHARGE_UNAVAILABLE');
    if (shipping.chargeCents > maximum)
      throw checkoutError(422, 'SHIPPING_CHARGE_EXCEEDS_MAX');
    if (input.sale.expectedTotalCents <= 0)
      throw checkoutError(422, 'SHIPPING_EXPECTED_TOTAL_REQUIRED');
    return {
      chargeCents: shipping.chargeCents,
      approvalId: shipping.approvalId,
      ...(shipping.quoteId !== undefined ? { quoteId: shipping.quoteId } : {}),
    };
  }
}
