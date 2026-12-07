/**
 * APPLICATION SERVICE: DeliveryStopPaymentsService — D24 / ENVIOS-05.
 *
 * `POST /delivery-routes/:id/stops/:stopId/payments` — the driver collects
 * the open balance of a stop at the door (owner, 2026-12-05: «Sí ve los dos
 * y sí cobra; el cobro queda registrado.»).
 *
 * Authorization is permission-based, never by role name:
 *   - the route-level `update:DeliveryRoute` permission (the driver
 *     permission) gates the endpoint;
 *   - the instance check (ENVIOS-01) admits only the route's assigned driver
 *     or a route manager (unconditional DeliveryRoute rules).
 *
 * The money effect goes through the ONE sale collection core
 * (`SalesService.addPayment`): same tenders, Idempotency-Key replay, optional
 * cash-session binding and `SalePayment.userId = <logged-in user>` — which is
 * how the collection «queda registrado» with who collected it.
 *
 * audit-decisions-r2 / T8 (S13, owner: «El repartidor cobra todo lo de su
 * ruta») — the call uses the `route-stop` mode, which skips ONLY the sale's
 * cashier-ownership rule: the route checks below (FOR SHARE lock, assigned
 * driver or route manager, ACTIVE/COMPLETED, stop of THIS route, not
 * SKIPPED) are the control, so a POS delivery without `deliveryMethod` is
 * collectable here. The sale id always comes from the stop row, never from
 * the request. `POST /sales/:id/payments` keeps the owner rule.
 *
 * audit-decisions-r2 / T7 (S9) — cash collected WITHOUT a cash session stays
 * «en manos del repartidor»: in the SAME transaction, every CASH payment of
 * the collection becomes an IN_HANDS custody row (`DriverCashService`). A
 * session-bound collection goes to that register, as before, and never
 * enters custody. A replayed Idempotency-Key never doubles the row.
 */
import { Inject, Injectable } from '@nestjs/common';
import { subject as caslSubject } from '@casl/ability';
import { InsufficientPermissionsError } from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { SalesService } from '../../sales/sales.service';
import type { AddSalePaymentDto } from '../../sales/dto/add-sale-payment.dto';
import type {
  AppAbility,
  AppSubjects,
} from '../../auth/authorization/domain/permission';
import {
  DELIVERY_ROUTE_REPOSITORY,
  type IDeliveryRouteRepository,
} from '../domain/delivery-route.repository';
import {
  DeliveryRouteInvalidTransitionError,
  DeliveryRouteNotFoundError,
} from '../domain/delivery-route.errors';
import type { DeliveryRouteRequestContext } from './delivery-routes.service';
import { DriverCashService } from '../../driver-cash/application/driver-cash.service';

export type DeliveryStopPaymentInput = Pick<
  AddSalePaymentDto,
  | 'method'
  | 'amountCents'
  | 'reference'
  | 'paymentMethodId'
  | 'payments'
  | 'cashSessionId'
>;

export interface DeliveryStopPaymentResult {
  routeId: string;
  stopId: string;
  saleId: string;
  paidCents: number;
  debtCents: number;
  totalCents: number;
  paymentStatus: string;
  paymentIds: string[];
}

/** A stop's balance is collectable while the route runs, and after it
 *  completed (the last stop is collected right after its check-in). */
const COLLECTABLE_ROUTE_STATUSES = new Set(['ACTIVE', 'COMPLETED']);

@Injectable()
export class DeliveryStopPaymentsService {
  constructor(
    @Inject(DELIVERY_ROUTE_REPOSITORY)
    private readonly repo: Pick<
      IDeliveryRouteRepository,
      'findById' | 'lockRoutesForShare' | 'runInTransaction'
    >,
    // Concrete classes (not `Pick<>`): Nest resolves DI from the emitted
    // constructor metadata.
    private readonly sales: SalesService,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly driverCash: DriverCashService,
  ) {}

  async collect(
    ctx: DeliveryRouteRequestContext,
    routeId: string,
    stopId: string,
    dto: DeliveryStopPaymentInput,
    idempotencyKey: string,
  ): Promise<DeliveryStopPaymentResult> {
    // D-5 — the ownership/stop check and the money effect share ONE
    // transaction holding a FOR SHARE lock on the route row, so a concurrent
    // reassignment, cancel or skip cannot slip in between. `addPayment`'s own
    // transaction joins this ambient one (same as its cash-session path).
    return this.repo.runInTransaction(async (tx) => {
      const tenantId = this.tenantPrisma.getTenantId();
      const missing = await this.repo.lockRoutesForShare({
        tx,
        tenantId,
        routeIds: [routeId],
      });
      if (missing.length > 0) throw new DeliveryRouteNotFoundError(routeId);
      const route = await this.repo.findById({ tenantId, id: routeId });
      if (!route) throw new DeliveryRouteNotFoundError(routeId);
      assertRouteOwnership(ctx.ability, route.driverUserId);

      if (!COLLECTABLE_ROUTE_STATUSES.has(route.status)) {
        throw new DeliveryRouteInvalidTransitionError(
          `Cannot collect on a route in status "${route.status}"`,
          { reason: 'PAYMENT_ROUTE_NOT_ACTIVE', currentStatus: route.status },
        );
      }
      const stop = route.stops.find((candidate) => candidate.id === stopId);
      if (!stop) {
        throw new DeliveryRouteInvalidTransitionError(
          `Stop "${stopId}" does not belong to this route`,
          { reason: 'UNKNOWN_STOP_ID', stopId },
        );
      }
      if (stop.status === 'SKIPPED') {
        throw new DeliveryRouteInvalidTransitionError(
          'A skipped stop was not delivered; collect it on its next delivery',
          { reason: 'STOP_SKIPPED', stopId },
        );
      }

      // SAFETY: `addPayment` returns either the fresh payload or, on an
      // Idempotency-Key replay, the SAME payload object it stored for that key
      // (`markPaymentIdempotencySucceeded`), typed loosely by the repository.
      // S13 — `route-stop`: reached only after the ownership/stop checks
      // above; `stop.saleId` is the stop row's sale, not client input.
      const payload = (await this.sales.addPayment(
        stop.saleId,
        ctx.userId,
        dto,
        idempotencyKey,
        'route-stop',
      )) as Omit<DeliveryStopPaymentResult, 'routeId' | 'stopId'>;
      // S9 — no session: the cash stays in the collector's hands (custody).
      // Nullish on purpose (R1-001): a null must never skip custody. The DTO
      // already rejects null; this is defense in depth.
      if (dto.cashSessionId == null) {
        await this.driverCash.recordStopCollection({
          routeId: route.id,
          stopId: stop.id,
          saleId: stop.saleId,
          collectorUserId: ctx.userId,
          paymentIds: payload.paymentIds,
        });
      }
      return { routeId: route.id, stopId: stop.id, ...payload };
    });
  }
}

function assertRouteOwnership(ability: AppAbility, driverUserId: string): void {
  const instance = caslSubject('DeliveryRoute', { driverUserId });
  // SAFETY: type-only bridge — CASL's `can` types the subject as
  // `AppSubjects`; the runtime matcher only needs the tag `subject()` adds.
  const typed = instance as unknown as AppSubjects;
  if (!ability.can('read', typed) || !ability.can('update', typed)) {
    throw new InsufficientPermissionsError();
  }
}
