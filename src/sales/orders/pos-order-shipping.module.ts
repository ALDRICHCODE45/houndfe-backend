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
 *
 * T5 (S6) — tracking: `POST /shipments/:id/tracking/refresh`, the public
 * Skydropx webhook `POST /webhooks/skydropx` (HMAC, raw body parser in
 * main.ts) and the 2 h poller, all feeding ONE ingestion service.
 *
 * T6 (S7) — `POST /shipments/:id/cancel` (refund to the provider balance)
 * and `POST /shipments/:id/pickup`, through the same adapters
 * (`SHIPPING_LABEL_MANAGERS`, purchase guard first).
 */
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthModule } from '../../auth/auth.module';
import { createSpacesClient } from '../../files/infrastructure/spaces-client.factory';
import { SpacesReceiptStorageAdapter } from '../../receipts/infrastructure/spaces-receipt-storage.adapter';
import { ShippingPosQuotesModule } from '../../shipping/pos-quotes/shipping-pos-quotes.module';
import { ShippingQuotesModule } from '../../shipping/quotes/shipping-quotes.module';
import { TenantModule } from '../../shared/tenant/tenant.module';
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
import { ShipmentActionsController } from './shipments/actions/shipment-actions.controller';
import {
  SHIPMENT_ACTIONS_CLOCK,
  ShipmentActionsService,
} from './shipments/actions/shipment-actions.service';
import {
  PrismaShipmentActionStore,
  SHIPMENT_ACTION_STORE,
} from './shipments/actions/shipment-actions.store';
import {
  PrismaShipmentStore,
  SHIPMENT_STORE,
} from './shipments/shipment.store';
import {
  ShipmentTrackingController,
  SkydropxWebhookController,
} from './shipments/tracking/shipment-tracking.controller';
import {
  DEFAULT_TRACKING_POLL_OPTIONS,
  ShipmentTrackingScheduler,
  TRACKING_POLL_OPTIONS,
} from './shipments/tracking/shipment-tracking.scheduler';
import { ShipmentTrackingService } from './shipments/tracking/shipment-tracking.service';
import {
  PrismaShipmentTrackingStore,
  SHIPMENT_TRACKING_STORE,
} from './shipments/tracking/shipment-tracking.store';
import {
  readSkydropxWebhookOptions,
  SKYDROPX_WEBHOOK_OPTIONS,
} from './shipments/tracking/skydropx-webhook';

@Module({
  imports: [
    AuthModule,
    SalesModule,
    ShippingQuotesModule,
    ShippingPosQuotesModule,
    TenantModule,
  ],
  controllers: [
    PosOrderShippingController,
    SaleShipmentsController,
    ShipmentsController,
    ShipmentTrackingController,
    SkydropxWebhookController,
    ShipmentActionsController,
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
    // T6 (S7) — label cancel with refund + carrier pickup request.
    ShipmentActionsService,
    { provide: SHIPMENT_ACTION_STORE, useClass: PrismaShipmentActionStore },
    { provide: SHIPMENT_ACTIONS_CLOCK, useValue: () => new Date() },
    // T5 (S6) — tracking: one ingestion service for poll / refresh /
    // webhook, the 2 h poller and the Skydropx webhook settings.
    ShipmentTrackingService,
    { provide: SHIPMENT_TRACKING_STORE, useClass: PrismaShipmentTrackingStore },
    ShipmentTrackingScheduler,
    { provide: TRACKING_POLL_OPTIONS, useValue: DEFAULT_TRACKING_POLL_OPTIONS },
    {
      provide: SKYDROPX_WEBHOOK_OPTIONS,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        readSkydropxWebhookOptions({
          get: (key) => config.get<string>(key),
        }),
    },
  ],
})
export class PosOrderShippingModule {}
