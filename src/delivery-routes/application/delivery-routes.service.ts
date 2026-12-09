/**
 * APPLICATION SERVICE: DeliveryRoutesService — delivery-routes / WU2.
 *
 * Use-case orchestrator for the bounded context. Owns:
 *   - eligibility probes for the aggregate (sale → deliveryStatus +
 *     shipping address snapshots)
 *   - the `runInTransaction` choreography around checkInStop (stop +
 *     Sale mirror + outbox emission when a next stop exists)
 *   - list-scope filtering on `request.ability.can('create',
 *     'DeliveryRoute')` (driver-only → self filter; route-manager →
 *     tenant-wide list; design ADR-5)
 *
 * Outbox emission inside checkInStop is intentionally a STUB for WU2:
 * the seam collects the `nextStop` payload the service would publish,
 * but the actual `OutboxWriterService.publish(...)` call is wired in
 * WU3 when the dedicated poller/dispatcher + Inngest function land.
 * See task 2.5 / 3.2 in the tasks file. The WU2 gate (task 2.20)
 * requires the transaction orchestration to be visible end-to-end
 * without depending on the outbox table writes.
 */
import { Inject, Injectable, Optional } from '@nestjs/common';
import { subject as caslSubject } from '@casl/ability';
import { ClsService } from 'nestjs-cls';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import {
  BusinessRuleViolationError,
  InsufficientPermissionsError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import {
  hydrateShippingAddress,
  shippingAddressSnapshotSelect,
} from '../../sales/infrastructure/shipping-address-snapshot.mapper';
import {
  DeliveryRoute,
  type SaleEligibilitySnapshot,
} from '../domain/delivery-route.entity';
import {
  DeliveryRouteInvalidTransitionError,
  DeliveryRouteNotFoundError,
} from '../domain/delivery-route.errors';
import {
  DELIVERY_ROUTE_REPOSITORY,
  type DeliveryRouteReadModel,
  type DeliveryRouteStateExpectation,
  type DeliveryRouteTransitionOutcome,
  type IDeliveryRouteRepository,
  type ListDeliveryRoutesInput,
} from '../domain/delivery-route.repository';
import {
  SALE_REPOSITORY,
  type ISaleRepository,
} from '../../sales/domain/sale.repository';
import { SaleNotDeliverableError } from '../../sales/domain/sale.errors';
import { SaleStockService } from '../../sales/sale-stock.service';
import { OutboxWriterService } from '../../shared/outbox/outbox-writer.service';
import {
  DELIVERY_NEXT_STOP_NOTIFY_EVENT_TYPE,
  DELIVERY_ROUTE_OUTBOX_AGGREGATE_TYPE,
  computeDeliveryNextStopIdempotencyKey,
  type DeliveryNextStopNotifyPayload,
} from '../outbox/delivery-route-outbox.types';
import {
  DELIVERY_THANK_YOU_OUTBOX_TYPE,
  type DeliveryThankYouEventPayload,
} from '../inngest/delivery-thank-you.event';
import { buildDeliveryRouteTimeline } from '../domain/build-delivery-route-timeline';
import { toStaffPhone } from '../../shared/phone/staff-phone';
import type {
  AppAbility,
  AppSubjects,
} from '../../auth/authorization/domain/permission';
import type {
  IRouteOptimizer,
  OptimizeRouteInput,
  OptimizeRouteResult,
} from '../domain/ports/route-optimizer.port';
import { ROUTE_OPTIMIZER } from '../domain/ports/route-optimizer.port';
import type { CreateDeliveryRouteDto } from '../dto/create-delivery-route.dto';
import type { AddStopDto } from '../dto/add-stop.dto';
import type { TransferStopDto } from '../dto/transfer-stop.dto';
import type { SkipStopDto } from '../dto/skip-stop.dto';
import type { ReorderStopsDto } from '../dto/reorder-stops.dto';
import type { UpdateDeliveryRouteDto } from '../dto/update-delivery-route.dto';
import type { ListDeliveryRoutesQueryDto } from '../dto/list-delivery-routes-query.dto';
import type {
  DeliveryRouteResponseDto,
  TransferStopResponseDto,
} from '../dto/delivery-route-response.dto';

export type DeliveryRouteRequestContext = {
  userId: string;
  ability: AppAbility;
};

/**
 * Abort signal for ONE optimistic attempt of a route transition. It is
 * thrown inside the attempt's transaction so the persisted writes of that
 * attempt roll back before the driver re-reads fresh state; it never
 * escapes the driver and never reaches the HTTP layer.
 */
class StaleDeliveryRouteSnapshotError extends Error {
  constructor() {
    super('delivery route snapshot is stale');
    this.name = 'StaleDeliveryRouteSnapshotError';
  }
}

/**
 * Bounded optimistic retries for the check-in / cancel transitions. Each
 * attempt runs in its own transaction, so a lost race is re-evaluated from
 * freshly persisted state without leaking a partial write into the retry.
 * Exhausting the budget is surfaced as the existing
 * `DELIVERY_ROUTE_INVALID_TRANSITION` (422) contract rather than a silent
 * success or a new wire code.
 */
const MAX_ROUTE_TRANSITION_ATTEMPTS = 4;

/**
 * Capture the state identity of a loaded route BEFORE it is mutated. The
 * conditional commit compares exactly these fields at write time; exporting
 * the builder keeps the application and its specs building one shape.
 */
export function captureRouteTransitionExpectation(
  route: DeliveryRoute,
): DeliveryRouteStateExpectation {
  return {
    status: route.status,
    startedAt: route.startedAt,
    completedAt: route.completedAt,
    cancelledAt: route.cancelledAt,
    updatedAt: route.updatedAt,
    stops: route.stops.map((stop) => ({
      id: stop.id,
      status: stop.status,
      checkedInAt: stop.checkedInAt,
      completedAt: stop.completedAt,
      activeRouteId: stop.activeRouteId,
    })),
  };
}

@Injectable()
export class DeliveryRoutesService {
  constructor(
    @Inject(DELIVERY_ROUTE_REPOSITORY)
    private readonly repo: IDeliveryRouteRepository,
    @Inject(SALE_REPOSITORY)
    private readonly saleRepo: ISaleRepository,
    @Inject(ROUTE_OPTIMIZER)
    private readonly optimizer: IRouteOptimizer,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly cls: ClsService<TenantClsStore>,
    private readonly outboxWriter: OutboxWriterService,
    // reserved-stock / T1 (S4) — the check-in delivers: an AT_DELIVERY
    // reservation becomes a SALE. Exported by SalesModule; optional only so
    // narrow unit doubles keep constructing the service.
    @Optional() private readonly saleStock?: SaleStockService,
  ) {}

  // ── Use cases ────────────────────────────────────────────────────────

  /**
   * `POST /delivery-routes` — create a new DRAFT route. Routes the
   * saleIds through the optimizer (identity for the manual adapter)
   * before delegating to the aggregate.
   */
  async create(
    ctx: DeliveryRouteRequestContext,
    dto: CreateDeliveryRouteDto,
  ): Promise<DeliveryRouteResponseDto> {
    const tenantId = this.requireTenantId();
    const ordered = await this.runOptimizer({
      tenantId,
      saleIds: dto.saleIds,
    });

    const route = await DeliveryRoute.create({
      id: randomUUID(),
      tenantId,
      driverUserId: dto.driverUserId,
      saleIds: ordered.orderedSaleIds,
      notes: dto.notes ?? null,
      // ENVIOS-06 — the logged-in creator.
      actorUserId: ctx.userId,
      checkSaleEligibility: (saleId) =>
        this.checkSaleEligibility(saleId, tenantId),
    });

    const saved = await this.repo.save(route);
    return this.toResponseDto(
      await this.requireReadModel({ tenantId, id: saved.id }),
      ctx.ability,
    );
  }

  /**
   * `POST /delivery-routes/:id/stops` — append a sale to a DRAFT route.
   */
  async addStop(
    ctx: DeliveryRouteRequestContext,
    routeId: string,
    dto: AddStopDto,
  ): Promise<DeliveryRouteResponseDto> {
    // D-4 — route management needs the route-manager permission.
    this.assertRouteManager(ctx.ability);
    const tenantId = this.requireTenantId();
    // Lock + reload inside one transaction so a concurrent transfer / start /
    // cancel cannot be overwritten by this stop append's full save.
    await this.runWithRouteLocks(tenantId, [routeId], async (routes) => {
      const existing = routes.get(routeId)!;
      this.assertInstancePermission(ctx.ability, existing.driverUserId);
      await existing.addStop({
        saleId: dto.saleId,
        checkSaleEligibility: (saleId) =>
          this.checkSaleEligibility(saleId, tenantId),
      });
      await this.repo.save(existing);
    });
    return this.toResponseDto(
      await this.requireReadModel({ tenantId, id: routeId }),
      ctx.ability,
    );
  }

  /**
   * `PUT /delivery-routes/:id/stops/reorder` — replace the stop order
   * on a DRAFT route.
   */
  async reorderStops(
    ctx: DeliveryRouteRequestContext,
    routeId: string,
    dto: ReorderStopsDto,
  ): Promise<DeliveryRouteResponseDto> {
    // D-4 — route management needs the route-manager permission.
    this.assertRouteManager(ctx.ability);
    const tenantId = this.requireTenantId();
    await this.runWithRouteLocks(tenantId, [routeId], async (routes) => {
      const existing = routes.get(routeId)!;
      this.assertInstancePermission(ctx.ability, existing.driverUserId);
      existing.reorderStops({ orderedStopIds: dto.orderedStopIds });
      await this.repo.save(existing);
    });
    return this.toResponseDto(
      await this.requireReadModel({ tenantId, id: routeId }),
      ctx.ability,
    );
  }

  /**
   * `POST /delivery-routes/:routeId/stops/:stopId/transfer` (S3) — move a
   * stop from the origin DRAFT route to the destination DRAFT route.
   *
   * Both routes are locked (in deterministic id order) and re-read INSIDE
   * one transaction before either aggregate is mutated, so the transfer is
   * serialized with every other writer (start / add / reorder / update /
   * delete / cancel / check-in). Committing both full-replacement saves in
   * the same transaction also means a failure between them leaves NEITHER
   * route changed — the sale is never reserved by both, and never dropped
   * by both.
   *
   * Instance authorization: the caller's ability must allow BOTH `read`
   * and `update` on `DeliveryRoute` for BOTH the origin and the destination
   * driver, checked BEFORE any mutation. `read` is required because the
   * response discloses both full route projections; `update` is required
   * because both routes are mutated (the controller-level
   * `@RequirePermissions` only gates the coarse permission — the guard's
   * instance resolver keys on `:id`, which this route names `:routeId`).
   * Denial is a 403 with no write.
   *
   * Both response projections are built from INSIDE the locked transaction,
   * so the returned state is the state this request committed: a post-commit
   * reload could observe (and disclose) a later reassignment or a route the
   * caller no longer has access to.
   */
  async transferStop(
    ctx: DeliveryRouteRequestContext,
    routeId: string,
    stopId: string,
    dto: TransferStopDto,
  ): Promise<TransferStopResponseDto> {
    // D-4 — route management needs the route-manager permission.
    this.assertRouteManager(ctx.ability);
    const tenantId = this.requireTenantId();
    const destinationRouteId = dto.destinationRouteId;

    const [originRow, destinationRow] = await this.runWithRouteLocks(
      tenantId,
      [routeId, destinationRouteId],
      async (routes) => {
        const origin = routes.get(routeId)!;
        const destination = routes.get(destinationRouteId)!;
        this.assertInstancePermission(ctx.ability, origin.driverUserId);
        this.assertInstancePermission(ctx.ability, destination.driverUserId);
        origin.transferStopTo({ stopId, destination });
        // Persist the origin FIRST: its save releases the moved sale's
        // reservation, so the destination's createMany cannot trip the
        // partial unique index on the same sale within this transaction.
        await this.repo.save(origin);
        await this.repo.save(destination);
        // Build both projections inside the locked transaction so the
        // response reflects exactly the committed transfer.
        const originRead = await this.requireReadModel({
          tenantId,
          id: routeId,
        });
        const destinationRead = await this.requireReadModel({
          tenantId,
          id: destinationRouteId,
        });
        return [originRead, destinationRead] as const;
      },
    );

    return {
      originRoute: this.toResponseDto(originRow, ctx.ability),
      destinationRoute: this.toResponseDto(destinationRow, ctx.ability),
    };
  }

  /**
   * `PATCH /delivery-routes/:id` — DRAFT-only mutations: driver
   * reassignment + notes. Mid-route reassignment is intentionally
   * rejected by the aggregate (design ADR Q4).
   */
  async update(
    ctx: DeliveryRouteRequestContext,
    routeId: string,
    dto: UpdateDeliveryRouteDto,
  ): Promise<DeliveryRouteResponseDto> {
    // D-4 — route management needs the route-manager permission.
    this.assertRouteManager(ctx.ability);
    const tenantId = this.requireTenantId();
    await this.runWithRouteLocks(tenantId, [routeId], async (routes) => {
      const existing = routes.get(routeId)!;
      this.assertInstancePermission(ctx.ability, existing.driverUserId);
      if (dto.driverUserId !== undefined) {
        existing.assignDriver({ driverUserId: dto.driverUserId });
      }
      if (dto.notes !== undefined) {
        existing.updateNotes(dto.notes ?? null);
      }
      await this.repo.save(existing);
    });
    return this.toResponseDto(
      await this.requireReadModel({ tenantId, id: routeId }),
      ctx.ability,
    );
  }

  /**
   * `POST /delivery-routes/:id/start` — DRAFT → ACTIVE. Sets the
   * ADR-7 active marker on every stop. The application pre-check (sale
   * already on another ACTIVE route) is delegated to the repository's
   * `save` P2002 mapping; the service keeps the orchestrator simple.
   */
  async start(
    ctx: DeliveryRouteRequestContext,
    routeId: string,
  ): Promise<DeliveryRouteResponseDto> {
    // D-4 — a route manager (create:DeliveryRoute) starts any route, as
    // before. audit-decisions-r2 / T1 (S3) — otherwise the caller needs
    // `start:DeliveryRoute` «Iniciar mis rutas asignadas», checked against
    // the route below (own route only). Denial before any lock or write.
    // R3/R1-002 — the manager path needs create AND update explicitly: a
    // role with create but without update is not a route manager here (it
    // could never pass the create + update instance check), so it falls back
    // to its own-route `start`, if it holds it.
    const asRouteManager =
      ctx.ability.can('create', 'DeliveryRoute') &&
      ctx.ability.can('update', 'DeliveryRoute');
    if (!asRouteManager && !ctx.ability.can('start', 'DeliveryRoute')) {
      throw new InsufficientPermissionsError();
    }
    const tenantId = this.requireTenantId();
    // The DRAFT→ACTIVE transition is a full-replacement save, so it must run
    // under the same route lock as every other writer: without it a transfer
    // that committed after this request loaded its snapshot would be undone
    // by the start write.
    await this.runWithRouteLocks(tenantId, [routeId], async (routes) => {
      const existing = routes.get(routeId)!;
      if (asRouteManager) {
        this.assertInstancePermission(ctx.ability, existing.driverUserId);
      } else {
        this.assertOwnRouteStart(ctx, existing.driverUserId);
      }
      existing.start({ actorUserId: ctx.userId });
      await this.repo.save(existing);
    });
    return this.toResponseDto(
      await this.requireReadModel({ tenantId, id: routeId }),
      ctx.ability,
    );
  }

  /**
   * `POST /delivery-routes/:id/cancel` — DRAFT | ACTIVE → CANCELLED.
   * Clears the ADR-7 active marker on every stop when transitioning out of
   * ACTIVE. Committed through the tenant-qualified conditional seam (ODD
   * O1) inside a transaction, so a cancellation built from a stale snapshot
   * cannot revert a stop a concurrent check-in just completed: the stale
   * attempt is detected and re-evaluated against freshly persisted state.
   */
  async cancel(
    ctx: DeliveryRouteRequestContext,
    routeId: string,
  ): Promise<DeliveryRouteResponseDto> {
    // D-4 — route management needs the route-manager permission.
    this.assertRouteManager(ctx.ability);
    const tenantId = this.requireTenantId();
    await this.runTransitionWithStaleRetry(
      tenantId,
      routeId,
      async (tx, before) => {
        this.assertInstancePermission(ctx.ability, before.driverUserId);
        const expected = captureRouteTransitionExpectation(before);
        before.cancel({ actorUserId: ctx.userId });
        const outcome = await this.repo.commitTransition({
          tx,
          tenantId,
          routeId,
          expected,
          next: before,
        });
        this.assertTransitionCommitted(outcome, routeId);
      },
    );
    return this.toResponseDto(
      await this.requireReadModel({ tenantId, id: routeId }),
      ctx.ability,
    );
  }

  /**
   * `POST /delivery-routes/:id/stops/:stopId/check-in` — atomic check-in.
   *
   * The transition is committed through the tenant-qualified CONDITIONAL
   * seam (ODD O1) instead of an unconditional aggregate replacement, inside
   * the existing transaction choreography. Per attempt, inside ONE
   * transaction:
   *   1. Load the route (tenant-scoped, inside the tx). Miss → 404.
   *   2. Aggregate `checkInStop(stopId)` flips the stop to COMPLETED, sets
   *      `activeRouteId` per ADR-7 and reports the next pending stop. A
   *      route that is not ACTIVE (e.g. a cancellation that already won)
   *      throws `DeliveryRouteInvalidTransitionError` (422) here — before
   *      any sale, route, stop or outbox write.
   *   3. `commitTransition` compare-and-sets the row against the snapshot
   *      loaded in (1) BEFORE the sale mirror write, so a route state that
   *      changed under this request (a cancellation that won, say) is
   *      detected and re-evaluated without a sale, stop or outbox write
   *      having been issued for the losing snapshot. A miss means another
   *      writer committed first: this attempt rolls back and the driver
   *      re-evaluates from freshly persisted state (bounded retries).
   *      Route auto-completion is re-derived by the seam from the
   *      PERSISTED stop set, so two concurrent final pending stops cannot
   *      leave an ACTIVE route with no pending stops.
   *   4. The Sale mirror flip is delegated to `saleRepo.markSaleDelivered`
   *      inside the SAME transaction so the stop + sale writes commit
   *      atomically. That write is CONDITIONAL on the persisted sale
   *      lifecycle (`{ id, tenantId, status: 'CONFIRMED', deliveryStatus:
   *      IN (PENDING|SHIPPED|DELIVERED) }`), so a cancellation that
   *      committed first cannot be overwritten. The typed outcome maps to
   *      the wire contract without disclosing tenant existence:
   *      `not_deliverable` → `SaleNotDeliverableError` (422); `missing`
   *      → `DeliveryRouteNotFoundError` (404). Both abort the whole
   *      transaction — including the route/stop write of step 3 — before
   *      the outbox publish.
   *   5. When a `nextStop` exists, the service emits EXACTLY ONE
   *      `delivery.next_stop.notify` outbox row inside the same
   *      transaction via `OutboxWriterService.publish(tx, …)`. The row
   *      carries the next-sale snapshot (name, address label, write-
   *      time email). The Inngest function re-resolves the
   *      authoritative email at send-time so a tenant edit between
   *      check-in and dispatch does not lose the recipient.
   *   6. For EVERY stop completed by the winning attempt — including the
   *      LAST one (`nextStop === null`) — the service emits EXACTLY ONE
   *      `delivery.thank_you.notify` outbox row in the SAME transaction,
   *      AFTER the next-stop row. The payload is IDS ONLY
   *      (`{tenantId, saleId, routeId, stopId}`): the recipient is
   *      resolved at send time from `tenantId` + `saleId`, so no email,
   *      name, amount or address travels through the outbox. Because
   *      both rows share the transaction, a failure of either publish
   *      aborts and rolls both back.
   *
   * Idempotency: the aggregate's `checkInStop` is a no-op on an
   * already-COMPLETED stop, and each row is only published by the request
   * that observed PENDING on its winning attempt — so a duplicate
   * concurrent check-in reclassifies as a successful replay and produces
   * no second outbox row.
   */
  async checkInStop(
    ctx: DeliveryRouteRequestContext,
    routeId: string,
    stopId: string,
  ): Promise<DeliveryRouteResponseDto> {
    const tenantId = this.requireTenantId();
    await this.runTransitionWithStaleRetry(
      tenantId,
      routeId,
      async (tx, before) => {
        // ENVIOS-01 — only the assigned driver (or a route manager) may
        // check in; denied before any route, sale or outbox write.
        this.assertInstancePermission(ctx.ability, before.driverUserId);
        // Capture the snapshot identity BEFORE mutating the aggregate —
        // the conditional commit compares exactly this expected state.
        const expected = captureRouteTransitionExpectation(before);
        // The pre-call stop status drives the duplicate-replay decision:
        // only the request that found the stop PENDING may publish a
        // next-stop row (a replayed COMPLETED stop must not).
        const wasPending =
          before.stops.find((stop) => stop.id === stopId)?.status === 'PENDING';
        // ENVIOS-06 — the logged-in user who checks in (driver or manager).
        const checkIn = before.checkInStop({
          stopId,
          actorUserId: ctx.userId,
        });

        // Conditional, tenant-qualified commit of the transition. On a
        // stale snapshot this attempt rolls back and the driver
        // re-evaluates from freshly persisted state; a cancellation that
        // already won is detected HERE (either the aggregate throws 422 on
        // the re-read, or the compare-and-set misses) so it can never be
        // followed by a sale, stop or outbox write.
        const outcome = await this.repo.commitTransition({
          tx,
          tenantId,
          routeId,
          expected,
          next: before,
        });
        this.assertTransitionCommitted(outcome, routeId);

        // Sale mirror flip — conditional, tenant-qualified, same tx. The
        // typed outcome distinguishes a lifecycle loss (existing but not
        // deliverable) from a missing/foreign sale; neither path commits
        // the route write above or the outbox row below (the enclosing
        // transaction rolls all of them back together).
        const delivered = await this.saleRepo.markSaleDelivered(tx, {
          tenantId,
          saleId: checkIn.completedStop.saleId,
        });

        if (delivered.kind === 'missing') {
          throw new DeliveryRouteNotFoundError(routeId);
        }
        if (delivered.kind === 'not_deliverable') {
          // Cancellation (or any other non-deliverable lifecycle state) won
          // the race: 422 with the existing contract, stop not completed.
          throw new SaleNotDeliverableError();
        }

        // reserved-stock / T1 (S4) — same transaction, after the sale row
        // write (lock order sale → products → lots → variants). Idempotent:
        // a replayed check-in finds nothing held.
        await this.saleStock?.convertReservation({
          saleId: checkIn.completedStop.saleId,
          actor: { kind: 'user', userId: ctx.userId },
        });

        // Emit the next-stop outbox row ONLY when:
        //   (a) a next stop exists (route is still ACTIVE), AND
        //   (b) this attempt observed the stop as PENDING (idempotency —
        //       a duplicate/replayed check-in writes no second row).
        // The aggregate's `checkInStop` returns `nextStop: null` when the
        // route just auto-completed, satisfying (a).
        if (checkIn.nextStop && wasPending) {
          const payload = await this.composeNextStopPayload(
            tx,
            tenantId,
            before,
            checkIn.completedStop.id,
            checkIn.nextStop.id,
            checkIn.nextStop.saleId,
          );
          await this.outboxWriter.publish(
            tx,
            tenantId,
            DELIVERY_ROUTE_OUTBOX_AGGREGATE_TYPE,
            before.id,
            DELIVERY_NEXT_STOP_NOTIFY_EVENT_TYPE,
            // SAFETY: `composeNextStopPayload` returns a plain object built
            // exclusively from `string | null` fields (see
            // `DeliveryNextStopNotifyPayload`), which is JSON-serializable at
            // runtime; Prisma's `InputJsonValue` type cannot express that
            // structurally, so this assertion only narrows the static type.
            payload as unknown as Prisma.InputJsonValue,
          );
        }

        // Customer thank-you row — SAME transaction, SAME winning attempt
        // as the stop flip. Emitted for EVERY completed stop, including the
        // last one (where `nextStop` is null), and ONLY when this attempt
        // observed the stop PENDING: a duplicate/replayed check-in writes no
        // second row. The inline literal is checked against the committed
        // ids-only event contract (`satisfies`) and is directly assignable
        // to Prisma's `InputJsonValue`, so no unsafe double cast is needed.
        // Published AFTER the next-stop row: a failure of either write
        // aborts the transaction and rolls both rows back together.
        if (wasPending) {
          await this.outboxWriter.publish(
            tx,
            tenantId,
            DELIVERY_ROUTE_OUTBOX_AGGREGATE_TYPE,
            before.id,
            DELIVERY_THANK_YOU_OUTBOX_TYPE,
            {
              tenantId,
              saleId: checkIn.completedStop.saleId,
              routeId: before.id,
              stopId: checkIn.completedStop.id,
            } satisfies DeliveryThankYouEventPayload,
          );
        }
      },
    );

    return this.toResponseDto(
      await this.requireReadModel({ tenantId, id: routeId }),
      ctx.ability,
    );
  }

  /**
   * `POST /delivery-routes/:id/stops/:stopId/skip` (D25 / ENVIOS-17) — mark
   * an open stop «no entregada / omitida» with a mandatory reason.
   *
   * Same conditional-commit choreography as check-in (bounded stale
   * retries, one transaction per attempt), with three deliberate
   * differences: the sale is NOT marked delivered (it stays PENDING and its
   * reservation is released so it can join another route), and no outbox
   * row is written (no next-stop or thank-you notification for a stop the
   * customer did not receive). Ownership (ENVIOS-01) is checked before any
   * write: only the assigned driver or a route manager.
   */
  async skipStop(
    ctx: DeliveryRouteRequestContext,
    routeId: string,
    stopId: string,
    dto: SkipStopDto,
  ): Promise<DeliveryRouteResponseDto> {
    const tenantId = this.requireTenantId();
    await this.runTransitionWithStaleRetry(
      tenantId,
      routeId,
      async (tx, before) => {
        this.assertInstancePermission(ctx.ability, before.driverUserId);
        const expected = captureRouteTransitionExpectation(before);
        before.skipStop({
          stopId,
          reason: dto.reason,
          actorUserId: ctx.userId,
        });
        const outcome = await this.repo.commitTransition({
          tx,
          tenantId,
          routeId,
          expected,
          next: before,
        });
        this.assertTransitionCommitted(outcome, routeId);
      },
    );
    return this.toResponseDto(
      await this.requireReadModel({ tenantId, id: routeId }),
      ctx.ability,
    );
  }

  /**
   * `GET /delivery-routes` — list, filtered to the caller's driver
   * when the ability lacks `create:DeliveryRoute` (driver-only).
   */
  async list(
    ctx: DeliveryRouteRequestContext,
    query: ListDeliveryRoutesQueryDto,
  ): Promise<DeliveryRouteResponseDto[]> {
    const tenantId = this.requireTenantId();
    const isRouteManager = ctx.ability.can('create', 'DeliveryRoute');
    const driverUserId = isRouteManager ? undefined : ctx.userId;
    const status = query.status ? [query.status] : undefined;
    const input: ListDeliveryRoutesInput = {
      tenantId,
      driverUserId,
      status,
    };
    const rows = await this.withPendingCash(
      tenantId,
      await this.repo.list(input),
    );
    return rows.map((row) => this.toResponseDto(row, ctx.ability));
  }

  /**
   * `GET /delivery-routes/:id` — read model + timeline. Cross-tenant
   * miss → 404 (`DeliveryRouteNotFoundError`).
   */
  async getById(
    ctx: DeliveryRouteRequestContext,
    routeId: string,
  ): Promise<DeliveryRouteResponseDto> {
    const tenantId = this.requireTenantId();
    const row = await this.repo.findOneWithStops({ tenantId, id: routeId });
    if (!row) {
      throw new DeliveryRouteNotFoundError(routeId);
    }
    // ENVIOS-01 — a driver-only caller reads only their own routes.
    this.assertReadPermission(ctx.ability, row.driverUserId);
    const [withCash] = await this.withPendingCash(tenantId, [row]);
    return this.toResponseDto(withCash, ctx.ability);
  }

  /**
   * `DELETE /delivery-routes/:id` — DRAFT + zero stops only. Enforced
   * by the aggregate's `canDelete()` + the repository adapter's
   * precondition re-check.
   */
  async delete(
    ctx: DeliveryRouteRequestContext,
    routeId: string,
  ): Promise<void> {
    // D-4 — route management needs the route-manager permission.
    this.assertRouteManager(ctx.ability);
    const tenantId = this.requireTenantId();
    await this.runWithRouteLocks(tenantId, [routeId], async (routes) => {
      const existing = routes.get(routeId)!;
      this.assertInstancePermission(ctx.ability, existing.driverUserId);
      if (!existing.canDelete()) {
        throw new BusinessRuleViolationError(
          'DeliveryRoute can only be deleted when DRAFT with no stops',
          'DELIVERY_ROUTE_INVALID_TRANSITION',
        );
      }
      await this.repo.delete({ tenantId, id: routeId });
    });
  }

  // ── Private helpers ──────────────────────────────────────────────────

  /**
   * Build an `SaleEligibilitySnapshot` from the tenant-scoped Sale
   * projection. Returns null when the sale does not exist in the
   * tenant (the aggregate maps null → 422 via
   * `DeliveryRouteSaleNotEligibleError`). `deliveryMethod` lets the
   * aggregate reject CARRIER / STORE_PICKUP orders (pos-orders-shipping T3),
   * mirroring the eligible-sales reader filter.
   */
  private async checkSaleEligibility(
    saleId: string,
    tenantId: string,
  ): Promise<SaleEligibilitySnapshot | null> {
    const prisma = this.tenantPrisma.getClient();
    const row = await prisma.sale.findFirst({
      where: { id: saleId, tenantId },
      select: {
        deliveryStatus: true,
        shippingStreet: true,
        deliveryMethod: true,
      },
    });
    if (!row) return null;
    return {
      deliveryStatus:
        row.deliveryStatus as SaleEligibilitySnapshot['deliveryStatus'],
      hasShippingAddress: row.shippingStreet != null,
      deliveryMethod: row.deliveryMethod,
    };
  }

  /**
   * S2/S3 — run a read-modify-write mutation under row-level locks.
   *
   * Opens one transaction, acquires `FOR UPDATE` locks on every requested
   * route (deterministic id order → deadlock-free), then loads each
   * aggregate from the locked transaction before handing it to `work`. The
   * lock guarantees the loaded snapshot cannot be superseded before this
   * mutation commits, which is exactly what a full-replacement `save`
   * needs: a bare transaction alone still lets two writers load the same
   * stale snapshot and commit it in sequence. A missing route (or a
   * foreign-tenant id) is a 404.
   */
  private async runWithRouteLocks<T>(
    tenantId: string,
    routeIds: string[],
    work: (routes: Map<string, DeliveryRoute>) => Promise<T>,
  ): Promise<T> {
    return this.repo.runInTransaction(async (tx) => {
      const uniqueIds = [...new Set(routeIds)];
      const missing = await this.repo.lockRoutesForUpdate({
        tx,
        tenantId,
        routeIds: uniqueIds,
      });
      if (missing.length > 0) {
        throw new DeliveryRouteNotFoundError(missing[0]);
      }
      const routes = new Map<string, DeliveryRoute>();
      for (const id of uniqueIds) {
        const route = await this.findByIdInTx(tx, tenantId, id);
        if (!route) {
          throw new DeliveryRouteNotFoundError(id);
        }
        routes.set(id, route);
      }
      return work(routes);
    });
  }

  /**
   * S3 — instance-level `read` + `update` check for a specific route.
   * Route managers hold unconditional rules, so the tagged subject passes;
   * a driver-only caller must match the `{ driverUserId }` condition on BOTH
   * actions (the response discloses the route projection, so update alone is
   * not sufficient). A denial is 403 (mirrors `PermissionsGuard` step 6b).
   */
  private assertInstancePermission(
    ability: AppAbility,
    driverUserId: string,
  ): void {
    const instance = caslSubject('DeliveryRoute', { driverUserId });
    // SAFETY: `caslSubject()` returns a tagged subject object; CASL's `can`
    // overload types the subject as `AppSubjects`, while the runtime matcher
    // only needs the `__caslSubjectType__` tag it added. The cast is a
    // type-only bridge and does not change runtime behavior.
    const typedInstance = instance as unknown as AppSubjects;
    if (
      !ability.can('read', typedInstance) ||
      !ability.can('update', typedInstance)
    ) {
      throw new InsufficientPermissionsError();
    }
  }

  /**
   * audit-decisions-r2 / T1 (S3) — the own-route start path: the route must
   * be assigned to the caller (explicit id match, defense in depth behind the
   * CASL `{ driverUserId }` condition on `start`), and the caller must be
   * able to read it (the response discloses the route). 403 otherwise.
   */
  private assertOwnRouteStart(
    ctx: DeliveryRouteRequestContext,
    driverUserId: string,
  ): void {
    const instance = caslSubject('DeliveryRoute', {
      driverUserId,
    }) as unknown as AppSubjects;
    if (
      driverUserId !== ctx.userId ||
      !ctx.ability.can('start', instance) ||
      !ctx.ability.can('read', instance)
    ) {
      throw new InsufficientPermissionsError();
    }
  }

  /**
   * D-4 — route MANAGEMENT (add stop, reorder, update/reassign, start,
   * cancel, delete, transfer) requires `create:DeliveryRoute`, the same
   * permission-derived route-manager discriminator the CASL factory uses
   * (never a role name). A driver-only caller keeps read of their own
   * routes, check-in, skip and stop payments. Checked before any lock or
   * write: denial is 403 with nothing written.
   */
  private assertRouteManager(ability: AppAbility): void {
    if (!ability.can('create', 'DeliveryRoute')) {
      throw new InsufficientPermissionsError();
    }
  }

  /** ENVIOS-01 — instance-level `read` check (detail endpoint). */
  private assertReadPermission(
    ability: AppAbility,
    driverUserId: string,
  ): void {
    const instance = caslSubject('DeliveryRoute', { driverUserId });
    // SAFETY: same type-only bridge as `assertInstancePermission`.
    if (!ability.can('read', instance as unknown as AppSubjects)) {
      throw new InsufficientPermissionsError();
    }
  }

  /** Same as requireRoute but uses the supplied transaction client. */
  private async findByIdInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    id: string,
  ): Promise<DeliveryRoute | null> {
    // Use the ambient transaction client through `tenantPrisma` so the
    // tenantId allowlist injection keeps working — the CLS-stored tx
    // pointer is honored by `getClient()` (see
    // `TenantPrismaService.getClient()`).
    void tx;
    return this.repo.findById({ tenantId, id });
  }

  /**
   * Run a route transition with bounded optimistic retries, one
   * transaction per attempt (ODD O1).
   *
   * Each attempt loads fresh state, evaluates the transition and commits it
   * through the conditional seam. A predicate miss aborts the attempt's
   * transaction through `StaleDeliveryRouteSnapshotError` — so no write of
   * the losing attempt survives — and the driver re-evaluates from the
   * winner's committed state. The budget is bounded; exhausting it surfaces
   * the existing `DELIVERY_ROUTE_INVALID_TRANSITION` (422) contract instead
   * of reporting a false success.
   */
  private async runTransitionWithStaleRetry(
    tenantId: string,
    routeId: string,
    attempt: (
      tx: Prisma.TransactionClient,
      before: DeliveryRoute,
    ) => Promise<void>,
  ): Promise<void> {
    for (let index = 0; index < MAX_ROUTE_TRANSITION_ATTEMPTS; index++) {
      try {
        await this.repo.runInTransaction(async (tx) => {
          const before = await this.findByIdInTx(tx, tenantId, routeId);
          if (!before) {
            throw new DeliveryRouteNotFoundError(routeId);
          }
          await attempt(tx, before);
        });
        return;
      } catch (error) {
        if (error instanceof StaleDeliveryRouteSnapshotError) continue;
        throw error;
      }
    }
    throw new DeliveryRouteInvalidTransitionError(
      'DeliveryRoute was updated concurrently; the transition could not be applied',
      { reason: 'CONCURRENT_UPDATE_CONFLICT', routeId },
    );
  }

  /** Map the conditional-commit outcome onto the existing wire contract:
   *  `missing` → 404, `stale` → abort this attempt for re-evaluation. */
  private assertTransitionCommitted(
    outcome: DeliveryRouteTransitionOutcome,
    routeId: string,
  ): void {
    if (outcome.kind === 'missing') {
      throw new DeliveryRouteNotFoundError(routeId);
    }
    if (outcome.kind === 'stale') {
      throw new StaleDeliveryRouteSnapshotError();
    }
  }

  /** Re-load the read model by id (throws 404 on miss). */
  private async requireReadModel(input: {
    tenantId: string;
    id: string;
  }): Promise<DeliveryRouteReadModel> {
    const row = await this.repo.findOneWithStops(input);
    if (!row) {
      throw new DeliveryRouteNotFoundError(input.id);
    }
    const [withCash] = await this.withPendingCash(input.tenantId, [row]);
    return withCash;
  }

  /**
   * audit-decisions-r2 / T7 (S9, owner L4) — attach the driver cash still
   * IN_HANDS per route. Every route response (read, list, and the close /
   * completion responses, which re-read through `requireReadModel`) carries
   * it; custody never blocks a transition.
   */
  private async withPendingCash(
    tenantId: string,
    rows: DeliveryRouteReadModel[],
  ): Promise<DeliveryRouteReadModel[]> {
    if (rows.length === 0) return rows;
    const pending = await this.repo.loadPendingCashByRoute({
      tenantId,
      routeIds: rows.map((row) => row.id),
    });
    return rows.map((row) => ({
      ...row,
      pendingCashCents: pending.get(row.id) ?? 0,
    }));
  }

  /** Type-safe wrapper around the optimizer — keeps the seam visible. */
  private async runOptimizer(
    input: OptimizeRouteInput,
  ): Promise<OptimizeRouteResult> {
    return this.optimizer.optimize(input);
  }

  /** Resolve the caller's tenant — the controller layer is gated by the
   *  `TenantContextGuard` so the value is always present here. */
  private requireTenantId(): string {
    const { tenantId, isSuperAdmin } = this.cls.get();
    if (!tenantId && !isSuperAdmin) {
      throw new InvalidArgumentError(
        'Tenant context required',
        'TENANT_CONTEXT_REQUIRED',
      );
    }
    if (!tenantId) {
      throw new InvalidArgumentError(
        'DeliveryRoute operations require an explicit tenant',
        'TENANT_CONTEXT_REQUIRED',
      );
    }
    return tenantId;
  }

  /** Map a read model into the wire DTO. ISO-string the dates; attach the
   *  timeline from `buildDeliveryRouteTimeline` (WU3). */
  private toResponseDto(
    row: DeliveryRouteReadModel,
    ability: AppAbility,
  ): DeliveryRouteResponseDto {
    return {
      id: row.id,
      status: row.status,
      driver: row.driver,
      startedAt: row.startedAt ? row.startedAt.toISOString() : null,
      completedAt: row.completedAt ? row.completedAt.toISOString() : null,
      cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : null,
      notes: row.notes,
      // S9 / L4 — pending driver cash of the route (never blocks closing).
      pendingCashCents: row.pendingCashCents ?? 0,
      stops: row.stops.map((stop) => ({
        id: stop.id,
        saleId: stop.saleId,
        saleFolio: stop.saleFolio,
        sortOrder: stop.sortOrder,
        status: stop.status,
        checkedInAt: stop.checkedInAt ? stop.checkedInAt.toISOString() : null,
        completedAt: stop.completedAt ? stop.completedAt.toISOString() : null,
        skippedReason: stop.skippedReason ?? null,
        skippedAt: stop.skippedAt ? stop.skippedAt.toISOString() : null,
        customer: stop.customer
          ? {
              id: stop.customer.id,
              name: stop.customer.name,
              email: stop.customer.email,
              // D24 — one staff phone serializer: masked without
              // `read:CustomerPhone` (the driver permission does not
              // unmask it by itself).
              phone: toStaffPhone(
                {
                  countryCode: stop.customer.phoneCountryCode ?? null,
                  phone: stop.customer.phone ?? null,
                },
                ability,
              ),
            }
          : null,
        shippingAddress: stop.shippingAddress,
        balance: stop.balance ?? null,
      })),
      // ENVIOS-06 — the persisted logged-in actors; never inferred from the
      // assigned driver (null for history before the actor columns).
      timeline: buildDeliveryRouteTimeline({
        createdAt: row.createdAt,
        startedAt: row.startedAt,
        completedAt: row.completedAt,
        cancelledAt: row.cancelledAt,
        actors: row.actors,
        stops: row.stops.map((stop) => ({
          id: stop.id,
          sortOrder: stop.sortOrder,
          status: stop.status,
          checkedInAt: stop.checkedInAt,
          completedAt: stop.completedAt,
          skippedAt: stop.skippedAt ?? null,
          skippedReason: stop.skippedReason ?? null,
          checkedInBy: stop.checkedInBy ?? null,
          skippedBy: stop.skippedBy ?? null,
        })),
      }),
    };
  }

  /**
   * Compose the next-stop outbox payload from the supplied tx client.
   *
   * Reads the next sale's `folio`, `customer.firstName`/`lastName`/
   * `email`, and `shippingAddress` so the Inngest function can render
   * the email body without re-querying. The email is a write-time
   * SNAPSHOT — the Inngest function re-resolves the authoritative
   * email at send-time via `ISaleCustomerEmailLookup`. The customer
   * name and address are pre-formatted (whitespace-cleaned) so the
   * template renders identically regardless of the DB state.
   *
   * Tenant scoping is enforced at the `where` clause; a vanished /
   * cross-tenant sale returns `null` projections and the payload
   * gracefully degrades (name/email/label all null → template still
   * renders with a generic greeting).
   *
   * The nested customer is re-checked against `tenantId` after the read
   * because the CLS extension only rewrites top-level models. Address
   * fields come directly from the tenant-owned sale snapshot.
   */
  private async composeNextStopPayload(
    tx: Prisma.TransactionClient,
    tenantId: string,
    route: DeliveryRoute,
    currentStopId: string,
    nextStopId: string,
    nextSaleId: string,
  ): Promise<DeliveryNextStopNotifyPayload> {
    // SAFETY: `Prisma.TransactionClient` and the tenant-scoped client expose
    // the same model delegates; the transaction client only omits the
    // client-level lifecycle methods this read never calls. The assertion
    // makes that shared delegate surface statically visible.
    const prisma = tx as unknown as ReturnType<
      TenantPrismaService['getClient']
    >;
    const sale = await prisma.sale.findFirst({
      where: { id: nextSaleId, tenantId },
      select: {
        folio: true,
        customer: {
          select: {
            tenantId: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
        ...shippingAddressSnapshotSelect,
      },
    });

    // Post-read tenant filter: Prisma cannot attach the tenant predicate to
    // these to-one selections, so a foreign-tenant child must be dropped
    // here instead of being snapshotted into the outbox payload.
    const projectedCustomer = sale?.customer ?? null;
    const customer =
      projectedCustomer && projectedCustomer.tenantId === tenantId
        ? projectedCustomer
        : null;
    const address = sale ? hydrateShippingAddress(sale) : null;
    const fullName = customer
      ? `${customer.firstName ?? ''}${
          customer.lastName ? ' ' + customer.lastName : ''
        }`.trim() || null
      : null;
    const email =
      customer?.email && customer.email.trim().length > 0
        ? customer.email.trim()
        : null;
    const addressLabel = address ? formatShippingAddress(address) : null;
    const occurredAt = new Date().toISOString();

    void route;
    void nextStopId;

    return {
      tenantId,
      routeId: route.id,
      currentStopId,
      nextStopId,
      nextSaleId,
      nextCustomerName: fullName,
      nextAddressLabel: addressLabel,
      nextCustomerEmail: email,
      idempotencyKey: computeDeliveryNextStopIdempotencyKey({
        tenantId,
        currentStopId,
      }),
      occurredAt,
    };
  }
}

/**
 * Format a sale shipping snapshot into a multi-line label suitable for
 * the email body. Returns `null` when every line would be empty
 * (defensive — the template's `nextAddressLabel` block is conditionally
 * rendered, so an all-empty label degrades gracefully).
 */
function formatShippingAddress(addr: {
  label: string | null;
  street: string | null;
  exteriorNumber: string | null;
  interiorNumber: string | null;
  neighborhood: string | null;
  zipCode: string | null;
  municipality: string | null;
  city: string | null;
  state: string | null;
}): string | null {
  const lines: string[] = [];
  if (addr.label && addr.label.trim().length > 0) {
    lines.push(addr.label.trim());
  }
  const streetLine = [
    addr.street,
    addr.exteriorNumber,
    addr.interiorNumber ? `Int. ${addr.interiorNumber}` : null,
  ]
    .filter((part): part is string => Boolean(part && part.trim().length > 0))
    .join(' ')
    .trim();
  if (streetLine.length > 0) lines.push(streetLine);
  const localityLine = [
    addr.neighborhood,
    addr.municipality,
    addr.city,
    addr.state,
  ]
    .filter((part): part is string => Boolean(part && part.trim().length > 0))
    .join(', ')
    .trim();
  if (localityLine.length > 0) lines.push(localityLine);
  if (addr.zipCode && addr.zipCode.trim().length > 0) {
    lines.push(`CP ${addr.zipCode.trim()}`);
  }
  return lines.length > 0 ? lines.join('\n') : null;
}
