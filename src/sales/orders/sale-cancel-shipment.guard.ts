/**
 * pos-orders-shipping / T6 (S7; contract §4.5, §10.5) — the existing sale
 * cancel refuses while the sale has an active carrier label:
 * `409 SHIPMENT_ACTIVE {shipmentId}` («cancela la guía primero»). Active =
 * any shipment status but CANCELLED / FAILED (PURCHASING, PURCHASE_UNKNOWN
 * and CANCEL_REQUESTED included: money may be at the provider). Counter
 * sales and orders without a shipment never match.
 *
 * `SalesService.cancelSale` asks it before its idempotency slot and again
 * under the sale row lock (the label purchase locks the same row, so a
 * concurrent purchase is either seen or refused as SALE_NOT_CONFIRMED).
 */
import { HttpStatus, Injectable } from '@nestjs/common';
import { shippingHttpError } from '../../shipping/shipping-http-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';

export const SALE_CANCEL_SHIPMENT_GUARD = Symbol('SALE_CANCEL_SHIPMENT_GUARD');

export const SHIPMENT_ACTIVE = 'SHIPMENT_ACTIVE';

export interface SaleCancelShipmentGuard {
  /** @throws HttpException 409 SHIPMENT_ACTIVE {shipmentId}. */
  assertNoActiveShipment(saleId: string): Promise<void>;
}

/** True for the guard's refusal (HttpException with code SHIPMENT_ACTIVE). */
export function isShipmentActiveError(error: unknown): boolean {
  const response = (
    error as { getResponse?: () => unknown } | null
  )?.getResponse?.();
  return (
    typeof response === 'object' &&
    response !== null &&
    (response as { code?: unknown }).code === SHIPMENT_ACTIVE
  );
}

@Injectable()
export class PrismaSaleCancelShipmentGuard implements SaleCancelShipmentGuard {
  constructor(private readonly tenantPrisma: TenantPrismaService) {}

  async assertNoActiveShipment(saleId: string): Promise<void> {
    const active = await this.tenantPrisma.getClient().shipment.findFirst({
      where: {
        tenantId: this.tenantPrisma.getTenantId(),
        saleId,
        status: { notIn: ['CANCELLED', 'FAILED'] },
      },
      select: { id: true },
    });
    if (!active) return;
    throw shippingHttpError(
      HttpStatus.CONFLICT,
      SHIPMENT_ACTIVE,
      'The order has an active carrier label: cancel the label first',
      { shipmentId: active.id },
    );
  }
}
