import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Response } from 'express';
import { Observable } from 'rxjs';

export const CACHE_CONTROL_KEY = 'cache-control-header';

/**
 * audit-fixes-backend / ADMIN-SISTEMA-08 — store reads (branches, branch,
 * price contexts, product list and detail) may be stored but MUST be
 * revalidated on every visit: a saved catalog setting, price or publication
 * change is visible on the next request instead of after a 60–300 s
 * `max-age`. Express emits a weak ETag on these JSON responses, so an
 * unchanged response costs a `304 Not Modified`. Nothing to invalidate on
 * save: no server-side cache exists.
 */
export const PUBLIC_CATALOG_REVALIDATE = 'public, no-cache';
export const CacheControl = (value: string) =>
  SetMetadata(CACHE_CONTROL_KEY, value);

@Injectable()
export class CacheControlInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const cacheControlValue = this.reflector.get<string | undefined>(
      CACHE_CONTROL_KEY,
      context.getHandler(),
    );

    if (cacheControlValue) {
      const response = context.switchToHttp().getResponse<Response>();
      response.setHeader('Cache-Control', cacheControlValue);
    }

    return next.handle();
  }
}
