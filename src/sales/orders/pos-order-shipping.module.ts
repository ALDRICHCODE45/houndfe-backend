/**
 * PosOrderShippingModule — pos-orders-shipping / T2 (S1, S3, S3b, S10).
 *
 * «Pasar a pedido» routes on a POS draft: fulfillment, POS quote (every
 * provider rate), selection and the audited charge adjustment. Composes the
 * sale repository (SalesModule), the bot's packaging / zones / credit config
 * (ShippingQuotesModule, read-only) and the POS provider adapters
 * (ShippingPosQuotesModule). SalesModule itself is unchanged.
 *
 * T4 (S5, S10) — carrier label purchase / reconcile / PDFs: the same
 * provider adapters (`SHIPPING_LABEL_PURCHASERS`, each enforcing the
 * purchase guard) and the receipts' private Spaces adapter, reused through
 * DI under `SHIPMENT_FILE_STORAGE` (no S3 code duplicated).
 */
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthModule } from '../../auth/auth.module';
import { createSpacesClient } from '../../files/infrastructure/spaces-client.factory';
import { SpacesReceiptStorageAdapter } from '../../receipts/infrastructure/spaces-receipt-storage.adapter';
import { ShippingPosQuotesModule } from '../../shipping/pos-quotes/shipping-pos-quotes.module';
import { ShippingQuotesModule } from '../../shipping/quotes/shipping-quotes.module';
import { SalesModule } from '../sales.module';
import { PosOrderShippingController } from './pos-order-shipping.controller';
import {
  POS_ORDER_CLOCK,
  PosOrderShippingService,
} from './pos-order-shipping.service';
import { POS_ORDER_STORE, PrismaPosOrderStore } from './pos-order.store';
import {
  SaleShipmentsController,
  ShipmentsController,
} from './shipments/pos-shipment.controller';
import {
  PosShipmentService,
  SHIPMENT_CLOCK,
  SHIPMENT_FILE_STORAGE,
} from './shipments/pos-shipment.service';
import {
  PrismaShipmentStore,
  SHIPMENT_STORE,
} from './shipments/shipment.store';

@Module({
  imports: [
    AuthModule,
    SalesModule,
    ShippingQuotesModule,
    ShippingPosQuotesModule,
  ],
  controllers: [
    PosOrderShippingController,
    SaleShipmentsController,
    ShipmentsController,
  ],
  providers: [
    PosOrderShippingService,
    { provide: POS_ORDER_STORE, useClass: PrismaPosOrderStore },
    { provide: POS_ORDER_CLOCK, useValue: () => new Date() },
    PosShipmentService,
    { provide: SHIPMENT_STORE, useClass: PrismaShipmentStore },
    { provide: SHIPMENT_CLOCK, useValue: () => new Date() },
    {
      // Same private bucket and adapter as receipts (`putPrivate`), keys
      // under `pos-shipments/<tenantId>/<shipmentId>/`.
      provide: SHIPMENT_FILE_STORAGE,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new SpacesReceiptStorageAdapter(
          createSpacesClient(config),
          config.get<string>('RECEIPTS_SPACES_BUCKET') ||
            config.getOrThrow<string>('SPACES_BUCKET'),
        ),
    },
  ],
})
export class PosOrderShippingModule {}
