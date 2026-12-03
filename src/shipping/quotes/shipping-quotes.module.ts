/**
 * ShippingQuotesModule — shipping-zones / T3 (S6-S9).
 *
 * Carrier registry, quote persistence and the checkout verifier. It re-exports
 * the packaging services and the zone port the bot quote flow
 * (`chatbot-api/application/shipping-quote.service.ts`) composes with the
 * sale repricing. Contract: docs/shipping-quotes.md.
 *
 * shipping-support-policy / T1 — also provides the support policy service
 * (`ShippingSupportPolicyService`) both quote paths price the credit with;
 * its routes live in `ShippingSupportModule`.
 */
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DeliveryZonesModule } from '../../delivery-zones/delivery-zones.module';
import { DatabaseModule } from '../../shared/prisma/prisma.module';
import { ShippingPackagingModule } from '../packaging/shipping-packaging.module';
import { ShippingQuoteVerifier } from './application/shipping-quote-verifier.service';
import { SHIPPING_CARRIERS } from './domain/shipping-carrier.port';
import { SHIPPING_QUOTE_REPOSITORY } from './domain/shipping-quote.repository';
import { PrismaShippingQuoteRepository } from './infrastructure/prisma-shipping-quote.repository';
import { buildShippingCarriers } from './infrastructure/shipping-carrier.registry';
import { EnviosPerrosShippingCarrier } from './infrastructure/envios-perros-shipping-carrier';
import { EnviosPerrosClient } from '../providers/infrastructure/envios-perros/envios-perros.client';
import { readEnviosPerrosConfig } from '../providers/infrastructure/envios-perros/envios-perros.config';
import { readSkydropxConfig } from './infrastructure/skydropx/skydropx.config';
import { ShippingSupportPolicyService } from '../support/application/shipping-support-policy.service';
import {
  readShippingQuotesConfig,
  SHIPPING_QUOTES_CONFIG,
  type ShippingQuotesConfig,
} from './shipping-quotes.config';

/**
 * pos-orders-shipping / T6 (owner Q7) — Envíos Perros in the bot's cheapest
 * when ENVIOS_PERROS_API_TOKEN exists (https base URL), with its own client
 * (separate from the POS one) and the production READ guard (NODE_ENV +
 * SHIPPING_ALLOW_PRODUCTION_READS, contract §11.6).
 */
export function buildEnviosPerrosCarrier(
  env: ConfigService,
): EnviosPerrosShippingCarrier | null {
  const config = readEnviosPerrosConfig(env);
  if (!config) return null;
  return new EnviosPerrosShippingCarrier(
    new EnviosPerrosClient(config),
    config.baseUrl,
    {
      nodeEnv: env.get<string>('NODE_ENV') ?? null,
      allowProductionReads:
        env.get<string>('SHIPPING_ALLOW_PRODUCTION_READS') ?? null,
    },
  );
}

@Module({
  imports: [DatabaseModule, ShippingPackagingModule, DeliveryZonesModule],
  providers: [
    {
      provide: SHIPPING_QUOTES_CONFIG,
      inject: [ConfigService],
      useFactory: readShippingQuotesConfig,
    },
    {
      provide: SHIPPING_CARRIERS,
      inject: [SHIPPING_QUOTES_CONFIG, ConfigService],
      useFactory: (config: ShippingQuotesConfig, env: ConfigService) =>
        buildShippingCarriers(
          config,
          readSkydropxConfig(env, config.carrierTimeoutMs),
          buildEnviosPerrosCarrier(env),
        ),
    },
    {
      provide: SHIPPING_QUOTE_REPOSITORY,
      useClass: PrismaShippingQuoteRepository,
    },
    ShippingQuoteVerifier,
    ShippingSupportPolicyService,
  ],
  exports: [
    SHIPPING_QUOTES_CONFIG,
    SHIPPING_CARRIERS,
    SHIPPING_QUOTE_REPOSITORY,
    ShippingQuoteVerifier,
    ShippingSupportPolicyService,
    ShippingPackagingModule,
    DeliveryZonesModule,
  ],
})
export class ShippingQuotesModule {}
