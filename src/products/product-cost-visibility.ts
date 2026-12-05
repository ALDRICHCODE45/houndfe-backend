/**
 * audit-fixes D3 (PRODUCTOS-12, ROLES-21) — «Que no los vean; solo
 * inventario o gerencia.»
 *
 * Every /products response (list, detail, variants, variant prices, price
 * lists and the write responses that echo the product) omits the purchase
 * cost and the margins derived from it unless the caller holds
 * `read:ProductCost`. The keys are DROPPED (not nulled) so a client cannot
 * confuse "hidden" with "no cost".
 *
 * Writing is unchanged: `create`/`update:Product` may still SET
 * `purchaseCost` / `purchaseNetCostCents` (whoever captures purchases
 * types the cost), but the echo hides it without `read:ProductCost`.
 *
 * Applied as a controller interceptor so every route of the controller —
 * including future ones — is covered; it reads the ability that
 * PermissionsGuard attaches to the request and fails closed (redacts) when
 * none is present.
 */
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { map, Observable } from 'rxjs';
import type { AppAbility } from '../auth/authorization/domain/permission';

/** Response keys that reveal the purchase cost (directly or via margin). */
export const PRODUCT_COST_KEYS: ReadonlySet<string> = new Set([
  'purchaseCost',
  'purchaseCostMode',
  'purchaseNetCostCents',
  'purchaseGrossCostCents',
  'purchaseNetCostDecimal',
  'purchaseGrossCostDecimal',
  'margin',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** Deep copy of `value` without the cost keys; non-plain objects untouched. */
export function redactProductCost<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => redactProductCost(item)) as T;
  }
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (PRODUCT_COST_KEYS.has(key)) continue;
    out[key] = redactProductCost(child);
  }
  return out as T;
}

export function canReadProductCost(ability: AppAbility | undefined): boolean {
  return ability?.can('read', 'ProductCost') ?? false;
}

@Injectable()
export class ProductCostVisibilityInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context
      .switchToHttp()
      .getRequest<{ ability?: AppAbility }>();
    const visible = canReadProductCost(request.ability);
    return next
      .handle()
      .pipe(map((body: unknown) => (visible ? body : redactProductCost(body))));
  }
}
