/**
 * PosOrderShippingModule — pos-orders-shipping / T2 (S1, S3, S3b, S10).
 *
 * «Pasar a pedido» routes on a POS draft: fulfillment, POS quote (every
 * provider rate), selection and the audited charge adjustment. Composes the
 * sale repository (SalesModule), the bot's packaging / zones / credit config
 * (ShippingQuotesModule, read-only) and the POS provider adapters
 * (ShippingPosQuotesModule). SalesModule itself is unchanged.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { ShippingPosQuotesModule } from '../../shipping/pos-quotes/shipping-pos-quotes.module';
import { ShippingQuotesModule } from '../../shipping/quotes/shipping-quotes.module';
import { SalesModule } from '../sales.module';
import { PosOrderShippingController } from './pos-order-shipping.controller';
import {
  POS_ORDER_CLOCK,
  PosOrderShippingService,
} from './pos-order-shipping.service';
import { POS_ORDER_STORE, PrismaPosOrderStore } from './pos-order.store';

@Module({
  imports: [
    AuthModule,
    SalesModule,
    ShippingQuotesModule,
    ShippingPosQuotesModule,
  ],
  controllers: [PosOrderShippingController],
  providers: [
    PosOrderShippingService,
    { provide: POS_ORDER_STORE, useClass: PrismaPosOrderStore },
    { provide: POS_ORDER_CLOCK, useValue: () => new Date() },
  ],
})
export class PosOrderShippingModule {}
