/**
 * APPLICATION UNIT SPEC: DeliveryRoutesService — delivery-routes / WU2+WU3.
 *
 * Covers the use-case orchestration contract (tasks.md 3.12):
 *   - `checkInStop` transaction choreography: stop flip + Sale mirror
 *     (`markSaleDelivered` via the SALE_REPOSITORY port) inside one
 *     `repo.runInTransaction`; the next-stop outbox row (WU3) and the
 *     ids-only `delivery.thank_you.notify` row (DTE-6) are published
 *     inside the SAME transaction — next-stop first, thank-you after,
 *     the thank-you row also on the LAST stop.
 *   - `list` driver-only scoping via `request.ability.can('create',
 *     'DeliveryRoute')`.
 *   - `start` eligible → proceeds / DB conflict (P2002 race) →
 *     `DeliveryRouteSaleAlreadyInActiveRouteError` (409 domain contract).
 *   - Error mapping: not-found → 404 (`DeliveryRouteNotFoundError`),
 *     invalid transition → 422 (`DeliveryRouteInvalidTransitionError`).
 *
 * All ports (DELIVERY_ROUTE_REPOSITORY, SALE_REPOSITORY, ROUTE_OPTIMIZER,
 * OutboxWriterService) are Jest mocks — no real DB, no NestJS DI
 * container.
 */
import { Prisma } from '@prisma/client';
import {
  shippingAddressColumns,
  shippingAddressSnapshotSelect,
  type SnapshotRow,
} from '../../sales/infrastructure/shipping-address-snapshot.mapper';
import { randomUUID } from 'node:crypto';
import {
  DeliveryRoutesService,
  captureRouteTransitionExpectation,
  type DeliveryRouteRequestContext,
} from './delivery-routes.service';
import { DeliveryRoute } from '../domain/delivery-route.entity';
import {
  type DeliveryRouteReadModel,
  type IDeliveryRouteRepository,
} from '../domain/delivery-route.repository';
import { type ISaleRepository } from '../../sales/domain/sale.repository';
import { SaleNotDeliverableError } from '../../sales/domain/sale.errors';
import { type IRouteOptimizer } from '../domain/ports/route-optimizer.port';
import {
  DeliveryRouteInvalidTransitionError,
  DeliveryRouteNotFoundError,
  DeliveryRouteSaleAlreadyInActiveRouteError,
  DeliveryRouteSaleNotEligibleError,
} from '../domain/delivery-route.errors';
import {
  BusinessRuleViolationError,
  EntityNotFoundError,
  InsufficientPermissionsError,
} from '../../shared/domain/domain-error';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { ClsService } from 'nestjs-cls';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import type { OutboxWriterService } from '../../shared/outbox/outbox-writer.service';
import {
  DELIVERY_NEXT_STOP_NOTIFY_EVENT_TYPE,
  computeDeliveryNextStopIdempotencyKey,
} from '../outbox/delivery-route-outbox.types';
import { DELIVERY_THANK_YOU_OUTBOX_TYPE } from '../inngest/delivery-thank-you.event';

const TENANT_ID = 'tenant-1';
const OTHER_TENANT_ID = 'tenant-2';
const USER_ID = 'driver-1';
const NOW = new Date('2026-08-01T12:00:00.000Z');

/** Build a real ACTIVE/DRAFT aggregate — the aggregate is production code,
 *  only the ports are mocked. */
const makeRoute = async (
  saleIds: string[],
  status: 'DRAFT' | 'ACTIVE' = 'ACTIVE',
): Promise<DeliveryRoute> => {
  const route = await DeliveryRoute.create({
    tenantId: TENANT_ID,
    driverUserId: USER_ID,
    saleIds,
    checkSaleEligibility: jest.fn(async () => ({
      deliveryStatus: 'PENDING' as const,
      hasShippingAddress: true,
    })),
    now: NOW,
  });
  if (status === 'ACTIVE') {
    route.start({ now: NOW });
  }
  return route;
};

/** Lazy read-model projection — snapshots the aggregate's current state at
 *  call time so post-mutation reads (e.g. after auto-complete) are accurate. */
const readModelFor = (route: DeliveryRoute): DeliveryRouteReadModel => ({
  id: route.id,
  tenantId: route.tenantId,
  driverUserId: route.driverUserId,
  status: route.status,
  startedAt: route.startedAt,
  completedAt: route.completedAt,
  cancelledAt: route.cancelledAt,
  notes: route.notes,
  createdAt: route.createdAt,
  updatedAt: route.updatedAt,
  driver: {
    id: route.driverUserId,
    name: 'Driver One',
    email: 'driver@example.com',
  },
  stops: route.stops.map((stop) => ({
    id: stop.id,
    saleId: stop.saleId,
    saleFolio: `F-${stop.sortOrder + 1}`,
    sortOrder: stop.sortOrder,
    status: stop.status,
    checkedInAt: stop.checkedInAt,
    completedAt: stop.completedAt,
    skippedReason: stop.skippedReason,
    customer: null,
    shippingAddress: null,
    balance: null,
  })),
});

/**
 * Minimal in-memory sale projection used by the next-stop payload composer.
 * The customer is nullable and carries its own tenant id. Address fields
 * come from the sale snapshot; a missing snapshot exercises graceful
 * degradation without consulting a customer address.
 */
type SaleCustomerProjection = {
  tenantId: string;
  firstName: string;
  lastName: string;
  email: string;
};

type SaleProjection = Partial<SnapshotRow> & {
  folio: string;
  customer: SaleCustomerProjection | null;
};

const saleProjection = (
  saleId: string,
  childTenantIds: {
    customerTenantId?: string;
    addressTenantId?: string;
  } = {},
): SaleProjection => ({
  ...shippingAddressColumns(
    childTenantIds.addressTenantId &&
      childTenantIds.addressTenantId !== TENANT_ID
      ? null
      : {
          street: 'Av. Reforma',
          exteriorNumber: '123',
          interiorNumber: null,
          zipCode: '06600',
          neighborhood: 'Centro',
          municipality: 'Cuauhtémoc',
          city: 'CDMX',
          state: 'CDMX',
          label: null,
          visualReferences: null,
          carrierPhone: null,
          latitude: null,
          longitude: null,
        },
  ),
  folio: `F-${saleId}`,
  customer: {
    tenantId: childTenantIds.customerTenantId ?? TENANT_ID,
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: `${saleId}@example.com`,
  },
});

const makeService = (
  overrides: {
    repo?: Partial<IDeliveryRouteRepository>;
    saleRepo?: Partial<Pick<ISaleRepository, 'markSaleDelivered'>>;
    outboxWriter?: Partial<Pick<OutboxWriterService, 'publish'>>;
    saleProjectionMap?: Map<string, SaleProjection | null>;
  } = {},
) => {
  const tx = {} as Prisma.TransactionClient;
  const projectionMap =
    overrides.saleProjectionMap ?? new Map<string, SaleProjection | null>();
  // Default: every sale returns a populated projection.
  if (!overrides.saleProjectionMap) {
    projectionMap.set('sale-1', saleProjection('sale-1'));
    projectionMap.set('sale-2', saleProjection('sale-2'));
  }

  const txPrisma = {
    sale: {
      // `where` is matched by id only; `select` is retained so specs can
      // assert the exact submitted projection (tenant ids included).
      findFirst: jest.fn(
        async ({
          where,
        }: {
          where: { id: string; tenantId?: string };
          select?: unknown;
        }) => {
          return projectionMap.get(where.id) ?? null;
        },
      ),
    },
  };

  const repo = {
    save: jest.fn(async (r: DeliveryRoute) => r),
    commitTransition: jest.fn(() =>
      Promise.resolve({ kind: 'committed' as const }),
    ),
    findById: jest.fn(async () => null),
    findOneWithStops: jest.fn(async () => null),
    list: jest.fn(async () => []),
    // S9 — no driver cash pending by default.
    loadPendingCashByRoute: jest.fn(() => Promise.resolve(new Map())),
    // Default: every requested route is lockable (no 404). S3 specs that
    // exercise the missing-destination path override this.
    lockRoutesForUpdate: jest.fn(() => Promise.resolve([] as string[])),
    runInTransaction: jest.fn(
      async (work: (t: Prisma.TransactionClient) => Promise<unknown>) =>
        work({ ...tx, ...txPrisma } as unknown as Prisma.TransactionClient),
    ),
    ...overrides.repo,
  } as jest.Mocked<IDeliveryRouteRepository>;
  const saleRepo = {
    markSaleDelivered: jest.fn(() =>
      Promise.resolve({ kind: 'delivered' as const }),
    ),
    ...overrides.saleRepo,
  } as jest.Mocked<Pick<ISaleRepository, 'markSaleDelivered'>>;
  const optimizer = { optimize: jest.fn() } as jest.Mocked<IRouteOptimizer>;
  const tenantPrisma = {
    getClient: () => txPrisma,
  } as unknown as TenantPrismaService;
  const cls = {
    get: jest.fn(() => ({ tenantId: TENANT_ID, isSuperAdmin: false })),
  } as unknown as ClsService<TenantClsStore>;
  const outboxWriter = {
    publish: jest.fn(async () => undefined),
    ...overrides.outboxWriter,
  } as jest.Mocked<Pick<OutboxWriterService, 'publish'>>;

  const service = new DeliveryRoutesService(
    repo,
    saleRepo as never,
    optimizer,
    tenantPrisma,
    cls,
    outboxWriter as unknown as OutboxWriterService,
  );
  return { service, repo, saleRepo, cls, tx, txPrisma, outboxWriter };
};

// ENVIOS-01 — route-scoped use cases now enforce instance ownership, so the
// default caller is a route manager (every instance check passes). Specs
// that exercise driver-only scoping pass their own `can`.
const makeCtx = (
  can: jest.Mock = jest.fn(() => true),
): DeliveryRouteRequestContext => ({
  userId: USER_ID,
  ability: { can } as unknown as AppAbility,
});

/** The mocked outbox seam shared by the plain-mock specs. */
type DeliveryRoutesOutboxWriter = jest.Mocked<
  Pick<OutboxWriterService, 'publish'>
>;

/** Publish calls for the WU3 next-stop row (order preserved). */
const nextStopPublishes = (writer: DeliveryRoutesOutboxWriter) =>
  writer.publish.mock.calls.filter(
    (call) => call[4] === DELIVERY_NEXT_STOP_NOTIFY_EVENT_TYPE,
  );

/** Publish calls for the DTE-6 thank-you row (order preserved). */
const thankYouPublishes = (writer: DeliveryRoutesOutboxWriter) =>
  writer.publish.mock.calls.filter(
    (call) => call[4] === DELIVERY_THANK_YOU_OUTBOX_TYPE,
  );

// ───────────────────────────────────────────────────────────────────────
// ODD O1 — stateful concurrency harness.
//
// `InMemoryDeliveryRouteStore` models one tenant's persisted
// `delivery_routes` row plus its `delivery_route_stops` rows and the two
// write seams the service can reach during check-in / cancel:
//
//   - `save`             full aggregate replacement (last writer wins)
//   - `commitTransition` tenant-qualified conditional compare-and-commit
//
// `interleaveOnce(hook)` scripts a COMPETING writer that lands between the
// candidate request's load and its commit, so the specs reproduce genuine
// stale snapshots instead of mocks that always return the desired result.
// The store also snapshots/restores on a thrown transaction callback, so a
// rolled-back attempt cannot leak partial writes into the retry.
// ───────────────────────────────────────────────────────────────────────

type PersistedRouteProjection = ReturnType<DeliveryRoute['toPersistence']>;
type PersistedRouteRow = Omit<PersistedRouteProjection, 'stops'>;
type PersistedStopRow = PersistedRouteProjection['stops'][number];

/** Snapshot identity a caller loaded and evaluated before mutating. */
type RouteStateExpectation = {
  status: PersistedRouteRow['status'];
  startedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  updatedAt: Date;
  stops: Array<{
    id: string;
    status: PersistedStopRow['status'];
    checkedInAt: Date | null;
    completedAt: Date | null;
    activeRouteId: string | null;
  }>;
};

const sameTimestamp = (a: Date | null, b: Date | null): boolean =>
  a === b || (a !== null && b !== null && a.getTime() === b.getTime());

const routeMatchesExpectation = (
  row: PersistedRouteRow,
  expected: RouteStateExpectation,
): boolean =>
  row.status === expected.status &&
  sameTimestamp(row.startedAt, expected.startedAt) &&
  sameTimestamp(row.completedAt, expected.completedAt) &&
  sameTimestamp(row.cancelledAt, expected.cancelledAt) &&
  sameTimestamp(row.updatedAt, expected.updatedAt);

const stopMatchesExpectation = (
  row: PersistedStopRow,
  expected: RouteStateExpectation['stops'][number],
): boolean =>
  row.status === expected.status &&
  sameTimestamp(row.checkedInAt, expected.checkedInAt) &&
  sameTimestamp(row.completedAt, expected.completedAt) &&
  row.activeRouteId === expected.activeRouteId;

const stopProjectionChanged = (
  prior: RouteStateExpectation['stops'][number],
  next: PersistedStopRow,
): boolean =>
  prior.status !== next.status ||
  !sameTimestamp(prior.checkedInAt, next.checkedInAt) ||
  !sameTimestamp(prior.completedAt, next.completedAt) ||
  prior.activeRouteId !== next.activeRouteId;

const stateExpectationOf = captureRouteTransitionExpectation;

/** Undo entry recorded while a transaction is open — rollback restores
 *  only what THAT transaction wrote, so an externally committed competing
 *  writer keeps its state (mirrors real per-transaction rollback). */
type TxJournalEntry =
  | { kind: 'route'; previous: PersistedRouteRow }
  | { kind: 'stop'; stopId: string; previous: PersistedStopRow | null }
  | { kind: 'outbox'; previousLength: number };

class InMemoryDeliveryRouteStore {
  private routeRow: PersistedRouteRow;
  private stopRows: PersistedStopRow[];
  private interleave:
    | ((store: InMemoryDeliveryRouteStore) => Promise<void> | void)
    | null = null;
  private transactionClient: Prisma.TransactionClient | null = null;
  private txJournal: TxJournalEntry[] | null = null;
  private externalWriterActive = false;
  /** Every conditional-commit invocation, including stale/retried ones. */
  commitAttempts = 0;
  /** Makes every conditional commit report `stale` (budget-exhaustion path). */
  forceStaleCommits = false;
  readonly outboxRows: Array<{
    eventType: string;
    aggregateType: string;
    aggregateId: string;
    payload: Record<string, unknown>;
  }> = [];

  constructor(route: DeliveryRoute) {
    const { stops, ...routeRow } = route.toPersistence();
    this.routeRow = routeRow;
    this.stopRows = stops.map((stop) => ({ ...stop }));
  }

  attachTransactionClient(client: Prisma.TransactionClient): void {
    this.transactionClient = client;
  }

  interleaveOnce(
    hook: (store: InMemoryDeliveryRouteStore) => Promise<void> | void,
  ): void {
    this.interleave = hook;
  }

  persistedRows(): { route: PersistedRouteRow; stops: PersistedStopRow[] } {
    return {
      route: { ...this.routeRow },
      stops: this.stopRows.map((stop) => ({ ...stop })),
    };
  }

  outboxKeysFor(stopId: string): string[] {
    return this.outboxRows
      .filter(
        (row) =>
          row.eventType === DELIVERY_NEXT_STOP_NOTIFY_EVENT_TYPE &&
          row.payload.currentStopId === stopId,
      )
      .map((row) => row.payload.idempotencyKey as string);
  }

  /** Ids-only thank-you payloads recorded for one completed stop. */
  thankYouRowsFor(stopId: string): Array<Record<string, unknown>> {
    return this.outboxRows
      .filter(
        (row) =>
          row.eventType === DELIVERY_THANK_YOU_OUTBOX_TYPE &&
          row.payload.stopId === stopId,
      )
      .map((row) => row.payload);
  }

  recordOutbox(row: {
    eventType: string;
    aggregateType: string;
    aggregateId: string;
    payload: Record<string, unknown>;
  }): void {
    if (!this.externalWriterActive) {
      this.txJournal?.push({
        kind: 'outbox',
        previousLength: this.outboxRows.length,
      });
    }
    this.outboxRows.push(row);
  }

  aggregate(): DeliveryRoute {
    return DeliveryRoute.fromPersistence({
      ...this.routeRow,
      stops: this.stopRows.map((stop) => ({ ...stop })),
    });
  }

  findById(input: {
    tenantId: string;
    id: string;
  }): Promise<DeliveryRoute | null> {
    if (
      this.routeRow.tenantId !== input.tenantId ||
      this.routeRow.id !== input.id
    ) {
      return Promise.resolve(null);
    }
    return Promise.resolve(this.aggregate());
  }

  readModel(input: {
    tenantId: string;
    id: string;
  }): DeliveryRouteReadModel | null {
    if (
      this.routeRow.tenantId !== input.tenantId ||
      this.routeRow.id !== input.id
    ) {
      return null;
    }
    return {
      id: this.routeRow.id,
      tenantId: this.routeRow.tenantId,
      driverUserId: this.routeRow.driverUserId,
      status: this.routeRow.status,
      startedAt: this.routeRow.startedAt,
      completedAt: this.routeRow.completedAt,
      cancelledAt: this.routeRow.cancelledAt,
      notes: this.routeRow.notes,
      createdAt: this.routeRow.createdAt,
      updatedAt: this.routeRow.updatedAt,
      driver: {
        id: this.routeRow.driverUserId,
        name: 'Driver One',
        email: 'driver@example.com',
      },
      stops: [...this.stopRows]
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((stop) => ({
          id: stop.id,
          saleId: stop.saleId,
          saleFolio: `F-${stop.sortOrder + 1}`,
          sortOrder: stop.sortOrder,
          status: stop.status,
          checkedInAt: stop.checkedInAt,
          completedAt: stop.completedAt,
          skippedReason: stop.skippedReason,
          customer: null,
          shippingAddress: null,
          balance: null,
        })),
    };
  }

  /** Unconditional aggregate replacement — the pre-O1 seam. */
  async save(route: DeliveryRoute): Promise<DeliveryRoute> {
    await this.fireInterleave();
    const { stops, ...routeRow } = route.toPersistence();
    this.journalRouteWrite();
    this.journalAllStops();
    this.routeRow = routeRow;
    this.stopRows = stops.map((stop) => ({ ...stop }));
    return this.aggregate();
  }

  /** Tenant-qualified conditional compare-and-commit — the O1 seam. */
  async commitTransition(input: {
    tenantId: string;
    routeId: string;
    expected: RouteStateExpectation;
    next: DeliveryRoute;
  }): Promise<{ kind: 'committed' | 'stale' | 'missing' }> {
    this.commitAttempts++;
    await this.fireInterleave();
    if (this.forceStaleCommits) {
      return { kind: 'stale' };
    }
    if (
      this.routeRow.tenantId !== input.tenantId ||
      this.routeRow.id !== input.routeId
    ) {
      return { kind: 'missing' };
    }
    if (!routeMatchesExpectation(this.routeRow, input.expected)) {
      return { kind: 'stale' };
    }

    const expectedStops = new Map(
      input.expected.stops.map((stop) => [stop.id, stop]),
    );
    const changes: Array<{ stopId: string; data: PersistedStopRow }> = [];
    for (const stop of input.next.stops) {
      const prior = expectedStops.get(stop.id);
      if (!prior) continue;
      const data = stop.toPersistence();
      if (!stopProjectionChanged(prior, data)) continue;
      const persisted = this.stopRows.find((row) => row.id === stop.id);
      if (!persisted || !stopMatchesExpectation(persisted, prior)) {
        return { kind: 'stale' };
      }
      changes.push({ stopId: stop.id, data });
    }

    this.journalRouteWrite();
    this.routeRow = input.next.toPersistence();
    for (const change of changes) {
      const index = this.stopRows.findIndex((row) => row.id === change.stopId);
      this.journalStopWrite(change.stopId);
      this.stopRows[index] = change.data;
    }
    this.reconcileCompletionFromPersistedStops();
    return { kind: 'committed' };
  }

  async runInTransaction<T>(
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    if (!this.transactionClient) {
      throw new Error('harness: transaction client was not attached');
    }
    const previousJournal = this.txJournal;
    const journal: TxJournalEntry[] = [];
    this.txJournal = journal;
    try {
      return await work(this.transactionClient);
    } catch (error) {
      // Model the enclosing transaction's rollback: undo ONLY the writes
      // this transaction made, so a competing writer that committed in
      // between keeps its state.
      this.applyRollback(journal);
      throw error;
    } finally {
      this.txJournal = previousJournal;
    }
  }

  /**
   * Route auto-completion decided from the PERSISTED stop set (not from a
   * caller snapshot): an ACTIVE route with zero pending stops becomes
   * COMPLETED and its ADR-7 markers are cleared.
   */
  private reconcileCompletionFromPersistedStops(): void {
    const pending = this.stopRows.filter(
      (stop) => stop.status === 'PENDING' || stop.status === 'IN_PROGRESS',
    );
    if (pending.length > 0) return;
    if (this.routeRow.status === 'ACTIVE') {
      this.journalRouteWrite();
      this.routeRow.status = 'COMPLETED';
      this.routeRow.completedAt = new Date(
        this.routeRow.updatedAt.getTime() + 1,
      );
    }
    for (const stop of this.stopRows) {
      if (stop.activeRouteId === null) continue;
      this.journalStopWrite(stop.id);
      stop.activeRouteId = null;
    }
  }

  private journalRouteWrite(): void {
    if (!this.txJournal || this.externalWriterActive) return;
    this.txJournal.push({ kind: 'route', previous: { ...this.routeRow } });
  }

  private journalAllStops(): void {
    for (const stop of this.stopRows) this.journalStopWrite(stop.id);
  }

  private journalStopWrite(stopId: string): void {
    if (!this.txJournal || this.externalWriterActive) return;
    const current = this.stopRows.find((row) => row.id === stopId) ?? null;
    this.txJournal.push({
      kind: 'stop',
      stopId,
      previous: current ? { ...current } : null,
    });
  }

  private applyRollback(journal: TxJournalEntry[]): void {
    for (const entry of [...journal].reverse()) {
      if (entry.kind === 'route') {
        this.routeRow = entry.previous;
        continue;
      }
      if (entry.kind === 'outbox') {
        this.outboxRows.length = entry.previousLength;
        continue;
      }
      const index = this.stopRows.findIndex((row) => row.id === entry.stopId);
      if (entry.previous === null) {
        if (index >= 0) this.stopRows.splice(index, 1);
      } else if (index >= 0) {
        this.stopRows[index] = entry.previous;
      }
    }
  }

  private async fireInterleave(): Promise<void> {
    const hook = this.interleave;
    if (!hook) return;
    this.interleave = null;
    // The competing writer commits in its OWN transaction: its writes are
    // never part of the candidate's journal and survive the candidate's
    // rollback.
    this.externalWriterActive = true;
    try {
      await hook(this);
    } finally {
      this.externalWriterActive = false;
    }
  }
}

/** A competing check-in performed by an independent writer against the
 *  store's own read-modify-commit path. */
const runCompetingCheckIn = async (
  store: InMemoryDeliveryRouteStore,
  routeId: string,
  stopId: string,
  at: Date,
): Promise<void> => {
  const route = await store.findById({ tenantId: TENANT_ID, id: routeId });
  if (!route) throw new Error('competing check-in: route not visible');
  const expected = stateExpectationOf(route);
  const wasPending =
    route.stops.find((stop) => stop.id === stopId)?.status === 'PENDING';
  const checkIn = route.checkInStop({ stopId, now: at });
  const outcome = await store.commitTransition({
    tenantId: TENANT_ID,
    routeId,
    expected,
    next: route,
  });
  if (outcome.kind !== 'committed') {
    throw new Error(`competing check-in did not commit (${outcome.kind})`);
  }
  if (wasPending && checkIn.nextStop) {
    store.recordOutbox({
      eventType: DELIVERY_NEXT_STOP_NOTIFY_EVENT_TYPE,
      aggregateType: 'DeliveryRoute',
      aggregateId: routeId,
      payload: {
        idempotencyKey: computeDeliveryNextStopIdempotencyKey({
          tenantId: TENANT_ID,
          currentStopId: checkIn.completedStop.id,
        }),
        currentStopId: checkIn.completedStop.id,
      },
    });
  }
  if (wasPending) {
    store.recordOutbox({
      eventType: DELIVERY_THANK_YOU_OUTBOX_TYPE,
      aggregateType: 'DeliveryRoute',
      aggregateId: routeId,
      payload: {
        tenantId: TENANT_ID,
        saleId: checkIn.completedStop.saleId,
        routeId,
        stopId: checkIn.completedStop.id,
      },
    });
  }
};

/** A competing valid cancellation performed by an independent writer. */
const runCompetingCancel = async (
  store: InMemoryDeliveryRouteStore,
  routeId: string,
  at: Date,
): Promise<void> => {
  const route = await store.findById({ tenantId: TENANT_ID, id: routeId });
  if (!route) throw new Error('competing cancel: route not visible');
  const expected = stateExpectationOf(route);
  route.cancel({ now: at });
  const outcome = await store.commitTransition({
    tenantId: TENANT_ID,
    routeId,
    expected,
    next: route,
  });
  if (outcome.kind !== 'committed') {
    throw new Error(`competing cancel did not commit (${outcome.kind})`);
  }
};

/** Wire the stateful store into the service under test. `failOnEventType`
 *  lets a spec force a publish rejection to exercise tx rollback. */
const makeStoreService = (
  store: InMemoryDeliveryRouteStore,
  overrides: { failOnEventType?: string } = {},
) => {
  const built = makeService({
    repo: {
      save: (route: DeliveryRoute) => store.save(route),
      findById: (input: { tenantId: string; id: string }) =>
        store.findById(input),
      findOneWithStops: (input: { tenantId: string; id: string }) =>
        Promise.resolve(store.readModel(input)),
      runInTransaction: <T>(
        work: (tx: Prisma.TransactionClient) => Promise<T>,
      ) => store.runInTransaction(work),
      lockRoutesForUpdate: async (input: {
        tx: Prisma.TransactionClient;
        tenantId: string;
        routeIds: string[];
      }) => {
        void input.tx;
        const missing: string[] = [];
        for (const id of new Set(input.routeIds)) {
          const found = await store.findById({
            tenantId: input.tenantId,
            id,
          });
          if (!found) missing.push(id);
        }
        return missing.sort((a, b) => a.localeCompare(b));
      },
      commitTransition: (input: {
        tx: Prisma.TransactionClient;
        tenantId: string;
        routeId: string;
        expected: RouteStateExpectation;
        next: DeliveryRoute;
      }) => store.commitTransition(input),
    },
    outboxWriter: {
      publish: ((...args: unknown[]) => {
        const eventType = args[4] as string;
        store.recordOutbox({
          eventType,
          aggregateType: args[2] as string,
          aggregateId: args[3] as string,
          payload: args[5] as Record<string, unknown>,
        });
        if (overrides.failOnEventType === eventType) {
          throw new Error(`outbox publish failed for ${eventType}`);
        }
      }) as unknown as OutboxWriterService['publish'],
    },
  });
  store.attachTransactionClient(
    built.txPrisma as unknown as Prisma.TransactionClient,
  );
  return built;
};

describe('DeliveryRoutesService (delivery-routes / WU2+WU3)', () => {
  describe('checkInStop — transaction orchestration', () => {
    it('Given an ACTIVE route with a next stop, when a stop is checked in, then the stop flip, the Sale mirror, and the next-stop outbox row all happen inside one transaction', async () => {
      const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
      const { service, repo, saleRepo, outboxWriter, txPrisma } = makeService({
        repo: {
          findById: jest.fn(async () => route),
          findOneWithStops: jest.fn(async () => readModelFor(route)),
        },
      });

      const dto = await service.checkInStop(
        makeCtx(),
        route.id,
        route.stops[0].id,
      );

      expect(repo.runInTransaction).toHaveBeenCalledTimes(1);
      expect(saleRepo.markSaleDelivered).toHaveBeenCalledTimes(1);
      // The route write is a tenant-qualified CONDITIONAL commit against
      // the snapshot loaded inside the transaction (ODD O1) and is applied
      // BEFORE the sale mirror write.
      expect(repo.commitTransition).toHaveBeenCalledTimes(1);
      const commitArgs = repo.commitTransition.mock.calls[0][0];
      expect(commitArgs.tx).toEqual(txPrisma);
      expect(commitArgs.tenantId).toBe(TENANT_ID);
      expect(commitArgs.routeId).toBe(route.id);
      expect(commitArgs.next).toBe(route);
      // The expectation captures the PRE-mutation state of the snapshot.
      expect(commitArgs.expected.status).toBe('ACTIVE');
      expect(
        commitArgs.expected.stops.find((s) => s.id === route.stops[0].id)
          ?.status,
      ).toBe('PENDING');
      expect(commitArgs.expected.updatedAt).toEqual(NOW);
      // The conditional route commit still runs BEFORE the sale mirror.
      expect(repo.commitTransition.mock.invocationCallOrder[0]).toBeLessThan(
        saleRepo.markSaleDelivered.mock.invocationCallOrder[0],
      );
      // The unconditional full replacement is no longer used on this path.
      expect(repo.save).not.toHaveBeenCalled();
      // Stop flip + route still ACTIVE with a next stop.
      expect(route.stops[0].status).toBe('COMPLETED');
      expect(route.status).toBe('ACTIVE');

      // TWO rows in the SAME transaction: the next-stop row FIRST, then the
      // ids-only thank-you row for the stop just completed.
      expect(outboxWriter.publish).toHaveBeenCalledTimes(2);
      expect(nextStopPublishes(outboxWriter)).toHaveLength(1);
      expect(thankYouPublishes(outboxWriter)).toHaveLength(1);
      expect(outboxWriter.publish.mock.invocationCallOrder[0]).toBeLessThan(
        outboxWriter.publish.mock.invocationCallOrder[1],
      );
      const callArgs = outboxWriter.publish.mock.calls[0];
      expect(callArgs[4]).toBe('delivery.next_stop.notify');
      expect(callArgs[0]).toEqual(txPrisma); // tx client (same as the runInTransaction callback's tx)
      expect(callArgs[1]).toBe(TENANT_ID);
      expect(callArgs[2]).toBe('DeliveryRoute');
      expect(callArgs[3]).toBe(route.id);
      expect(callArgs[4]).toBe('delivery.next_stop.notify');
      const payload = callArgs[5] as {
        tenantId: string;
        routeId: string;
        currentStopId: string;
        nextStopId: string;
        nextSaleId: string;
        nextCustomerName: string;
        nextCustomerEmail: string;
        nextAddressLabel: string;
        idempotencyKey: string;
        occurredAt: string;
      };
      expect(payload.tenantId).toBe(TENANT_ID);
      expect(payload.routeId).toBe(route.id);
      expect(payload.currentStopId).toBe(route.stops[0].id);
      expect(payload.nextStopId).toBe(route.stops[1].id);
      expect(payload.nextSaleId).toBe('sale-2');
      expect(payload.nextCustomerName).toBe('Ada Lovelace');
      expect(payload.nextCustomerEmail).toBe('sale-2@example.com');
      expect(payload.nextAddressLabel).toContain('Av. Reforma');
      expect(payload.idempotencyKey).toBe(`${TENANT_ID}:${route.stops[0].id}`);
      expect(typeof payload.occurredAt).toBe('string');

      // Thank-you row: SAME tx, SAME aggregate, committed ids-only contract.
      const thankYouCall = outboxWriter.publish.mock.calls[1];
      expect(thankYouCall[0]).toEqual(txPrisma);
      expect(thankYouCall[1]).toBe(TENANT_ID);
      expect(thankYouCall[2]).toBe('DeliveryRoute');
      expect(thankYouCall[3]).toBe(route.id);
      expect(thankYouCall[4]).toBe(DELIVERY_THANK_YOU_OUTBOX_TYPE);
      const thankYouPayload = thankYouCall[5];
      expect(thankYouPayload).toEqual({
        tenantId: TENANT_ID,
        saleId: 'sale-1',
        routeId: route.id,
        stopId: route.stops[0].id,
      });
      // Ids only — no email, name, amount or address may ride the event.
      expect(Object.keys(thankYouPayload as object).sort()).toEqual([
        'routeId',
        'saleId',
        'stopId',
        'tenantId',
      ]);

      expect(dto.status).toBe('ACTIVE');
      expect(dto.timeline.length).toBeGreaterThan(0);
    });

    it('Given an ACTIVE route, when its last stop is checked in, then the route auto-completes and emits EXACTLY ONE thank-you row (no next stop)', async () => {
      const route = await makeRoute(['sale-1'], 'ACTIVE');
      const { service, repo, saleRepo, outboxWriter } = makeService({
        repo: {
          findById: jest.fn(async () => route),
          findOneWithStops: jest.fn(async () => readModelFor(route)),
        },
      });

      const dto = await service.checkInStop(
        makeCtx(),
        route.id,
        route.stops[0].id,
      );

      expect(route.status).toBe('COMPLETED');
      expect(saleRepo.markSaleDelivered).toHaveBeenCalledTimes(1);
      expect(repo.commitTransition).toHaveBeenCalledTimes(1);
      expect(repo.save).not.toHaveBeenCalled();
      // No next stop ⇒ no next-stop row, but the last stop STILL gets
      // exactly one ids-only thank-you row in the same transaction.
      expect(nextStopPublishes(outboxWriter)).toHaveLength(0);
      expect(outboxWriter.publish).toHaveBeenCalledTimes(1);
      const thankYouCall = outboxWriter.publish.mock.calls[0];
      expect(thankYouCall[4]).toBe(DELIVERY_THANK_YOU_OUTBOX_TYPE);
      expect(thankYouCall[5]).toEqual({
        tenantId: TENANT_ID,
        saleId: 'sale-1',
        routeId: route.id,
        stopId: route.stops[0].id,
      });
      expect(dto.status).toBe('COMPLETED');
    });

    it('Given a check-in replay (already-COMPLETED stop), when the service is called again, then the aggregate is a no-op AND neither the next-stop nor the thank-you row is duplicated', async () => {
      const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
      const { service, outboxWriter } = makeService({
        repo: {
          findById: jest.fn(async () => route),
          findOneWithStops: jest.fn(async () => readModelFor(route)),
        },
      });

      await service.checkInStop(makeCtx(), route.id, route.stops[0].id);
      expect(nextStopPublishes(outboxWriter)).toHaveLength(1);
      expect(thankYouPublishes(outboxWriter)).toHaveLength(1);

      // Second call on the SAME already-COMPLETED stop — aggregate
      // returns the existing state (idempotent) and emits no second row of
      // either type (the producer is gated on `wasPending`).
      await service.checkInStop(makeCtx(), route.id, route.stops[0].id);
      expect(nextStopPublishes(outboxWriter)).toHaveLength(1);
      expect(thankYouPublishes(outboxWriter)).toHaveLength(1);
    });

    it('Given a vanished sale (the conditional write classified `missing`), when a stop is checked in, then the service maps it to DeliveryRouteNotFoundError (404 semantics) and the outbox row is NOT published', async () => {
      const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
      const { service, repo, saleRepo, outboxWriter } = makeService({
        repo: { findById: jest.fn(async () => route) },
        saleRepo: {
          markSaleDelivered: jest.fn(() =>
            Promise.resolve({ kind: 'missing' as const }),
          ),
        },
      });

      const error = await service
        .checkInStop(makeCtx(), route.id, route.stops[0].id)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DeliveryRouteNotFoundError);
      expect(error).toBeInstanceOf(EntityNotFoundError);
      expect(saleRepo.markSaleDelivered).toHaveBeenCalledTimes(1);
      // The conditional route write is issued first and rolls back with the
      // enclosing transaction when the sale-side outcome aborts it.
      expect(repo.commitTransition).toHaveBeenCalledTimes(1);
      // The tx aborted — no outbox row was committed.
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    it('Given a sale that lost the transition to a concurrent cancellation (`not_deliverable`), when a stop is checked in, then the service throws SaleNotDeliverableError (422) BEFORE the route save and the outbox publish', async () => {
      const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
      const { service, repo, saleRepo, outboxWriter } = makeService({
        repo: { findById: jest.fn(async () => route) },
        saleRepo: {
          markSaleDelivered: jest.fn(() =>
            Promise.resolve({ kind: 'not_deliverable' as const }),
          ),
        },
      });

      const error = await service
        .checkInStop(makeCtx(), route.id, route.stops[0].id)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(SaleNotDeliverableError);
      expect(error).toBeInstanceOf(BusinessRuleViolationError);
      expect((error as SaleNotDeliverableError).code).toBe(
        'SALE_NOT_DELIVERABLE',
      );
      // The write predicate is tenant-qualified at the call site.
      expect(saleRepo.markSaleDelivered).toHaveBeenCalledWith(
        expect.anything(),
        {
          tenantId: TENANT_ID,
          saleId: 'sale-1',
        },
      );
      // A lost transition aborts before the outbox row; the conditional
      // route write of this attempt rolls back with the transaction.
      expect(repo.commitTransition).toHaveBeenCalledTimes(1);
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    it('Given an already-DELIVERED sale (conditional-write replay), when the stop is checked in, then the service still completes the stop and publishes exactly one next-stop row', async () => {
      const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
      const { service, repo, saleRepo, outboxWriter } = makeService({
        repo: {
          findById: jest.fn(async () => route),
          findOneWithStops: jest.fn(async () => readModelFor(route)),
        },
        saleRepo: {
          markSaleDelivered: jest.fn(async () => ({
            kind: 'delivered' as const,
          })),
        },
      });

      await service.checkInStop(makeCtx(), route.id, route.stops[0].id);

      expect(route.stops[0].status).toBe('COMPLETED');
      expect(saleRepo.markSaleDelivered).toHaveBeenCalledWith(
        expect.anything(),
        {
          tenantId: TENANT_ID,
          saleId: 'sale-1',
        },
      );
      expect(repo.commitTransition).toHaveBeenCalledTimes(1);
      expect(nextStopPublishes(outboxWriter)).toHaveLength(1);
      expect(thankYouPublishes(outboxWriter)).toHaveLength(1);
    });

    it('Given a route missing inside the transaction, when a stop is checked in, then the service throws DeliveryRouteNotFoundError and nothing is persisted', async () => {
      const { service, repo, saleRepo, outboxWriter } = makeService({
        repo: { findById: jest.fn(async () => null) },
      });

      await expect(
        service.checkInStop(makeCtx(), 'missing-route', 'stop-1'),
      ).rejects.toBeInstanceOf(DeliveryRouteNotFoundError);
      expect(saleRepo.markSaleDelivered).not.toHaveBeenCalled();
      expect(repo.commitTransition).not.toHaveBeenCalled();
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    it('Given a DRAFT route, when a stop is checked in, then the service propagates DeliveryRouteInvalidTransitionError (422 semantics)', async () => {
      const route = await makeRoute(['sale-1'], 'DRAFT');
      const { service, repo, outboxWriter } = makeService({
        repo: { findById: jest.fn(async () => route) },
      });

      const error = await service
        .checkInStop(makeCtx(), route.id, route.stops[0].id)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DeliveryRouteInvalidTransitionError);
      expect(error).toBeInstanceOf(BusinessRuleViolationError);
      expect(repo.commitTransition).not.toHaveBeenCalled();
      expect(outboxWriter.publish).not.toHaveBeenCalled();
    });

    it('Given an ACTIVE route, when the next sale has no customer (null projection), then the outbox row still publishes with `nextCustomerName: null`', async () => {
      const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
      const projectionMap = new Map<
        string,
        ReturnType<typeof saleProjection> | null
      >();
      projectionMap.set('sale-2', {
        folio: 'F-2',
        customer: null,
        shippingStreet: null,
      });
      const { service, outboxWriter } = makeService({
        repo: {
          findById: jest.fn(async () => route),
          findOneWithStops: jest.fn(async () => readModelFor(route)),
        },
        saleProjectionMap: projectionMap,
      });

      await service.checkInStop(makeCtx(), route.id, route.stops[0].id);

      expect(nextStopPublishes(outboxWriter)).toHaveLength(1);
      const payload = (outboxWriter.publish.mock.calls[0] as unknown[])[5] as {
        nextCustomerName: string | null;
        nextCustomerEmail: string | null;
        nextAddressLabel: string | null;
      };
      expect(payload.nextCustomerName).toBeNull();
      expect(payload.nextCustomerEmail).toBeNull();
      expect(payload.nextAddressLabel).toBeNull();
    });

    it('Given an ACTIVE route, when the next-stop payload is composed, then the next-sale read keeps the exact top-level tenant predicate on the raw tx client and requests the customer tenant id and sale address snapshot', async () => {
      const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
      const { service, txPrisma, outboxWriter } = makeService({
        repo: {
          findById: jest.fn(() => Promise.resolve(route)),
          findOneWithStops: jest.fn(() => Promise.resolve(readModelFor(route))),
        },
      });

      await service.checkInStop(makeCtx(), route.id, route.stops[0].id);

      expect(txPrisma.sale.findFirst).toHaveBeenCalledTimes(1);
      expect(txPrisma.sale.findFirst).toHaveBeenCalledWith({
        where: { id: 'sale-2', tenantId: TENANT_ID },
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
      // The payload read runs on the very same raw transaction client the
      // outbox row is published with (`runInTransaction` merges the empty tx
      // fake with the delegate fake, so deep equality is the identity check).
      expect((outboxWriter.publish.mock.calls[0] as unknown[])[0]).toEqual(
        txPrisma,
      );
    });

    it('Given a tenant-owned next sale whose customer belongs to ANOTHER tenant, when a stop is checked in, then name/email are withheld while the tenant-owned shipping address is still formatted', async () => {
      const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
      const projectionMap = new Map<
        string,
        ReturnType<typeof saleProjection> | null
      >();
      const foreignCustomerSale = saleProjection('sale-2', {
        customerTenantId: OTHER_TENANT_ID,
      });
      projectionMap.set('sale-2', foreignCustomerSale);
      const { service, outboxWriter } = makeService({
        repo: {
          findById: jest.fn(() => Promise.resolve(route)),
          findOneWithStops: jest.fn(() => Promise.resolve(readModelFor(route))),
        },
        saleProjectionMap: projectionMap,
      });

      await service.checkInStop(makeCtx(), route.id, route.stops[0].id);

      expect(nextStopPublishes(outboxWriter)).toHaveLength(1);
      const payload = (outboxWriter.publish.mock.calls[0] as unknown[])[5] as {
        nextCustomerName: string | null;
        nextCustomerEmail: string | null;
        nextAddressLabel: string | null;
      };
      expect(payload.nextCustomerName).toBeNull();
      expect(payload.nextCustomerEmail).toBeNull();
      expect(payload.nextAddressLabel).toContain('Av. Reforma');
    });

    it('Given a tenant-owned next sale whose shipping address belongs to ANOTHER tenant, when a stop is checked in, then the address label is withheld while the tenant-owned customer name/email are kept', async () => {
      const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
      const projectionMap = new Map<
        string,
        ReturnType<typeof saleProjection> | null
      >();
      const foreignAddressSale = saleProjection('sale-2', {
        addressTenantId: OTHER_TENANT_ID,
      });
      projectionMap.set('sale-2', foreignAddressSale);
      const { service, outboxWriter } = makeService({
        repo: {
          findById: jest.fn(() => Promise.resolve(route)),
          findOneWithStops: jest.fn(() => Promise.resolve(readModelFor(route))),
        },
        saleProjectionMap: projectionMap,
      });

      await service.checkInStop(makeCtx(), route.id, route.stops[0].id);

      expect(nextStopPublishes(outboxWriter)).toHaveLength(1);
      const payload = (outboxWriter.publish.mock.calls[0] as unknown[])[5] as {
        nextCustomerName: string | null;
        nextCustomerEmail: string | null;
        nextAddressLabel: string | null;
      };
      expect(payload.nextCustomerName).toBe('Ada Lovelace');
      expect(payload.nextCustomerEmail).toBe('sale-2@example.com');
      expect(payload.nextAddressLabel).toBeNull();
    });
  });

  // ── pos-orders-shipping T3 — add-stop eligibility by delivery method ──

  describe('addStop — sale eligibility probe (delivery method)', () => {
    const eligibilityRow = (
      deliveryMethod: 'CARRIER' | 'OWN_ROUTE' | 'STORE_PICKUP' | null,
    ): SaleProjection =>
      ({
        deliveryStatus: 'PENDING',
        shippingStreet: 'Av. Reforma',
        deliveryMethod,
      }) as unknown as SaleProjection;

    const setup = async (
      deliveryMethod: 'CARRIER' | 'OWN_ROUTE' | 'STORE_PICKUP' | null,
    ) => {
      const route = await makeRoute(['sale-1'], 'DRAFT');
      const projectionMap = new Map<string, SaleProjection | null>([
        ['sale-2', eligibilityRow(deliveryMethod)],
      ]);
      const harness = makeService({
        repo: {
          findById: jest.fn(() => Promise.resolve(route)),
          findOneWithStops: jest.fn(() => Promise.resolve(readModelFor(route))),
        },
        saleProjectionMap: projectionMap,
      });
      return { route, ...harness };
    };

    it('Given a DRAFT route, when a stop is added, then the tenant-scoped sale probe selects deliveryStatus, shippingStreet and deliveryMethod', async () => {
      const { service, txPrisma, route } = await setup('OWN_ROUTE');

      await service.addStop(makeCtx(), route.id, { saleId: 'sale-2' });

      expect(txPrisma.sale.findFirst).toHaveBeenCalledWith({
        where: { id: 'sale-2', tenantId: TENANT_ID },
        select: {
          deliveryStatus: true,
          shippingStreet: true,
          deliveryMethod: true,
        },
      });
      expect(route.stops.map((stop) => stop.saleId)).toEqual([
        'sale-1',
        'sale-2',
      ]);
    });

    it.each(['CARRIER', 'STORE_PICKUP'] as const)(
      'Given a PENDING %s sale with an address, when it is added as a stop, then the service rejects with 422 DELIVERY_METHOD_NOT_OWN_ROUTE and saves nothing',
      async (deliveryMethod) => {
        const { service, repo, route } = await setup(deliveryMethod);

        const error: unknown = await service
          .addStop(makeCtx(), route.id, { saleId: 'sale-2' })
          .catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(DeliveryRouteSaleNotEligibleError);
        expect(error).toMatchObject({
          code: 'DELIVERY_ROUTE_STOP_SALE_NOT_ELIGIBLE',
          details: {
            reason: 'DELIVERY_METHOD_NOT_OWN_ROUTE',
            saleId: 'sale-2',
            deliveryMethod,
          },
        });
        expect(repo.save.mock.calls).toHaveLength(0);
      },
    );

    it('Given a legacy sale with a null delivery method, when it is added as a stop, then it is accepted exactly as before', async () => {
      const { service, repo, route } = await setup(null);

      await service.addStop(makeCtx(), route.id, { saleId: 'sale-2' });

      expect(repo.save.mock.calls).toHaveLength(1);
      expect(route.stops.map((stop) => stop.saleId)).toEqual([
        'sale-1',
        'sale-2',
      ]);
    });
  });

  describe('list — driver-only scoping (ADR-5)', () => {
    it('Given a driver-only caller (cannot create DeliveryRoute), when the routes are listed, then the repo is scoped to driverUserId = caller id', async () => {
      const { service, repo } = makeService();
      const can = jest.fn(() => false);
      repo.list.mockResolvedValue([]);

      await service.list(makeCtx(can), {});

      expect(can).toHaveBeenCalledWith('create', 'DeliveryRoute');
      expect(repo.list).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        driverUserId: USER_ID,
        status: undefined,
      });
    });

    it('Given a route-manager caller (can create DeliveryRoute), when the routes are listed, then the repo receives an unfiltered tenant list', async () => {
      const { service, repo } = makeService();
      repo.list.mockResolvedValue([]);

      await service.list(makeCtx(jest.fn(() => true)), {});

      expect(repo.list).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        driverUserId: undefined,
        status: undefined,
      });
    });

    it('Given a status query, when the routes are listed, then the status filter is forwarded', async () => {
      const { service, repo } = makeService();
      repo.list.mockResolvedValue([]);

      await service.list(makeCtx(jest.fn(() => false)), { status: 'ACTIVE' });

      expect(repo.list).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        driverUserId: USER_ID,
        status: ['ACTIVE'],
      });
    });
  });

  describe('start — pre-check vs DB conflict race', () => {
    it('Given an eligible DRAFT route, when it is started, then the route is persisted as ACTIVE with startedAt stamped and activeRouteId armed on every stop', async () => {
      const route = await makeRoute(['sale-1', 'sale-2'], 'DRAFT');
      const { service, repo } = makeService({
        repo: {
          findById: jest.fn(async () => route),
          findOneWithStops: jest.fn(async () => readModelFor(route)),
        },
      });

      const dto = await service.start(makeCtx(), route.id);

      expect(repo.save).toHaveBeenCalledWith(route);
      expect(route.status).toBe('ACTIVE');
      expect(route.startedAt).not.toBeNull();
      expect(route.stops.every((s) => s.activeRouteId === route.id)).toBe(true);
      expect(dto.status).toBe('ACTIVE');
    });

    it('Given a concurrent start race (P2002 on the ADR-7 partial unique index), when the route is started, then the service surfaces DeliveryRouteSaleAlreadyInActiveRouteError (409 domain contract)', async () => {
      const route = await makeRoute(['sale-1'], 'DRAFT');
      const conflictError = new DeliveryRouteSaleAlreadyInActiveRouteError(
        'One or more sales already belong to another active route',
        { reason: 'PARTIAL_UNIQUE_INDEX_VIOLATION', routeId: route.id },
      );
      const { service } = makeService({
        repo: {
          findById: jest.fn(async () => route),
          save: jest.fn(async () => {
            throw conflictError;
          }),
        },
      });

      const error = await service
        .start(makeCtx(), route.id)
        .catch((e: unknown) => e);

      expect(error).toBe(conflictError);
      expect((error as DeliveryRouteSaleAlreadyInActiveRouteError).code).toBe(
        'DELIVERY_ROUTE_STOP_SALE_ALREADY_ON_ACTIVE_ROUTE',
      );
      expect(error).toBeInstanceOf(BusinessRuleViolationError);
    });

    it('Given a route that does not exist, when it is started, then the service throws DeliveryRouteNotFoundError (404 semantics)', async () => {
      const { service } = makeService({
        repo: { findById: jest.fn(async () => null) },
      });

      const error = await service
        .start(makeCtx(), 'missing-route')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DeliveryRouteNotFoundError);
      expect(error).toBeInstanceOf(EntityNotFoundError);
    });
  });

  describe('transferStop — explicit DRAFT→DRAFT move (S3)', () => {
    const buildDraft = (
      saleIds: string[],
      driverUserId = USER_ID,
    ): Promise<DeliveryRoute> =>
      DeliveryRoute.create({
        tenantId: TENANT_ID,
        driverUserId,
        saleIds,
        checkSaleEligibility: jest.fn(() =>
          Promise.resolve({
            deliveryStatus: 'PENDING' as const,
            hasShippingAddress: true,
          }),
        ),
        now: NOW,
      });

    it('Given read+update on both DRAFT routes, when a stop is transferred, then both routes are saved and both response models are built inside the same locked transaction', async () => {
      const origin = await buildDraft(['sale-1'], 'driver-origin');
      const destination = await buildDraft(['sale-2'], 'driver-destination');
      const movedStopId = origin.stops[0].id;
      // Track the instance (action, driver) pairs the service evaluates.
      const evaluated: string[] = [];
      const can = jest.fn(
        (action: string, subject: { driverUserId?: string }) => {
          if (subject.driverUserId) {
            evaluated.push(`${action}:${subject.driverUserId}`);
          }
          return true;
        },
      );
      let inTransaction = false;
      let readsInsideTransaction = 0;
      const runInTransactionMock = jest.fn(
        (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
          inTransaction = true;
          return work({} as Prisma.TransactionClient).finally(() => {
            inTransaction = false;
          });
        },
      );
      const { service, repo } = makeService({
        repo: {
          runInTransaction:
            runInTransactionMock as unknown as IDeliveryRouteRepository['runInTransaction'],
          findById: jest.fn((input: { id: string }) =>
            Promise.resolve(
              input.id === origin.id
                ? origin
                : input.id === destination.id
                  ? destination
                  : null,
            ),
          ),
          findOneWithStops: jest.fn((input: { id: string }) => {
            if (inTransaction) readsInsideTransaction++;
            return Promise.resolve(
              readModelFor(input.id === origin.id ? origin : destination),
            );
          }),
        },
      });

      const dto = await service.transferStop(
        makeCtx(can),
        origin.id,
        movedStopId,
        { destinationRouteId: destination.id },
      );

      // One locked transaction, origin persisted before destination.
      expect(runInTransactionMock).toHaveBeenCalledTimes(1);
      expect(repo.lockRoutesForUpdate).toHaveBeenCalledTimes(1);
      expect(repo.lockRoutesForUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: TENANT_ID,
          routeIds: [origin.id, destination.id],
        }),
      );
      expect(repo.save).toHaveBeenNthCalledWith(1, origin);
      expect(repo.save).toHaveBeenNthCalledWith(2, destination);

      // Domain effect: the stop left the origin and is last in destination.
      expect(origin.stops).toHaveLength(0);
      expect(destination.stops.map((s) => s.saleId)).toEqual([
        'sale-2',
        'sale-1',
      ]);
      expect(destination.stops[1].activeRouteId).toBe(destination.id);
      expect(dto.originRoute.stops).toHaveLength(0);
      expect(dto.destinationRoute.stops.map((s) => s.saleId)).toEqual([
        'sale-2',
        'sale-1',
      ]);
      // BOTH routes must be authorized for BOTH read and update, checked
      // before any mutation.
      expect(evaluated).toEqual([
        'read:driver-origin',
        'update:driver-origin',
        'read:driver-destination',
        'update:driver-destination',
      ]);
      // The response projections are built from the locked transaction, so a
      // later reassignment cannot change or re-disclose what the caller sees.
      expect(readsInsideTransaction).toBe(2);
    });

    it('Given the caller may UPDATE but not READ the destination, when a transfer is attempted, then it fails 403 and writes nothing', async () => {
      const origin = await buildDraft(['sale-1'], 'driver-origin');
      const destination = await buildDraft(['sale-2'], 'driver-destination');
      const can = jest.fn(
        (action: string, subject: { driverUserId?: string }) =>
          !(action === 'read' && subject.driverUserId === 'driver-destination'),
      );
      const { service, repo } = makeService({
        repo: {
          findById: jest.fn((input: { id: string }) =>
            Promise.resolve(input.id === origin.id ? origin : destination),
          ),
        },
      });

      const error = await service
        .transferStop(makeCtx(can), origin.id, origin.stops[0].id, {
          destinationRouteId: destination.id,
        })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(InsufficientPermissionsError);
      expect(repo.save).not.toHaveBeenCalled();
      expect(repo.findOneWithStops).not.toHaveBeenCalled();
    });

    it('Given the caller may READ but not UPDATE the origin, when a transfer is attempted, then it fails 403 and writes nothing', async () => {
      const origin = await buildDraft(['sale-1'], 'driver-origin');
      const destination = await buildDraft(['sale-2'], 'driver-destination');
      const can = jest.fn(
        (action: string, subject: { driverUserId?: string }) =>
          !(action === 'update' && subject.driverUserId === 'driver-origin'),
      );
      const { service, repo } = makeService({
        repo: {
          findById: jest.fn((input: { id: string }) =>
            Promise.resolve(input.id === origin.id ? origin : destination),
          ),
        },
      });

      const error = await service
        .transferStop(makeCtx(can), origin.id, origin.stops[0].id, {
          destinationRouteId: destination.id,
        })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(InsufficientPermissionsError);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('Given the caller may update the origin but NOT the destination, when a transfer is attempted, then it fails with InsufficientPermissionsError (403) and writes nothing', async () => {
      const origin = await buildDraft(['sale-1'], 'driver-origin');
      const destination = await buildDraft(['sale-2'], 'driver-destination');
      const can = jest.fn(
        (_action: string, subject: { driverUserId?: string }) =>
          subject.driverUserId === 'driver-origin',
      );
      const { service, repo } = makeService({
        repo: {
          findById: jest.fn((input: { id: string }) =>
            Promise.resolve(input.id === origin.id ? origin : destination),
          ),
        },
      });

      const error = await service
        .transferStop(makeCtx(can), origin.id, origin.stops[0].id, {
          destinationRouteId: destination.id,
        })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(InsufficientPermissionsError);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('Given the same route as origin and destination, when a transfer is attempted, then it fails with DELIVERY_ROUTE_INVALID_TRANSITION (422) and writes nothing', async () => {
      const route = await buildDraft(['sale-1']);
      const { service, repo } = makeService({
        repo: {
          findById: jest.fn().mockResolvedValue(route),
        },
      });

      const error = await service
        .transferStop(
          makeCtx(jest.fn(() => true)),
          route.id,
          route.stops[0].id,
          {
            destinationRouteId: route.id,
          },
        )
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DeliveryRouteInvalidTransitionError);
      expect((error as DeliveryRouteInvalidTransitionError).code).toBe(
        'DELIVERY_ROUTE_INVALID_TRANSITION',
      );
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('Given an ACTIVE origin, when a transfer is attempted, then it fails with DELIVERY_ROUTE_INVALID_TRANSITION (422) and writes nothing', async () => {
      const origin = await buildDraft(['sale-1']);
      origin.start({ now: NOW });
      const destination = await buildDraft(['sale-2']);
      const { service, repo } = makeService({
        repo: {
          findById: jest.fn((input: { id: string }) =>
            Promise.resolve(input.id === origin.id ? origin : destination),
          ),
        },
      });

      const error = await service
        .transferStop(
          makeCtx(jest.fn(() => true)),
          origin.id,
          origin.stops[0].id,
          {
            destinationRouteId: destination.id,
          },
        )
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DeliveryRouteInvalidTransitionError);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('Given an ACTIVE destination, when a transfer is attempted, then it fails with DELIVERY_ROUTE_INVALID_TRANSITION (422) and writes nothing', async () => {
      const origin = await buildDraft(['sale-1']);
      const destination = await buildDraft(['sale-2']);
      destination.start({ now: NOW });
      const { service, repo } = makeService({
        repo: {
          findById: jest.fn((input: { id: string }) =>
            Promise.resolve(input.id === origin.id ? origin : destination),
          ),
        },
      });

      const error = await service
        .transferStop(
          makeCtx(jest.fn(() => true)),
          origin.id,
          origin.stops[0].id,
          {
            destinationRouteId: destination.id,
          },
        )
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DeliveryRouteInvalidTransitionError);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('Given a destination route that does not exist in the tenant, when a transfer is attempted, then it fails with DeliveryRouteNotFoundError (404) and writes nothing', async () => {
      const origin = await buildDraft(['sale-1']);
      const missingDestinationId = randomUUID();
      const { service, repo } = makeService({
        repo: {
          findById: jest.fn((input: { id: string }) =>
            Promise.resolve(input.id === origin.id ? origin : null),
          ),
          lockRoutesForUpdate: jest.fn(() =>
            Promise.resolve([missingDestinationId]),
          ),
        },
      });

      const error = await service
        .transferStop(
          makeCtx(jest.fn(() => true)),
          origin.id,
          origin.stops[0].id,
          {
            destinationRouteId: missingDestinationId,
          },
        )
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DeliveryRouteNotFoundError);
      expect(repo.save).not.toHaveBeenCalled();
    });
  });

  describe('pendingCashCents — audit-decisions-r2 S9 / L4', () => {
    it('Given driver cash IN_HANDS on the route, when it is read or listed, then the response carries the pending amount (tenant-qualified lookup)', async () => {
      const route = await makeRoute(['sale-1'], 'ACTIVE');
      const row = readModelFor(route);
      const loadPendingCashByRoute = jest.fn(() =>
        Promise.resolve(new Map([[route.id, 30_000]])),
      );
      const { service } = makeService({
        repo: {
          findOneWithStops: jest.fn(async () => row),
          list: jest.fn(async () => [row]),
          loadPendingCashByRoute,
        },
      });

      const dto = await service.getById(makeCtx(), route.id);
      const [listed] = await service.list(makeCtx(), {});

      expect(dto.pendingCashCents).toBe(30_000);
      expect(listed.pendingCashCents).toBe(30_000);
      expect(loadPendingCashByRoute).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        routeIds: [route.id],
      });
    });

    it('Given no pending cash, when the route is read, then pendingCashCents is 0', async () => {
      const route = await makeRoute(['sale-1'], 'ACTIVE');
      const row = readModelFor(route);
      const { service } = makeService({
        repo: { findOneWithStops: jest.fn(async () => row) },
      });

      const dto = await service.getById(makeCtx(), route.id);

      expect(dto.pendingCashCents).toBe(0);
    });
  });

  describe('getById — timeline assembly (WU3)', () => {
    it('Given an ACTIVE route with two stops (one checked in), when getById is called, then the timeline contains ROUTE_CREATED + ROUTE_STARTED + STOP_CHECKED_IN events in chronological order', async () => {
      const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
      const later = new Date(NOW.getTime() + 5_000);
      route.stops[0].markCompleted(later);
      const row = readModelFor(route);
      const { service } = makeService({
        repo: {
          findOneWithStops: jest.fn(async () => row),
        },
      });

      const dto = await service.getById(makeCtx(), route.id);

      const types = dto.timeline.map((e: { type: string }) => e.type);
      expect(types).toEqual([
        'ROUTE_CREATED',
        'ROUTE_STARTED',
        'STOP_CHECKED_IN',
      ]);
      // Ascending by `at`.
      const ats = dto.timeline.map((e: { at: string }) => e.at);
      expect(ats).toEqual([...ats].sort());
    });

    it('Given a COMPLETED route, when getById is called, then the timeline ends with ROUTE_COMPLETED', async () => {
      const route = await makeRoute(['sale-1'], 'ACTIVE');
      const later = new Date(NOW.getTime() + 5_000);
      route.stops[0].markCompleted(later);
      // Aggregate auto-completes when the last stop is marked.
      // Trigger the auto-complete by replaying checkInStop semantics via
      // direct mutation for the spec seam.
      // (Aggregate already transitioned to COMPLETED via the markCompleted
      // call when there is only one stop — covered by the entity spec; we
      // verify the read model state here.)
      const row = readModelFor(route);
      // Force the read model to COMPLETED so the timeline builder emits
      // the terminal event.
      const completedRow: DeliveryRouteReadModel = {
        ...row,
        status: 'COMPLETED',
        completedAt: later,
      };
      const { service } = makeService({
        repo: {
          findOneWithStops: jest.fn(async () => completedRow),
        },
      });

      const dto = await service.getById(makeCtx(), route.id);

      const types = dto.timeline.map((e: { type: string }) => e.type);
      expect(types[types.length - 1]).toBe('ROUTE_COMPLETED');
    });

    it('Given a CANCELLED route, when getById is called, then the timeline ends with ROUTE_CANCELLED (not COMPLETED)', async () => {
      const route = await makeRoute(['sale-1'], 'DRAFT');
      route.cancel({ now: NOW });
      const row = readModelFor(route);
      const { service } = makeService({
        repo: {
          findOneWithStops: jest.fn(async () => row),
        },
      });

      const dto = await service.getById(makeCtx(), route.id);

      const types = dto.timeline.map((e: { type: string }) => e.type);
      expect(types).toContain('ROUTE_CANCELLED');
      expect(types).not.toContain('ROUTE_COMPLETED');
    });

    it('Given a missing route, when getById is called, then the service throws DeliveryRouteNotFoundError', async () => {
      const { service } = makeService({
        repo: { findOneWithStops: jest.fn(async () => null) },
      });

      const error = await service
        .getById(makeCtx(), 'missing-route')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DeliveryRouteNotFoundError);
    });
  });
});

describe('DeliveryRoutesService — concurrent stale-snapshot interleavings (ODD O1)', () => {
  const LATER = new Date(NOW.getTime() + 5_000);

  it('Given two different pending stops racing on an ACTIVE route, when a stale check-in re-evaluates fresh state, then both completions survive in the persisted stop set', async () => {
    const route = await makeRoute(['sale-1', 'sale-2', 'sale-3'], 'ACTIVE');
    const store = new InMemoryDeliveryRouteStore(route);
    const { service } = makeStoreService(store);

    // The competing writer completes stop[0] AFTER this request loaded its
    // snapshot (which still shows stop[0] as PENDING).
    store.interleaveOnce((current) =>
      runCompetingCheckIn(current, route.id, route.stops[0].id, LATER),
    );

    await service.checkInStop(makeCtx(), route.id, route.stops[1].id);

    const persisted = store.persistedRows();
    expect(persisted.stops.map((stop) => stop.status)).toEqual([
      'COMPLETED',
      'COMPLETED',
      'PENDING',
    ]);
    // The winner's completion was NOT overwritten, and the route stays
    // ACTIVE because one pending stop remains.
    expect(persisted.route.status).toBe('ACTIVE');
    expect(persisted.stops.map((stop) => stop.completedAt === null)).toEqual([
      false,
      false,
      true,
    ]);
    // One next-stop row AND one ids-only thank-you row per completed stop, each
    // under its own idempotency key; the loser wrote nothing.
    expect(store.outboxKeysFor(route.stops[0].id)).toEqual([
      `${TENANT_ID}:${route.stops[0].id}`,
    ]);
    expect(store.outboxKeysFor(route.stops[1].id)).toEqual([
      `${TENANT_ID}:${route.stops[1].id}`,
    ]);
    expect(store.thankYouRowsFor(route.stops[0].id)).toEqual([
      {
        tenantId: TENANT_ID,
        saleId: 'sale-1',
        routeId: route.id,
        stopId: route.stops[0].id,
      },
    ]);
    expect(store.thankYouRowsFor(route.stops[1].id)).toEqual([
      {
        tenantId: TENANT_ID,
        saleId: 'sale-2',
        routeId: route.id,
        stopId: route.stops[1].id,
      },
    ]);
    // The stale attempt was re-evaluated against freshly persisted state.
    expect(store.commitAttempts).toBeGreaterThan(1);
  });

  it('Given a concurrent duplicate check-in of the SAME stop, when the losing request replays, then it succeeds idempotently and writes no second next-stop outbox row', async () => {
    const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
    const store = new InMemoryDeliveryRouteStore(route);
    const { service } = makeStoreService(store);

    store.interleaveOnce((current) =>
      runCompetingCheckIn(current, route.id, route.stops[0].id, LATER),
    );

    const dto = await service.checkInStop(
      makeCtx(),
      route.id,
      route.stops[0].id,
    );

    // Successful replay — no 422/409, the stop is COMPLETED exactly once.
    expect(dto.stops.map((stop) => stop.status)).toEqual([
      'COMPLETED',
      'PENDING',
    ]);
    const persisted = store.persistedRows();
    expect(persisted.stops.map((stop) => stop.status)).toEqual([
      'COMPLETED',
      'PENDING',
    ]);
    // Exactly ONE persistent side effect pair for one stop transition: the
    // winner's next-stop + thank-you rows. The replay must append neither.
    expect(store.outboxKeysFor(route.stops[0].id)).toEqual([
      `${TENANT_ID}:${route.stops[0].id}`,
    ]);
    expect(store.thankYouRowsFor(route.stops[0].id)).toEqual([
      {
        tenantId: TENANT_ID,
        saleId: 'sale-1',
        routeId: route.id,
        stopId: route.stops[0].id,
      },
    ]);
  });

  it('Given a failing thank-you publish, when the check-in transaction aborts, then the stop flip AND the already-published next-stop row roll back together', async () => {
    const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
    const store = new InMemoryDeliveryRouteStore(route);
    const { service } = makeStoreService(store, {
      failOnEventType: DELIVERY_THANK_YOU_OUTBOX_TYPE,
    });

    const error = await service
      .checkInStop(makeCtx(), route.id, route.stops[0].id)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/outbox publish failed/);
    // The next-stop row was published BEFORE the thank-you row, yet the
    // shared transaction rollback removes it along with the stop flip.
    const persisted = store.persistedRows();
    expect(persisted.stops.map((stop) => stop.status)).toEqual([
      'PENDING',
      'PENDING',
    ]);
    expect(persisted.route.status).toBe('ACTIVE');
    expect(store.outboxRows).toHaveLength(0);
  });

  it('Given a cancellation that already won, when the stale check-in re-evaluates, then it fails with DELIVERY_ROUTE_INVALID_TRANSITION (422) before any sale, route, stop or outbox write', async () => {
    const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
    const store = new InMemoryDeliveryRouteStore(route);
    const { service, saleRepo } = makeStoreService(store);

    store.interleaveOnce((current) =>
      runCompetingCancel(current, route.id, LATER),
    );

    const error = await service
      .checkInStop(makeCtx(), route.id, route.stops[0].id)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DeliveryRouteInvalidTransitionError);
    expect((error as BusinessRuleViolationError).code).toBe(
      'DELIVERY_ROUTE_INVALID_TRANSITION',
    );
    // The 422 landed before the sale mirror flip and before every route,
    // stop and outbox write.
    expect(saleRepo.markSaleDelivered).not.toHaveBeenCalled();
    expect(store.outboxRows).toHaveLength(0);
    const persisted = store.persistedRows();
    expect(persisted.route.status).toBe('CANCELLED');
    expect(persisted.route.cancelledAt).toEqual(LATER);
    expect(persisted.stops.map((stop) => stop.status)).toEqual([
      'PENDING',
      'PENDING',
    ]);
    expect(persisted.stops.every((stop) => stop.activeRouteId === null)).toBe(
      true,
    );
  });

  it('Given two concurrent final pending stops, when their check-ins interleave, then auto-completion is decided from persisted stop state and the route never stays ACTIVE with zero pending stops', async () => {
    const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
    const store = new InMemoryDeliveryRouteStore(route);
    const { service } = makeStoreService(store);

    store.interleaveOnce((current) =>
      runCompetingCheckIn(current, route.id, route.stops[0].id, LATER),
    );

    await service.checkInStop(makeCtx(), route.id, route.stops[1].id);

    const persisted = store.persistedRows();
    expect(persisted.stops.map((stop) => stop.status)).toEqual([
      'COMPLETED',
      'COMPLETED',
    ]);
    expect(persisted.route.status).toBe('COMPLETED');
    expect(persisted.route.completedAt).not.toBeNull();
    // ADR-7 markers are cleared once the route leaves ACTIVE.
    expect(persisted.stops.every((stop) => stop.activeRouteId === null)).toBe(
      true,
    );
  });

  it('Given a non-final check-in that won first, when a valid cancellation re-evaluates, then it proceeds without reverting the completed stop', async () => {
    const route = await makeRoute(['sale-1', 'sale-2', 'sale-3'], 'ACTIVE');
    const store = new InMemoryDeliveryRouteStore(route);
    const { service } = makeStoreService(store);
    const winningCheckInAt = new Date(NOW.getTime() + 3_000);

    // The cancellation request loaded its snapshot before the check-in won.
    store.interleaveOnce((current) =>
      runCompetingCheckIn(
        current,
        route.id,
        route.stops[0].id,
        winningCheckInAt,
      ),
    );

    const dto = await service.cancel(makeCtx(), route.id);

    const persisted = store.persistedRows();
    expect(dto.status).toBe('CANCELLED');
    expect(persisted.route.status).toBe('CANCELLED');
    const completed = persisted.stops.find(
      (stop) => stop.id === route.stops[0].id,
    );
    expect(completed?.status).toBe('COMPLETED');
    expect(completed?.completedAt).toEqual(winningCheckInAt);
    expect(completed?.checkedInAt).toEqual(winningCheckInAt);
    expect(persisted.stops.every((stop) => stop.activeRouteId === null)).toBe(
      true,
    );
    expect(
      persisted.stops.filter((stop) => stop.status === 'PENDING'),
    ).toHaveLength(2);
  });

  it('Given a snapshot that loses every attempt, when the retry budget is exhausted, then the transition fails with DELIVERY_ROUTE_INVALID_TRANSITION instead of reporting a false success', async () => {
    const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
    const store = new InMemoryDeliveryRouteStore(route);
    const { service } = makeStoreService(store);
    store.forceStaleCommits = true;

    const error = await service
      .checkInStop(makeCtx(), route.id, route.stops[0].id)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DeliveryRouteInvalidTransitionError);
    expect((error as BusinessRuleViolationError).code).toBe(
      'DELIVERY_ROUTE_INVALID_TRANSITION',
    );
    // Bounded: more than one attempt, and a finite budget — not a silent
    // success and not an unbounded loop.
    expect(store.commitAttempts).toBeGreaterThan(1);
    expect(store.commitAttempts).toBeLessThan(10);
    // Every losing attempt rolled back: no stop completion, no outbox row.
    const persisted = store.persistedRows();
    expect(persisted.route.status).toBe('ACTIVE');
    expect(persisted.stops.map((stop) => stop.status)).toEqual([
      'PENDING',
      'PENDING',
    ]);
    expect(store.outboxRows).toHaveLength(0);
  });
});

describe('DeliveryRoutesService — logged-in actor on every action (audit-fixes ENVIOS-06)', () => {
  const MANAGER_ID = 'manager-7';
  const managerCtx = (): DeliveryRouteRequestContext => ({
    userId: MANAGER_ID,
    ability: { can: jest.fn(() => true) } as unknown as AppAbility,
  });

  it('records the creator', async () => {
    const { service, repo } = makeService({
      repo: {
        findOneWithStops: jest.fn(() => Promise.resolve(null)),
      },
    });
    (
      service as unknown as {
        optimizer: { optimize: jest.Mock };
      }
    ).optimizer.optimize.mockResolvedValue({ orderedSaleIds: ['sale-1'] });
    repo.save.mockImplementation((r: DeliveryRoute) => {
      repo.findOneWithStops.mockResolvedValue(readModelFor(r));
      return Promise.resolve(r);
    });
    (
      service as unknown as { tenantPrisma: { getClient: () => unknown } }
    ).tenantPrisma.getClient = () => ({
      sale: {
        findFirst: jest.fn(() =>
          Promise.resolve({
            deliveryStatus: 'PENDING',
            shippingStreet: 'Av. Reforma',
            deliveryMethod: null,
          }),
        ),
      },
    });

    await service.create(managerCtx(), {
      driverUserId: USER_ID,
      saleIds: ['sale-1'],
    });

    const saved = repo.save.mock.calls[0][0];
    expect(saved.toPersistence().createdByUserId).toBe(MANAGER_ID);
  });

  it('records who started the route (not the assigned driver)', async () => {
    const route = await makeRoute(['sale-1'], 'DRAFT');
    const { service, repo } = makeService({
      repo: {
        findById: jest.fn(() => Promise.resolve(route)),
        findOneWithStops: jest.fn(() => Promise.resolve(readModelFor(route))),
      },
    });

    await service.start(managerCtx(), route.id);

    const saved = repo.save.mock.calls[0][0];
    expect(saved.toPersistence().startedByUserId).toBe(MANAGER_ID);
  });

  it('records who checked a stop in, who skipped one and who cancelled', async () => {
    const route = await makeRoute(['sale-1', 'sale-2', 'sale-3'], 'ACTIVE');
    const { service, repo } = makeService({
      repo: {
        findById: jest.fn(() => Promise.resolve(route)),
        findOneWithStops: jest.fn(() => Promise.resolve(readModelFor(route))),
      },
    });

    await service.checkInStop(managerCtx(), route.id, route.stops[0].id);
    await service.skipStop(managerCtx(), route.id, route.stops[1].id, {
      reason: 'Cliente ausente',
    });
    await service.cancel(managerCtx(), route.id);

    const committed = repo.commitTransition.mock.calls.map((call) =>
      call[0].next.toPersistence(),
    );
    const last = committed[committed.length - 1];
    expect(last.stops[0].checkedInByUserId).toBe(MANAGER_ID);
    expect(last.stops[1].skippedByUserId).toBe(MANAGER_ID);
    expect(last.cancelledByUserId).toBe(MANAGER_ID);
  });

  it('answers the persisted actors on the timeline, and null for history', async () => {
    const route = await makeRoute(['sale-1', 'sale-2'], 'ACTIVE');
    const later = new Date(NOW.getTime() + 5_000);
    route.stops[0].markCompleted(later);
    const base = readModelFor(route);
    const manager = { id: MANAGER_ID, name: 'Gerente Siete' };
    const row: DeliveryRouteReadModel = {
      ...base,
      actors: {
        createdBy: manager,
        startedBy: null,
        completedBy: null,
        cancelledBy: null,
      },
      stops: base.stops.map((stop, index) => ({
        ...stop,
        checkedInBy: index === 0 ? manager : null,
        skippedBy: null,
        skippedAt: null,
      })),
    };
    const { service } = makeService({
      repo: { findOneWithStops: jest.fn(() => Promise.resolve(row)) },
    });

    const dto = await service.getById(managerCtx(), route.id);

    expect(dto.timeline.map((event) => [event.type, event.actor])).toEqual([
      ['ROUTE_CREATED', manager],
      ['ROUTE_STARTED', null],
      ['STOP_CHECKED_IN', manager],
    ]);
  });
});
