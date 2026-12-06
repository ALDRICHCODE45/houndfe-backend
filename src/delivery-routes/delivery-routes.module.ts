/**
 * MODULE: DeliveryRoutesModule — delivery-routes / WU2.
 *
 * Wires the bounded context:
 *   - Controller + service
 *   - `DELIVERY_ROUTE_REPOSITORY` → `PrismaDeliveryRouteRepository`
 *   - `ROUTE_OPTIMIZER` → `ManualRouteOptimizer` (identity for MVP)
 *   - `SubjectInstanceResolverRegistry.register('DeliveryRoute', ...)`
 *     so the `PermissionsGuard` can evaluate the
 *     `{ driverUserId: userId }` condition (design ADR-5). The
 *     registry is a module-scoped static map; we register the resolver
 *     at module construction (NestJS calls providers' factory functions
 *     at boot, so the map is populated before any request hits the
 *     guard).
 *
 * Imports:
 *   - `AuthModule` — `JwtAuthGuard`, `TenantContextGuard`,
 *     `PermissionsGuard`, `@CurrentUser`, `@RequirePermissions`,
 *     `CaslAbilityFactory`.
 *   - `SalesModule` — exposes the `SALE_REPOSITORY` Symbol token that
 *     `DeliveryRoutesService` consumes for the Sale mirror flip inside
 *     the check-in transaction.
 *
 * Outbox/Inngest/email wiring arrives in WU3 (own module). WU2 keeps
 * the registry slot empty so the `DeliveryRoute` resolver is the only
 * addition at the auth boundary.
 */
import {
  Inject,
  Injectable,
  Module,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { SalesModule } from '../sales/sales.module';
import { OutboxModule } from '../shared/outbox/outbox.module';
import { DriverCashModule } from '../driver-cash/driver-cash.module';
import { DeliveryRoutesController } from './presentation/delivery-routes.controller';
import { EligibleSalesController } from './presentation/eligible-sales.controller';
import { EligibleSalesService } from './application/eligible-sales.service';
import { ELIGIBLE_SALES_READER } from './application/eligible-sales-reader.port';
import { PrismaEligibleSalesReader } from './infrastructure/eligible-sales-prisma.reader';
import { DeliveryRoutesService } from './application/delivery-routes.service';
import { DeliveryStopPaymentsService } from './application/delivery-stop-payments.service';
import { DeliveryStopPaymentsController } from './presentation/delivery-stop-payments.controller';
import { PrismaDeliveryRouteRepository } from './infrastructure/prisma-delivery-route.repository';
import { ManualRouteOptimizer } from './infrastructure/manual-route-optimizer';
import { PrismaSaleCustomerEmailRepository } from './infrastructure/prisma-sale-customer-email.repository';
import { PrismaSaleDeliverySummaryRepository } from './infrastructure/prisma-sale-delivery-summary.repository';
import { PrismaSaleDeliveryStopProvenanceRepository } from './infrastructure/prisma-sale-delivery-stop-provenance.repository';
import { DELIVERY_ROUTE_REPOSITORY } from './domain/delivery-route.repository';
import { ROUTE_OPTIMIZER } from './domain/ports/route-optimizer.port';
import { SALE_CUSTOMER_EMAIL_LOOKUP } from './domain/ports/sale-customer-email.port';
import { SALE_DELIVERY_SUMMARY_READER } from './domain/ports/sale-delivery-summary.port';
import { SALE_DELIVERY_STOP_PROVENANCE } from './domain/ports/sale-delivery-stop-provenance.port';
import {
  SubjectInstanceResolver,
  SubjectInstanceResolverRegistry,
} from '../auth/authorization/subject-instance-resolver';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';

/**
 * Side-effect provider: registers the DeliveryRoute subject-instance
 * resolver into the static registry at module-init time. Implemented as
 * a provider with a factory that returns a no-op sentinel value so the
 * NestJS DI graph treats it as a leaf.
 */
const DELIVERY_ROUTE_SUBJECT_RESOLVER = Symbol.for(
  'DeliveryRouteSubjectResolverRegistrar',
);

@Injectable()
export class DeliveryRouteSubjectResolverRegistrar implements OnApplicationBootstrap {
  constructor(
    @Inject(DELIVERY_ROUTE_REPOSITORY)
    private readonly repo: PrismaDeliveryRouteRepository,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  onApplicationBootstrap(): void {
    // ENVIOS-01 — capture the registrar's dependencies in a closure. The
    // previous object-literal method read `this.tenantPrisma` with `this`
    // bound to the resolver object, threw, was swallowed by the catch below
    // and returned null: the guard then deferred on EVERY request and a
    // driver could open/act on another driver's route.
    const { repo, tenantPrisma } = this;
    const resolver: SubjectInstanceResolver = {
      resolveSubject: async (req) => {
        const params = (req?.params ?? {}) as { id?: unknown };
        const id = typeof params.id === 'string' ? params.id : null;
        if (!id) return null;
        let tenantId: string;
        try {
          tenantId = tenantPrisma.getTenantId();
        } catch {
          return null;
        }
        return repo.findDriverUserIdById({ tenantId, id });
      },
    };
    SubjectInstanceResolverRegistry.register('DeliveryRoute', resolver);
  }
}

@Module({
  // audit-decisions-r2 / T7 (S9) — DriverCashModule records the custody of
  // cash collected at a stop without a cash session.
  imports: [AuthModule, SalesModule, OutboxModule, DriverCashModule],
  // Register the literal selector route before DeliveryRoutesController's :id.
  controllers: [
    EligibleSalesController,
    DeliveryRoutesController,
    // D24 — driver collects a stop balance.
    DeliveryStopPaymentsController,
  ],
  providers: [
    DeliveryRoutesService,
    DeliveryStopPaymentsService,
    EligibleSalesService,
    {
      provide: ELIGIBLE_SALES_READER,
      useClass: PrismaEligibleSalesReader,
    },
    {
      provide: DELIVERY_ROUTE_REPOSITORY,
      useClass: PrismaDeliveryRouteRepository,
    },
    {
      provide: ROUTE_OPTIMIZER,
      useClass: ManualRouteOptimizer,
    },
    // WU3 — expose the SALE_CUSTOMER_EMAIL_LOOKUP port so the
    // DeliveryRoutesInngestRegistrar (AppModule scope) can inject it.
    // The adapter uses PrismaService directly (not TenantPrismaService)
    // because the Inngest handler opens its own CLS scope inside the
    // step body.
    {
      provide: SALE_CUSTOMER_EMAIL_LOOKUP,
      useClass: PrismaSaleCustomerEmailRepository,
    },
    // DTE-2 — expose the delivered-sale summary projection so the future
    // customer thank-you Inngest registrar (AppModule scope) can inject
    // it. Like the email lookup above, the adapter uses PrismaService
    // directly because the Inngest handler opens its own CLS scope.
    {
      provide: SALE_DELIVERY_SUMMARY_READER,
      useClass: PrismaSaleDeliverySummaryRepository,
    },
    // DTE-4a.proof — tenant-qualified completed-route-stop proof. A
    // sale's own `deliveryStatus` defaults to DELIVERED for POS, so the
    // thank-you handler needs this separate provenance read before it
    // may treat the sale as route-delivered. Dormant here: the provider
    // and export exist, no handler or registrar consumes it yet.
    {
      provide: SALE_DELIVERY_STOP_PROVENANCE,
      useClass: PrismaSaleDeliveryStopProvenanceRepository,
    },
    {
      // Side-effect provider: registers the DeliveryRoute subject-
      // instance resolver into the static registry at
      // `onApplicationBootstrap` time. The Guard reads the registry on
      // every `canActivate` call so late registration is safe.
      provide: DELIVERY_ROUTE_SUBJECT_RESOLVER,
      useClass: DeliveryRouteSubjectResolverRegistrar,
    },
  ],
  exports: [
    DeliveryRoutesService,
    SALE_CUSTOMER_EMAIL_LOOKUP,
    SALE_DELIVERY_SUMMARY_READER,
    SALE_DELIVERY_STOP_PROVENANCE,
  ],
})
export class DeliveryRoutesModule {}
