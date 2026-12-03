/**
 * HD-03b2 — HumanDecisionsModule.
 *
 * Wires the bot RESTOCK intake route without touching the existing chatbot
 * API. Imports:
 *   - `ChatbotApiModule` for the exported `ServiceAuthGuard` and its
 *     `SERVICE_CREDENTIAL_REPOSITORY` binding (plus the CLS context the guard
 *     populates).
 *   - `DatabaseModule` for the Prisma-backed intake/read adapters.
 *   - `AuthModule` (HD-04d1) for the `JwtAuthGuard`,
 *     `CaslAbilityFactory` and `PermissionsGuard` the human reviewer
 *     controller declares. `TenantContextGuard` is instantiated by Nest and
 *     injects the globally-provided `ClsService`.
 *
 * Binds the `RESTOCK_INTAKE_REPOSITORY` port to the Prisma intake adapter, the
 * `HUMAN_DECISION_REVIEW_READ_REPOSITORY` port to the Prisma read adapter and
 * (HD-04d2a) the `HUMAN_DECISION_REVIEW_RESOLVE_REPOSITORY` port to the Prisma
 * resolve adapter consumed by the guarded `POST /human-decisions/:id/resolve`
 * route. It registers the scoped filter so `@UseFilters(HumanDecisionHttpFilter)`
 * can be resolved from this module's injector.
 *
 * HD-05c registers `BotRestockPollController` and binds the
 * `BOT_RESTOCK_POLL_REPOSITORY` port to `PrismaBotRestockPollRepository`, so
 * `GET /chatbot-api/human-decisions/:id` serves the bot's tenant-scoped
 * CURRENT-state poll alongside the untouched bot `POST` intake.
 *
 * HD-05c2a registers `BotApplicationOutcomeController` and binds the
 * `BOT_APPLICATION_OUTCOME_REPOSITORY` port to
 * `PrismaBotApplicationOutcomeRepository`, so
 * `POST /chatbot-api/human-decisions/:id/application-outcome` serves the
 * tenant-scoped terminal ACK without disturbing the intake/poll bindings.
 *
 * HD-EXP-03 binds the `EXPIRATION_INTAKE_REPOSITORY` port to
 * `PrismaExpirationIntakeRepository` so the SAME `POST` intake route can also
 * serve an `EXPIRATION` body. No controller/route is added: EXPIRATION shares
 * the existing `BotRestockIntakeController` and its guard/filter.
 *
 * shipping-zones / T1 imports `DeliveryZonesModule` for its exported
 * `DELIVERY_ZONE_BOT_REPOSITORY`, so the same bot intake/poll/ACK routes also
 * serve DELIVERY_ZONE requesters (after the unchanged RESTOCK/EXPIRATION path).
 *
 * shipping-support-policy / T5 binds `SHIPPING_CHARGE_REPOSITORY` (bot
 * SHIPPING_CHARGE requesters on the same intake/poll/ACK routes, after
 * DELIVERY_ZONE) and registers the staff `ShippingChargeDecisionsController`.
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ChatbotRequestWrapperModule } from '../chatbot-requests/chatbot-request-wrapper.module';
import { ChatbotApiModule } from '../chatbot-api/chatbot-api.module';
import { DeliveryZonesModule } from '../delivery-zones/delivery-zones.module';
import { DatabaseModule } from '../shared/prisma/prisma.module';
import { BOT_APPLICATION_OUTCOME_REPOSITORY } from './domain/bot-application-outcome.repository';
import { BOT_RESTOCK_POLL_REPOSITORY } from './domain/bot-restock-poll.repository';
import { EXPIRATION_INTAKE_REPOSITORY } from './domain/expiration-intake.repository';
import { HUMAN_DECISION_REVIEW_READ_REPOSITORY } from './domain/human-decision-review-read.repository';
import { HUMAN_DECISION_REVIEW_RESOLVE_REPOSITORY } from './domain/human-decision-review-resolve.repository';
import { RESTOCK_INTAKE_REPOSITORY } from './domain/restock-intake.repository';
import { PrismaBotApplicationOutcomeRepository } from './infrastructure/prisma-bot-application-outcome.repository';
import { PrismaBotRestockPollRepository } from './infrastructure/prisma-bot-restock-poll.repository';
import { PrismaExpirationIntakeRepository } from './infrastructure/prisma-expiration-intake.repository';
import { PrismaHumanDecisionReviewReadRepository } from './infrastructure/prisma-human-decision-review-read.repository';
import { PrismaHumanDecisionReviewResolveRepository } from './infrastructure/prisma-human-decision-review-resolve.repository';
import { PrismaRestockIntakeRepository } from './infrastructure/prisma-restock-intake.repository';
import { RestockResolutionRegistry } from './infrastructure/restock-resolution.registry';
import { BotApplicationOutcomeController } from './presentation/bot-application-outcome.controller';
import { BotRestockIntakeController } from './presentation/bot-restock-intake.controller';
import { BotRestockPollController } from './presentation/bot-restock-poll.controller';
import { HumanDecisionHttpFilter } from './presentation/filters/human-decision-http.filter';
import { HumanDecisionActiveReviewerGuard } from './presentation/guards/human-decision-active-reviewer.guard';
import { HumanDecisionReviewController } from './presentation/human-decision-review.controller';
import { SHIPPING_CHARGE_REPOSITORY } from './domain/shipping-charge.repository';
import { PrismaShippingChargeRepository } from './infrastructure/prisma-shipping-charge.repository';
import { ShippingChargeDecisionsController } from './presentation/shipping-charge-decisions.controller';

@Module({
  imports: [
    ChatbotApiModule,
    DatabaseModule,
    AuthModule,
    DeliveryZonesModule,
    ChatbotRequestWrapperModule,
  ],
  controllers: [
    BotRestockIntakeController,
    BotRestockPollController,
    BotApplicationOutcomeController,
    HumanDecisionReviewController,
    // shipping-support-policy / T5 — staff review of SHIPPING_CHARGE.
    ShippingChargeDecisionsController,
  ],
  providers: [
    HumanDecisionHttpFilter,
    HumanDecisionActiveReviewerGuard,
    // restock-backorder / T4: modules that react to a RESTOCK resolution (the
    // backorder re-estimate fan-out) register here; the resolve adapter notifies.
    RestockResolutionRegistry,
    {
      provide: RESTOCK_INTAKE_REPOSITORY,
      useClass: PrismaRestockIntakeRepository,
    },
    {
      provide: EXPIRATION_INTAKE_REPOSITORY,
      useClass: PrismaExpirationIntakeRepository,
    },
    {
      provide: BOT_RESTOCK_POLL_REPOSITORY,
      useClass: PrismaBotRestockPollRepository,
    },
    {
      provide: BOT_APPLICATION_OUTCOME_REPOSITORY,
      useClass: PrismaBotApplicationOutcomeRepository,
    },
    {
      provide: HUMAN_DECISION_REVIEW_READ_REPOSITORY,
      useClass: PrismaHumanDecisionReviewReadRepository,
    },
    {
      provide: HUMAN_DECISION_REVIEW_RESOLVE_REPOSITORY,
      useClass: PrismaHumanDecisionReviewResolveRepository,
    },
    // shipping-support-policy / T5 — bot SHIPPING_CHARGE requesters (intake,
    // poll, ACK on the shared bot routes) priced by ChatbotApiModule's
    // exported ShippingQuoteService.
    {
      provide: SHIPPING_CHARGE_REPOSITORY,
      useClass: PrismaShippingChargeRepository,
    },
  ],
  // The common `resolve` command (unit 3) calls the resolve use case. T4: the
  // backorder sweep creates its staff-only re-estimate decisions through the
  // intake port and registers its resolution listener.
  // T5b: the inbox resolve of SHIPPING_CHARGE uses the same repository.
  exports: [
    HUMAN_DECISION_REVIEW_RESOLVE_REPOSITORY,
    SHIPPING_CHARGE_REPOSITORY,
    RESTOCK_INTAKE_REPOSITORY,
    RestockResolutionRegistry,
  ],
})
export class HumanDecisionsModule {}
