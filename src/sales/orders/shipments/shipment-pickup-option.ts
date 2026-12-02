/**
 * pos-orders-shipping / T6 (S7; contract §10.6) — reads the order's selected
 * POS option for a sale's shipments (the pickup rules input). Shared by the
 * shipment store (reads, refresh) and the action store (cancel / pickup).
 */
import type { TenantPrismaService } from '../../../shared/prisma/tenant-prisma.service';
import { selectPickupOption, type PickupOption } from './shipment-pickup-rules';

/**
 * Resolves the sale's stored quote options once; the returned function
 * matches a shipment's service (null when it is not the selected option).
 */
export async function loadSalePickupOptions(
  prisma: ReturnType<TenantPrismaService['getClient']>,
  tenantId: string,
  saleId: string,
): Promise<
  (shipment: { carrier: string; service: string }) => PickupOption | null
> {
  const sale = await prisma.sale.findFirst({
    where: { id: saleId, tenantId },
    select: { shippingQuoteRecordId: true, selectedShippingOptionId: true },
  });
  const quote = sale?.shippingQuoteRecordId
    ? await prisma.shippingQuote.findFirst({
        where: {
          id: sale.shippingQuoteRecordId,
          tenantId,
          source: 'POS',
          saleId,
        },
        select: { options: true },
      })
    : null;
  const selectedId = sale?.selectedShippingOptionId ?? null;
  return (shipment) =>
    selectPickupOption(quote?.options ?? null, selectedId, shipment);
}
