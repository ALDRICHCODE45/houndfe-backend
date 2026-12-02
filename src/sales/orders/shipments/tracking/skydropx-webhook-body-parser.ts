/**
 * pos-orders-shipping / T5 (S6; contract §5.2) — route-scoped RAW body parser
 * of `POST /webhooks/skydropx`.
 *
 * The HMAC is computed over the exact request bytes, so this route must not
 * go through the JSON parser: the body is kept as a Buffer (any content
 * type, at most 256 KB) and body-parser marks the request as parsed, so the
 * default JSON parser Nest mounts later skips it. Every other route keeps the
 * defaults. Mount it in `main.ts` with the other `install*BodyParser` calls
 * (before Nest's default parsers). Parser errors answer fixed bodies: 413
 * `Payload Too Large`, anything else 400 `Invalid payload` — nothing of the
 * body is echoed.
 */
import type { RequestHandler } from 'express';
import { createRequire } from 'node:module';
import {
  SKYDROPX_WEBHOOK_BODY_LIMIT_BYTES,
  SKYDROPX_WEBHOOK_PATH,
} from './skydropx-webhook';

// `express` is not a direct dependency (pnpm): resolve it through
// @nestjs/platform-express, like the other route-scoped body parsers.
const localRequire = createRequire(__filename);
const express = createRequire(localRequire.resolve('@nestjs/platform-express'))(
  'express',
) as typeof import('express');

export function installSkydropxWebhookBodyParser(app: {
  use(handler: RequestHandler): unknown;
}): void {
  const rawParser = express.raw({
    type: () => true,
    limit: SKYDROPX_WEBHOOK_BODY_LIMIT_BYTES,
  });
  const scoped: RequestHandler = (request, response, next) => {
    const path = `${request.baseUrl}${request.path}`.replace(/\/+$/, '');
    if (request.method !== 'POST' || path !== SKYDROPX_WEBHOOK_PATH) {
      next();
      return;
    }
    rawParser(request, response, (error?: unknown) => {
      if (!error) {
        // An empty body leaves `req.body` unset: still a Buffer for the HMAC.
        if (!Buffer.isBuffer(request.body)) request.body = Buffer.alloc(0);
        next();
        return;
      }
      const tooLarge =
        typeof error === 'object' &&
        error !== null &&
        (error as { status?: unknown }).status === 413;
      response.setHeader('Cache-Control', 'no-store');
      response
        .status(tooLarge ? 413 : 400)
        .json(
          tooLarge
            ? { statusCode: 413, message: 'Payload Too Large' }
            : { statusCode: 400, message: 'Invalid payload' },
        );
    });
  };
  app.use(scoped);
}
