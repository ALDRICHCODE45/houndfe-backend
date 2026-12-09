/**
 * pos-orders-shipping / T3 (S4) — the order checks of `POST
 * /sales/drafts/:id/charge` (contract §3.1, §10.5; D2, D7).
 *
 * Runs inside the charge transaction, after the sale row is locked:
 *   - `prepare` (before any price / stock / folio write): a customer is
 *     still assigned (`422 CUSTOMER_REQUIRED_FOR_ORDER`, L11 D4); STORE_PICKUP
 *     needs nothing else and charges no shipping; CARRIER / OWN_ROUTE need a
 *     selection (`422 SHIPPING_SELECTION_REQUIRED`) whose POS quote is not
 *     expired (`409 SHIPPING_QUOTE_EXPIRED`).
 *   - `assertFresh` (after the charge-time recompute and the address
 *     refresh): the quote still matches the draft as it is charged (`409
 *     SHIPPING_QUOTE_STALE {changed}`).
 *
 * The charged shipping is the draft's `shippingChargeCents` (selection plus
 * any audited manager adjustment), backed by the selected POS quote record so
 * the sales CHECKs (charge needs approval XOR quote) hold unchanged.
 */
import { HttpStatus, Injectable } from '@nestjs/common';
import { ProductPackagingService } from '../../shipping/packaging/application/product-packaging.service';
import { ShippingSettingsService } from '../../shipping/packaging/application/shipping-settings.service';
import { buildOrderPackage } from '../../shipping/packaging/domain/order-package';
import type { PosQuotePackage } from '../../shipping/pos-quotes/domain/pos-quote';
import { shippingHttpError } from '../../shipping/shipping-http-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { Sale, SaleDeliveryMethod } from '../domain/sale.entity';
import {
  assertQuoteFresh,
  assertQuoteNotExpired,
  orderCreditLines,
  type PosQuoteBindingRow,
} from './pos-quote-freshness';

export const POS_ORDER_CHARGE_GUARD = Symbol('POS_ORDER_CHARGE_GUARD');

export interface PreparedOrderCharge {
  deliveryMethod: SaleDeliveryMethod;
  fulfillmentMode: 'DELIVERY' | 'PICKUP';
  shippingChargeCents: number;
  /** The selected POS quote record; null for STORE_PICKUP. */
  shippingQuoteRecordId: string | null;
  quote: PosQuoteBindingRow | null;
}

export interface OrderChargeGuard {
  prepare(sale: Sale, now: Date): Promise<PreparedOrderCharge>;
  assertFresh(prepared: PreparedOrderCharge, sale: Sale): Promise<void>;
}

@Injectable()
export class PrismaOrderChargeGuard implements OrderChargeGuard {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly packaging: ProductPackagingService,
    private readonly shippingSettings: ShippingSettingsService,
  ) {}

  async prepare(sale: Sale, now: Date): Promise<PreparedOrderCharge> {
    const deliveryMethod = sale.deliveryMethod;
    if (deliveryMethod === null) {
      throw new Error('prepare() is only for order drafts');
    }
    if (!sale.customerId) {
      throw shippingHttpError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'CUSTOMER_REQUIRED_FOR_ORDER',
        'A customer is required to create an order',
      );
    }
    if (deliveryMethod === 'STORE_PICKUP') {
      return {
        deliveryMethod,
        fulfillmentMode: 'PICKUP',
        shippingChargeCents: 0,
        shippingQuoteRecordId: null,
        quote: null,
      };
    }
    const tenantId = this.tenantPrisma.getTenantId();
    const prisma = this.tenantPrisma.getClient();
    const row = await prisma.sale.findFirst({
      where: { id: sale.id, tenantId },
      select: {
        shippingQuoteRecordId: true,
        selectedShippingOptionId: true,
        shippingChargeCents: true,
      },
    });
    if (!row?.shippingQuoteRecordId || !row.selectedShippingOptionId) {
      throw selectionRequired();
    }
    const quote = await prisma.shippingQuote.findFirst({
      where: {
        id: row.shippingQuoteRecordId,
        tenantId,
        source: 'POS',
        saleId: sale.id,
      },
      select: {
        lines: true,
        destination: true,
        declaredValueCents: true,
        package: true,
        expiresAt: true,
      },
    });
    if (!quote) throw selectionRequired();
    assertQuoteNotExpired(quote, now);
    return {
      deliveryMethod,
      fulfillmentMode: 'DELIVERY',
      shippingChargeCents: row.shippingChargeCents,
      shippingQuoteRecordId: row.shippingQuoteRecordId,
      quote,
    };
  }

  async assertFresh(prepared: PreparedOrderCharge, sale: Sale): Promise<void> {
    if (prepared.quote === null) return;
    const address = sale.shippingAddressSnapshot;
    await assertQuoteFresh(
      prepared.quote,
      {
        lines: orderCreditLines(sale),
        destination: {
          zipCode: address?.zipCode?.trim() ?? '',
          state: address?.state ?? null,
          municipality: address?.municipality ?? null,
          neighborhood: address?.neighborhood ?? null,
        },
      },
      () => this.currentBox(sale),
    );
  }

  private async currentBox(sale: Sale): Promise<PosQuotePackage | null> {
    const scope = this.tenantPrisma.getTenantId();
    try {
      const [items, boxes] = await Promise.all([
        this.packaging.resolvePackageItems(
          scope,
          // bulk-selling / T3 (S8): base units (see boxPackage).
          sale.items.map((item) => ({
            productId: item.productId,
            variantId: item.variantId,
            quantity: item.stockQuantity ?? item.quantity,
          })),
        ),
        this.shippingSettings.listActiveBoxes(scope),
      ]);
      const built = buildOrderPackage(items, boxes);
      return {
        source: 'BOX',
        boxId: built.box.id,
        lengthCm: built.dims.lengthCm,
        widthCm: built.dims.widthCm,
        heightCm: built.dims.heightCm,
        weightGrams: built.totalWeightG,
      };
    } catch {
      return null;
    }
  }
}

function selectionRequired() {
  return shippingHttpError(
    HttpStatus.UNPROCESSABLE_ENTITY,
    'SHIPPING_SELECTION_REQUIRED',
    'Select a shipping option (or the own route) before charging the order',
  );
}
