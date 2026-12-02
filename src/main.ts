/**
 * Bootstrap - Application entry point.
 *
 * Configures:
 * - ValidationPipe: auto-validates DTOs via class-validator
 * - DomainExceptionFilter: maps domain errors to HTTP responses
 * - PrismaExceptionFilter: maps Prisma known errors to HTTP responses
 */
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { AppModule } from './app.module';
import { installSupplierBodyParser } from './procurement/suppliers/supplier-http.filter';
import { installPurchaseOrderBodyParser } from './procurement/purchase-orders/po-body-parser';
import { installInventoryBodyParser } from './inventory/http/inventory-body-parser';
import { installConversationBatchBodyParser } from './conversations/presentation/conversation-body-parser';
import { appCors } from './catalog-editorial/http/editorial-cors';
import { installSkydropxWebhookBodyParser } from './sales/orders/shipments/tracking/skydropx-webhook-body-parser';
import { DomainExceptionFilter } from './shared/filters/domain-exception.filter';
import { PrismaExceptionFilter } from './shared/filters/prisma-exception.filter';
import { createAppValidationPipe } from './shared/listing/app-validation.pipe';
import {
  installBotApplicationOutcomeBodyParser,
  installHumanDecisionBodyParser,
} from './human-decisions/presentation/filters/human-decision-body-parser';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const logger = new Logger('Bootstrap');

  // SIGTERM/SIGINT run the modules' destroy hooks (Prisma disconnect, the bot
  // feed's long-polls and its LISTEN connection) instead of killing the process
  // with 25 s long-polls open. Only `PrismaService` and the feed have hooks.
  app.enableShutdownHooks();

  // Global validation pipe — validates all incoming DTOs
  app.useGlobalPipes(createAppValidationPipe());

  // Global exception filter — maps DomainErrors to HTTP responses
  app.useGlobalFilters(
    new DomainExceptionFilter(),
    new PrismaExceptionFilter(),
  );

  // CORS — orígenes desde CORS_ORIGINS (lista separada por comas).
  // En producción debe estar seteado con los orígenes legítimos
  // (p.ej. https://sistem.houndfe.com,http://localhost:4173).
  // Sin la variable se permite todo con warning (fallback de desarrollo).
  // `appCors` expone `Content-Disposition` (nombre del CSV / ZIP) sin cambiar
  // orígenes ni credenciales.
  const corsOrigins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (corsOrigins.length > 0) {
    app.enableCors(appCors({ origin: corsOrigins, credentials: true }));
  } else {
    logger.warn(
      'CORS_ORIGINS no definido — CORS abierto a cualquier origen (solo para desarrollo)',
    );
    app.enableCors(appCors());
  }

  // HD-04d2a — sanitize malformed/primitive bodies on the `/human-decisions`
  // routes BEFORE Nest's default parser mounts them. `enableCors` registers the
  // CORS middleware synchronously in BOTH branches above, so mounting the
  // route-scoped parser HERE — after the whole CORS branch and still before
  // `app.listen` -> Nest init — lets a malformed-body short-circuit carry the
  // `Access-Control-Allow-Origin` header the allowlisted browser FE requires.
  installHumanDecisionBodyParser(app);

  // HD-05c2a — the bot terminal ACK body (`POST /chatbot-api/human-decisions/:
  // id/application-outcome`) is validated by the exact pure parser, but Nest's
  // default `json` parser (`strict: true`) would reject a JSON primitive or
  // echo a raw body snippet on a malformed body before the controller-scoped
  // filter can run. Mount the route-scoped parser AFTER CORS and BEFORE
  // `app.listen` -> Nest init, with an EXACT method+path gate so the bot
  // intake/poll and every other route keep the default parsers.
  installBotApplicationOutcomeBodyParser(app);

  // Supplier-only transport admission; after CORS and before Nest's default
  // parsers mount at initialization. Other routes retain their existing policy.
  installSupplierBodyParser(app);
  installPurchaseOrderBodyParser(app);
  installInventoryBodyParser(app);
  // Bot conversation mirror batches (up to 50 messages: ~200 KB raw, ~2.5 MB
  // worst case with every character \uXXXX-escaped) exceed the default 100 KB
  // JSON limit; this route-scoped parser allows 3 MiB for them only and answers
  // its parse errors in the bot envelope.
  installConversationBatchBodyParser(app);
  // pos-orders-shipping / T5 — `POST /webhooks/skydropx` keeps its RAW body
  // (Buffer, 256 KB) for the HMAC-SHA512 signature check; only that exact
  // method and path, every other route keeps the default parsers.
  installSkydropxWebhookBodyParser(app);

  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  logger.log(`Application running on http://localhost:${port}`);
}
bootstrap();
