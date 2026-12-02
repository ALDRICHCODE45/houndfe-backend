/* eslint-disable @typescript-eslint/require-await */
/**
 * pos-orders-shipping / T6 (S7, S10; contract §4.5, §4.6, §10.5, §10.6,
 * §11.6) — label cancel with refund and carrier pickup request against an
 * in-memory store and a FAKE provider (no HTTP: both move money).
 */
import { HttpException, Logger } from '@nestjs/common';
import { ProductionPurchaseBlockedError } from '../../../../shipping/pos-quotes/domain/purchase-guard';
import {
  ProviderActionRejectedError,
  ProviderActionUnknownError,
  ProviderCancelRefusedError,
  ProviderPickupRefusedError,
  type CancelLabelRequest,
  type CancelLabelResult,
  type PickupLabelRequest,
  type RequestedPickup,
  type ShippingLabelManager,
} from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import { toShipmentView, type ShipmentRecord } from '../shipment-view';
import type { IdempotencyLookup, NewShipmentEvent } from '../shipment.store';
import { ShipmentActionsService } from './shipment-actions.service';
import type {
  BeginActionOutcome,
  CancelFinish,
  PickupContext,
  PickupFinish,
  ShipmentActionStore,
} from './shipment-actions.store';

const NOW = new Date('2026-12-02T18:00:00.000Z'); // Wed 12:00 CDMX
const PURCHASED_AT = new Date('2026-12-02T17:00:00.000Z');

function record(partial: Partial<ShipmentRecord> = {}): ShipmentRecord {
  return {
    id: 'shp-1',
    saleId: 'sale-1',
    provider: 'ENVIOS_PERROS',
    providerShipmentId: 'TN1',
    carrier: 'DHL',
    service: 'Económica',
    trackingNumber: 'TN1',
    trackingUrl: null,
    status: 'PURCHASED',
    quotedCostCents: 15000,
    costCents: 14800,
    insuranceCostCents: null,
    declaredValueCents: null,
    policyNumber: null,
    labelFormat: 'thermal_4x6',
    labelStorageKey: 'k',
    policyStorageKey: null,
    insurance: null,
    pickupStatus: null,
    pickupDate: null,
    pickupRef: null,
    pickupWindowFrom: null,
    pickupWindowTo: null,
    refundStatus: 'NONE',
    refundedCents: null,
    failureCode: null,
    failureMessage: null,
    purchasedAt: PURCHASED_AT,
    reconcileResolution: null,
    reconcileReason: null,
    reconciledByUserId: null,
    reconciledAt: null,
    cancelReason: null,
    cancelledByUserId: null,
    cancelFromStatus: null,
    cancelRequestedAt: null,
    cancelledAt: null,
    createdAt: PURCHASED_AT,
    updatedAt: PURCHASED_AT,
    ...partial,
  };
}

class MemoryActionStore implements ShipmentActionStore {
  shipment: ShipmentRecord & { events: NewShipmentEvent[] } = {
    ...record(),
    events: [],
  };
  slots = new Map<
    string,
    { hash: string; status: string; shipmentId: string }
  >();
  context: PickupContext = {
    option: {
      carrier: 'DHL',
      service: 'Económica',
      pickup: {
        available: true,
        requiredAtPurchase: false,
        earliestDate: '2026-12-03',
        latestDate: '2026-12-06',
        weekdaysOnly: true,
        windows: [{ from: '11:00', to: '19:00' }],
      },
    },
    weightGrams: 2500,
  };
  saleBackToPending = 0;
  /** T6 verify D1 — another key's cancel is in flight. */
  cancelInFlight = false;
  /** T6 verify D4 — the status the store restores instead of the asked one. */
  restoreOverride: ShipmentRecord['status'] | null = null;

  tenantId() {
    return 't1';
  }
  async findShipment(id: string) {
    return id === this.shipment.id ? { ...this.shipment } : null;
  }
  async getShipment(id: string) {
    if (id !== this.shipment.id) return null;
    return {
      record: { ...this.shipment },
      events: this.shipment.events.map((e) => ({ ...e, location: null })),
      pickupOption: this.context.option,
    };
  }
  async findPickupContext() {
    return this.context;
  }
  async lookupIdempotency(
    operation: string,
    key: string,
    hash: string,
  ): Promise<IdempotencyLookup> {
    const slot = this.slots.get(`${operation}:${key}`);
    if (!slot) return { kind: 'none' };
    if (slot.hash !== hash) return { kind: 'conflict' };
    if (slot.status === 'SUCCEEDED')
      return { kind: 'replay', shipmentId: slot.shipmentId };
    if (slot.status === 'FAILED') return { kind: 'none' };
    return { kind: 'in_flight' };
  }
  private async acquire(
    operation: string,
    key: string,
    hash: string,
  ): Promise<BeginActionOutcome | null> {
    const prior = await this.lookupIdempotency(operation, key, hash);
    if (prior.kind !== 'none') return prior;
    this.slots.set(`${operation}:${key}`, {
      hash,
      status: 'IN_FLIGHT',
      shipmentId: this.shipment.id,
    });
    return null;
  }
  async beginCancel(
    id: string,
    key: string,
    hash: string,
    check: (locked: ShipmentRecord) => void,
    input: { reason: string; userId: string; at: Date },
  ): Promise<BeginActionOutcome> {
    const prior = await this.acquire('shipment_cancel', key, hash);
    if (prior) return prior;
    if (this.cancelInFlight && this.shipment.status === 'CANCEL_REQUESTED') {
      this.slots.delete(`shipment_cancel:${key}`);
      return { kind: 'cancel_in_progress', shipmentId: id };
    }
    try {
      check({ ...this.shipment });
    } catch (error) {
      this.slots.delete(`shipment_cancel:${key}`);
      throw error;
    }
    const from =
      this.shipment.status === 'CANCEL_REQUESTED'
        ? this.shipment.cancelFromStatus
        : this.shipment.status;
    Object.assign(this.shipment, {
      status: 'CANCEL_REQUESTED',
      cancelFromStatus: from,
      cancelReason: input.reason,
      cancelledByUserId: input.userId,
      cancelRequestedAt: input.at,
    });
    this.shipment.events.unshift({
      status: 'CANCEL_REQUESTED',
      description: 'Cancelación solicitada',
      occurredAt: input.at,
      source: 'SYSTEM',
    });
    return {
      kind: 'started',
      shipment: { ...this.shipment },
      token: `shipment_cancel:${key}`,
    };
  }
  async finishCancel(id: string, token: string, finish: CancelFinish) {
    if (this.shipment.status !== 'CANCEL_REQUESTED') return null;
    if (finish.kind === 'cancelled') {
      Object.assign(this.shipment, {
        status: 'CANCELLED',
        refundStatus: finish.refundStatus,
        refundedCents: finish.refundedCents,
        cancelledAt: finish.at,
        ...(finish.refundDaysRemaining != null
          ? {
              providerRef: {
                ...((this.shipment.providerRef as object | null) ?? {}),
                refundDaysRemaining: finish.refundDaysRemaining,
              },
            }
          : {}),
      });
      this.saleBackToPending += 1;
    } else if (finish.kind === 'pending') {
      this.shipment.refundStatus = 'PENDING';
    } else if (finish.kind === 'reverted') {
      Object.assign(this.shipment, {
        status: this.restoreOverride ?? finish.restoreStatus,
        cancelFromStatus: null,
        cancelReason: null,
        cancelledByUserId: null,
        cancelRequestedAt: null,
      });
    }
    if (finish.event) this.shipment.events.unshift(finish.event);
    this.slots.get(token)!.status =
      finish.kind === 'reverted' ? 'FAILED' : 'SUCCEEDED';
    return { ...this.shipment };
  }
  async beginPickup(
    id: string,
    key: string,
    hash: string,
    check: (locked: ShipmentRecord) => void,
    input: { date: string; windowFrom: string | null; windowTo: string | null },
  ): Promise<BeginActionOutcome> {
    const prior = await this.acquire('shipment_pickup', key, hash);
    if (prior) return prior;
    try {
      check({ ...this.shipment });
    } catch (error) {
      this.slots.delete(`shipment_pickup:${key}`);
      throw error;
    }
    Object.assign(this.shipment, {
      pickupStatus: 'REQUESTING',
      pickupDate: new Date(`${input.date}T00:00:00.000Z`),
      pickupWindowFrom: input.windowFrom,
      pickupWindowTo: input.windowTo,
    });
    return {
      kind: 'started',
      shipment: { ...this.shipment },
      token: `shipment_pickup:${key}`,
    };
  }
  async finishPickup(id: string, token: string, finish: PickupFinish) {
    if (this.shipment.pickupStatus !== 'REQUESTING') return null;
    if (finish.kind === 'requested') {
      Object.assign(this.shipment, {
        pickupStatus: 'REQUESTED',
        pickupRef: finish.pickup.ref,
        pickupDate: new Date(`${finish.pickup.date}T00:00:00.000Z`),
        pickupWindowFrom: finish.pickup.windowFrom,
        pickupWindowTo: finish.pickup.windowTo,
      });
      if (this.shipment.status === 'PURCHASED') {
        this.shipment.status = 'PICKUP_REQUESTED';
      }
    } else if (finish.kind === 'unknown') {
      this.shipment.pickupStatus = 'UNKNOWN';
    } else {
      Object.assign(this.shipment, {
        pickupStatus: null,
        pickupDate: null,
        pickupWindowFrom: null,
        pickupWindowTo: null,
      });
    }
    if (finish.event) this.shipment.events.unshift(finish.event);
    this.slots.get(token)!.status =
      finish.kind === 'refused' ? 'FAILED' : 'SUCCEEDED';
    return { ...this.shipment };
  }
}

interface FakeManager extends ShippingLabelManager {
  assertPurchaseAllowed: jest.Mock<void, []>;
  cancel: jest.Mock<Promise<CancelLabelResult>, [CancelLabelRequest]>;
  requestPickup: jest.Mock<Promise<RequestedPickup>, [PickupLabelRequest]>;
}

function fakeManager(
  provider: 'ENVIOS_PERROS' | 'SKYDROPX' = 'ENVIOS_PERROS',
): FakeManager {
  return {
    provider,
    baseUrl: 'https://staging-app.enviosperros.com/api',
    assertPurchaseAllowed: jest.fn<void, []>(),
    cancel: jest
      .fn<Promise<CancelLabelResult>, [CancelLabelRequest]>()
      .mockResolvedValue({
        kind: 'cancelled',
        refund: { status: 'PENDING', refundedCents: null },
      }),
    requestPickup: jest
      .fn<Promise<RequestedPickup>, [PickupLabelRequest]>()
      .mockImplementation(async (request) => ({
        ref: 'PICKUP-1',
        date: request.date,
        windowFrom: '11:00',
        windowTo: '16:00',
      })),
  };
}

function setup(manager = fakeManager(), store = new MemoryActionStore()) {
  const service = new ShipmentActionsService(store, [manager], () => NOW);
  return { service, store, manager };
}

async function failure(promise: Promise<unknown>) {
  const error = (await promise.catch((e: unknown) => e)) as HttpException;
  expect(error).toBeInstanceOf(HttpException);
  return {
    status: error.getStatus(),
    body: error.getResponse() as {
      code: string;
      details?: Record<string, unknown>;
    },
  };
}

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});

const REASON = { reason: 'El cliente canceló el pedido' };

describe('ShipmentActionsService.cancel (§4.5)', () => {
  it('commits CANCEL_REQUESTED before the provider call, then CANCELLED with the refund pending; 200', async () => {
    const { service, store, manager } = setup();
    manager.cancel.mockImplementation(async (request) => {
      // The row state is committed BEFORE the provider is called.
      expect(store.shipment.status).toBe('CANCEL_REQUESTED');
      expect(request).toEqual({
        providerShipmentId: 'TN1',
        trackingNumber: 'TN1',
        reason: 'El cliente canceló el pedido',
      });
      return {
        kind: 'cancelled',
        refund: { status: 'PENDING', refundedCents: null },
      };
    });
    const result = await service.cancel('shp-1', 'u-mgr', REASON, 'k1');
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: 'CANCELLED',
      refund: { status: 'PENDING', refundedCents: null },
      cancellation: {
        reason: 'El cliente canceló el pedido',
        userId: 'u-mgr',
        requestedAt: NOW.toISOString(),
        cancelledAt: NOW.toISOString(),
      },
      labelUrl: null,
      lastEvent: { status: 'CANCELLED' },
    });
    expect(store.saleBackToPending).toBe(1);
    expect(store.slots.get('shipment_cancel:k1')?.status).toBe('SUCCEEDED');
    expect(manager.assertPurchaseAllowed).toHaveBeenCalled();
  });

  describe('EP audit item 7 — 3-calendar-day cancel window, refund days', () => {
    const epWindow = () => {
      const manager = fakeManager();
      (manager as { cancelWindowDays?: number }).cancelWindowDays = 3;
      return manager;
    };

    it('a label bought more than 3 calendar days ago (CDMX) → 409 SHIPMENT_NOT_CANCELLABLE {CANCEL_WINDOW_EXPIRED}, nothing written, no call', async () => {
      const store = new MemoryActionStore();
      // Sat 2026-11-28 23:30 CDMX → Wed 2026-12-02 is 4 calendar days later.
      store.shipment.purchasedAt = new Date('2026-11-29T05:30:00.000Z');
      const { service, manager } = setup(epWindow(), store);
      expect(
        await failure(service.cancel('shp-1', 'u', REASON, 'k1')),
      ).toMatchObject({
        status: 409,
        body: {
          code: 'SHIPMENT_NOT_CANCELLABLE',
          details: {
            status: 'PURCHASED',
            reason: 'CANCEL_WINDOW_EXPIRED',
            cancellableUntil: '2026-12-01',
          },
        },
      });
      expect(manager.cancel).not.toHaveBeenCalled();
      expect(store.shipment.status).toBe('PURCHASED');
      expect(store.slots.size).toBe(0);
    });

    it('exactly 3 calendar days after the label is still cancellable (the provider decides)', async () => {
      const store = new MemoryActionStore();
      // Sun 2026-11-29 00:10 CDMX → Wed 2026-12-02 = 3 calendar days.
      store.shipment.purchasedAt = new Date('2026-11-29T06:10:00.000Z');
      const { service, manager } = setup(epWindow(), store);
      await service.cancel('shp-1', 'u', REASON, 'k1');
      expect(manager.cancel).toHaveBeenCalledTimes(1);
    });

    it('CANCEL_REQUESTED (reconcile an unconfirmed cancel) is never blocked by the window', async () => {
      const store = new MemoryActionStore();
      store.shipment.purchasedAt = new Date('2026-11-20T18:00:00.000Z');
      store.shipment.status = 'CANCEL_REQUESTED';
      store.shipment.cancelFromStatus = 'PURCHASED';
      store.shipment.cancelRequestedAt = NOW;
      const { service, manager } = setup(epWindow(), store);
      await service.cancel('shp-1', 'u', REASON, 'k1');
      expect(manager.cancel).toHaveBeenCalledTimes(1);
    });

    it('a provider without a documented window (Skydropx) is not checked locally', async () => {
      const store = new MemoryActionStore();
      store.shipment.provider = 'SKYDROPX';
      store.shipment.purchasedAt = new Date('2026-11-20T18:00:00.000Z');
      const { service, manager } = setup(fakeManager('SKYDROPX'), store);
      await service.cancel('shp-1', 'u', REASON, 'k1');
      expect(manager.cancel).toHaveBeenCalledTimes(1);
    });

    it('the provider refusing for the window → 409 {reason CANCEL_WINDOW_EXPIRED, message}', async () => {
      const { service, manager } = setup(epWindow());
      manager.cancel.mockRejectedValue(
        new ProviderCancelRefusedError(
          'CANCEL_WINDOW_EXPIRED',
          'La guía no puede ser cancelada pasados 3 días de su creación',
        ),
      );
      expect(
        await failure(service.cancel('shp-1', 'u', REASON, 'k1')),
      ).toMatchObject({
        status: 409,
        body: {
          code: 'SHIPMENT_NOT_CANCELLABLE',
          details: {
            status: 'PURCHASED',
            reason: 'CANCEL_WINDOW_EXPIRED',
            message:
              'La guía no puede ser cancelada pasados 3 días de su creación',
          },
        },
      });
    });

    it('refund.daysRemaining from the provider answer is exposed on the shipment', async () => {
      const { service, manager } = setup(epWindow());
      manager.cancel.mockResolvedValue({
        kind: 'cancelled',
        refund: { status: 'PENDING', refundedCents: null, daysRemaining: 7 },
      });
      const result = await service.cancel('shp-1', 'u', REASON, 'k1');
      expect(result.body.refund).toEqual({
        status: 'PENDING',
        refundedCents: null,
        daysRemaining: 7,
      });
    });
  });

  it('a refund confirmed without amount (Skydropx approved) records the label cost', async () => {
    const manager = fakeManager('SKYDROPX');
    manager.cancel.mockResolvedValue({
      kind: 'cancelled',
      refund: { status: 'REFUNDED', refundedCents: null },
    });
    const store = new MemoryActionStore();
    store.shipment.provider = 'SKYDROPX';
    const { service } = setup(manager, store);
    const result = await service.cancel('shp-1', 'u', REASON, 'k1');
    expect(result.body.refund).toEqual({
      status: 'REFUNDED',
      refundedCents: 14800,
      daysRemaining: null,
    });
  });

  it('reason required (3–200) → 422 CANCEL_REASON_REQUIRED, nothing written, no call', async () => {
    const { service, store, manager } = setup();
    for (const reason of [undefined, '', 'no', 'x'.repeat(201)]) {
      expect(
        await failure(service.cancel('shp-1', 'u', { reason }, 'k')),
      ).toMatchObject({
        status: 422,
        body: {
          code: 'CANCEL_REASON_REQUIRED',
          details: { minLength: 3, maxLength: 200 },
        },
      });
    }
    expect(manager.cancel).not.toHaveBeenCalled();
    expect(store.shipment.status).toBe('PURCHASED');
  });

  it.each([
    ['IN_TRANSIT', 'IN_TRANSIT'],
    ['OUT_FOR_DELIVERY', 'IN_TRANSIT'],
    ['DELIVERED', 'IN_TRANSIT'],
    ['RETURNED', 'IN_TRANSIT'],
    ['PURCHASING', 'NOT_PURCHASED'],
    ['PURCHASE_UNKNOWN', 'NOT_PURCHASED'],
    ['FAILED', 'NOT_PURCHASED'],
    ['CANCELLED', 'ALREADY_CANCELLED'],
  ] as const)(
    '%s → 409 SHIPMENT_NOT_CANCELLABLE {status, reason: %s}, no call',
    async (status, reason) => {
      const store = new MemoryActionStore();
      store.shipment.status = status;
      const { service, manager } = setup(fakeManager(), store);
      expect(
        await failure(service.cancel('shp-1', 'u', REASON, 'k')),
      ).toMatchObject({
        status: 409,
        body: { code: 'SHIPMENT_NOT_CANCELLABLE', details: { status, reason } },
      });
      expect(manager.cancel).not.toHaveBeenCalled();
    },
  );

  it('purchase guard → 403 PRODUCTION_PURCHASE_BLOCKED before any write or call', async () => {
    const { service, store, manager } = setup();
    manager.assertPurchaseAllowed.mockImplementation(() => {
      throw new ProductionPurchaseBlockedError('ENVIOS_PERROS', 'production');
    });
    expect(
      await failure(service.cancel('shp-1', 'u', REASON, 'k')),
    ).toMatchObject({
      status: 403,
      body: {
        code: 'PRODUCTION_PURCHASE_BLOCKED',
        details: { provider: 'ENVIOS_PERROS', environment: 'production' },
      },
    });
    expect(store.shipment.status).toBe('PURCHASED');
    expect(store.slots.size).toBe(0);
    expect(manager.cancel).not.toHaveBeenCalled();
  });

  it('uncertain outcome → 202 CANCEL_REQUESTED; same key replays without a call; never retried automatically', async () => {
    const { service, store, manager } = setup();
    manager.cancel.mockRejectedValueOnce(
      new ProviderActionUnknownError('timeout'),
    );
    const first = await service.cancel('shp-1', 'u', REASON, 'k1');
    expect(first.status).toBe(202);
    expect(first.body.status).toBe('CANCEL_REQUESTED');
    expect(first.body.lastEvent?.description).toMatch(/No se pudo confirmar/);
    const replay = await service.cancel('shp-1', 'u', REASON, 'k1');
    expect(replay.status).toBe(202);
    expect(manager.cancel).toHaveBeenCalledTimes(1);
    expect(store.shipment.cancelFromStatus).toBe('PURCHASED');
    // A later cancel call (new key) reconciles it with the provider.
    const later = await service.cancel('shp-1', 'u', REASON, 'k2');
    expect(later.status).toBe(200);
    expect(later.body.status).toBe('CANCELLED');
    expect(manager.cancel).toHaveBeenCalledTimes(2);
  });

  it('provider pending → 202 CANCEL_REQUESTED with refund PENDING', async () => {
    const { service, manager } = setup();
    manager.cancel.mockResolvedValue({ kind: 'pending' });
    const result = await service.cancel('shp-1', 'u', REASON, 'k1');
    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({
      status: 'CANCEL_REQUESTED',
      refund: { status: 'PENDING' },
    });
  });

  it('definite refusal → 409 SHIPMENT_NOT_CANCELLABLE {reason PROVIDER_REFUSED, message}; status restored; same key may retry', async () => {
    const store = new MemoryActionStore();
    store.shipment.status = 'PICKUP_REQUESTED';
    const { service, manager } = setup(fakeManager(), store);
    manager.cancel.mockRejectedValueOnce(
      new ProviderCancelRefusedError(
        'PROVIDER_REFUSED',
        'La guía no puede ser cancelada pasados 3 días de su creación',
      ),
    );
    expect(
      await failure(service.cancel('shp-1', 'u', REASON, 'k1')),
    ).toMatchObject({
      status: 409,
      body: {
        code: 'SHIPMENT_NOT_CANCELLABLE',
        details: {
          status: 'PICKUP_REQUESTED',
          reason: 'PROVIDER_REFUSED',
          message:
            'La guía no puede ser cancelada pasados 3 días de su creación',
        },
      },
    });
    expect(store.shipment).toMatchObject({
      status: 'PICKUP_REQUESTED',
      cancelRequestedAt: null,
      cancelReason: null,
    });
    expect(store.shipment.events[0].description).toMatch(/rechaz/i);
    expect(store.slots.get('shipment_cancel:k1')?.status).toBe('FAILED');
    expect((await service.cancel('shp-1', 'u', REASON, 'k1')).status).toBe(200);
  });

  it('T6 verify D1: the store reports another cancel in flight → 409 SHIPMENT_CANCEL_IN_PROGRESS {shipmentId}, no provider call', async () => {
    const store = new MemoryActionStore();
    Object.assign(store.shipment, {
      status: 'CANCEL_REQUESTED',
      cancelFromStatus: 'PURCHASED',
    });
    store.cancelInFlight = true;
    const { service, manager } = setup(fakeManager(), store);
    expect(
      await failure(service.cancel('shp-1', 'u', REASON, 'other-key')),
    ).toMatchObject({
      status: 409,
      body: {
        code: 'SHIPMENT_CANCEL_IN_PROGRESS',
        details: { shipmentId: 'shp-1' },
      },
    });
    expect(manager.cancel).not.toHaveBeenCalled();
    expect(store.slots.has('shipment_cancel:other-key')).toBe(false);
  });

  it('T6 verify D1: a refusal after the shipment already left CANCEL_REQUESTED answers the current shipment, not a 409', async () => {
    const { service, store, manager } = setup();
    manager.cancel.mockImplementation(async () => {
      store.shipment.status = 'CANCELLED';
      throw new ProviderCancelRefusedError('PROVIDER_REFUSED', null);
    });
    const result = await service.cancel('shp-1', 'u', REASON, 'k1');
    expect(result.status).toBe(200);
    expect(result.body.status).toBe('CANCELLED');
  });

  it('T6 verify D4: the 409 of a refused cancel carries the status actually restored', async () => {
    const { service, store, manager } = setup();
    manager.cancel.mockImplementation(async () => {
      // The store restores PICKUP_REQUESTED (a pickup is on record).
      store.restoreOverride = 'PICKUP_REQUESTED';
      throw new ProviderCancelRefusedError('PROVIDER_REFUSED', null);
    });
    expect(
      await failure(service.cancel('shp-1', 'u', REASON, 'k1')),
    ).toMatchObject({
      status: 409,
      body: { details: { status: 'PICKUP_REQUESTED' } },
    });
  });

  it('CANCELLATIONS_DISABLED / IN_TRANSIT refusals keep their reason', async () => {
    for (const reason of ['CANCELLATIONS_DISABLED', 'IN_TRANSIT'] as const) {
      const { service, manager } = setup();
      manager.cancel.mockRejectedValueOnce(
        new ProviderCancelRefusedError(reason, null),
      );
      expect(
        await failure(service.cancel('shp-1', 'u', REASON, 'k')),
      ).toMatchObject({
        status: 409,
        body: { details: { status: 'PURCHASED', reason } },
      });
    }
  });

  it('auth failure → 503 PROVIDER_AUTH_FAILED (restored); other definite failure → 502 PROVIDER_ERROR', async () => {
    const auth = setup();
    auth.manager.cancel.mockRejectedValueOnce(
      new ProviderActionRejectedError('PROVIDER_AUTH_FAILED', 'token'),
    );
    expect(
      await failure(auth.service.cancel('shp-1', 'u', REASON, 'k')),
    ).toMatchObject({
      status: 503,
      body: {
        code: 'PROVIDER_AUTH_FAILED',
        details: { provider: 'ENVIOS_PERROS' },
      },
    });
    expect(auth.store.shipment.status).toBe('PURCHASED');
    const other = setup();
    other.manager.cancel.mockRejectedValueOnce(
      new ProviderActionRejectedError('PROVIDER_ERROR', '400'),
    );
    expect(
      await failure(other.service.cancel('shp-1', 'u', REASON, 'k')),
    ).toMatchObject({ status: 502, body: { code: 'PROVIDER_ERROR' } });
  });

  it('same key with another reason → 409 IDEMPOTENCY_KEY_CONFLICT; unknown shipment → 404; provider gone → 503', async () => {
    const { service } = setup();
    await service.cancel('shp-1', 'u', REASON, 'k1');
    expect(
      await failure(
        service.cancel('shp-1', 'u', { reason: 'Otro motivo' }, 'k1'),
      ),
    ).toMatchObject({
      status: 409,
      body: { code: 'IDEMPOTENCY_KEY_CONFLICT' },
    });
    expect(
      await failure(service.cancel('shp-x', 'u', REASON, 'k9')),
    ).toMatchObject({ status: 404, body: { code: 'SHIPMENT_NOT_FOUND' } });
    const none = new ShipmentActionsService(
      new MemoryActionStore(),
      [],
      () => NOW,
    );
    expect(await failure(none.cancel('shp-1', 'u', REASON, 'k'))).toMatchObject(
      { status: 503, body: { code: 'PROVIDER_NOT_CONNECTED' } },
    );
  });
});

describe('ShipmentActionsService.pickup (§4.6, §10.6)', () => {
  it('Envíos Perros: validates the rules, commits REQUESTING, requests it → PICKUP_REQUESTED; 200', async () => {
    const { service, store, manager } = setup();
    manager.requestPickup.mockImplementation(async (request) => {
      expect(store.shipment.pickupStatus).toBe('REQUESTING');
      expect(request).toEqual({
        providerShipmentId: 'TN1',
        trackingNumber: 'TN1',
        date: '2026-12-03',
        windowFrom: '12:00',
        windowTo: null,
        packages: 1,
        totalWeightGrams: 2500,
      });
      return {
        ref: 'PICKUP-1',
        date: '2026-12-03',
        windowFrom: '11:00',
        windowTo: '16:00',
      };
    });
    const result = await service.pickup(
      'shp-1',
      'u',
      { date: '2026-12-03', windowFrom: '12:00' },
      'p1',
    );
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: 'PICKUP_REQUESTED',
      pickup: {
        status: 'REQUESTED',
        date: '2026-12-03',
        windowFrom: '11:00',
        windowTo: '16:00',
        ref: 'PICKUP-1',
      },
      lastEvent: { status: 'PICKUP_REQUESTED' },
    });
    expect(manager.assertPurchaseAllowed).toHaveBeenCalled();
  });

  it.each([
    ['the label day (too early)', { date: '2026-12-02' }],
    ['5 days after the label', { date: '2026-12-07' }],
    ['a Saturday inside the range', { date: '2026-12-05' }],
    ['a window before 11:00', { date: '2026-12-03', windowFrom: '09:00' }],
    [
      'a window ending after 19:00',
      { date: '2026-12-03', windowFrom: '17:00', windowTo: '20:00' },
    ],
    [
      'a range spanning two documented windows',
      { date: '2026-12-03', windowFrom: '11:00', windowTo: '19:00' },
    ],
    [
      'a window ending before it starts',
      { date: '2026-12-03', windowFrom: '15:00', windowTo: '12:00' },
    ],
  ])(
    'Envíos Perros %s → 422 PICKUP_DATE_OUT_OF_RANGE with the rules, no call',
    async (_label, body) => {
      const { service, manager, store } = setup();
      expect(
        await failure(service.pickup('shp-1', 'u', body, 'p')),
      ).toMatchObject({
        status: 422,
        body: {
          code: 'PICKUP_DATE_OUT_OF_RANGE',
          details: {
            earliestDate: '2026-12-03',
            latestDate: '2026-12-05',
            windows: [
              { from: '11:00', to: '16:00' },
              { from: '12:00', to: '17:00' },
              { from: '13:00', to: '18:00' },
              { from: '14:00', to: '19:00' },
            ],
          },
        },
      });
      expect(manager.requestPickup).not.toHaveBeenCalled();
      expect(store.shipment.pickupStatus).toBeNull();
    },
  );

  it('no pickup for the option (Estafeta / unavailable / at purchase only) → 422 PICKUP_NOT_AVAILABLE {carrier, service}', async () => {
    const estafeta = new MemoryActionStore();
    estafeta.shipment.carrier = 'Estafeta';
    estafeta.context = { option: null, weightGrams: 2500 };
    const a = setup(fakeManager(), estafeta);
    expect(
      await failure(
        a.service.pickup('shp-1', 'u', { date: '2026-12-03' }, 'p'),
      ),
    ).toMatchObject({
      status: 422,
      body: {
        code: 'PICKUP_NOT_AVAILABLE',
        details: { carrier: 'Estafeta', service: 'Económica' },
      },
    });
    const unavailable = new MemoryActionStore();
    unavailable.context = {
      option: {
        carrier: 'DHL',
        service: 'Económica',
        pickup: { ...unavailable.context.option!.pickup!, available: false },
      },
      weightGrams: 2500,
    };
    const b = setup(fakeManager(), unavailable);
    expect(
      await failure(
        b.service.pickup('shp-1', 'u', { date: '2026-12-03' }, 'p'),
      ),
    ).toMatchObject({ status: 422, body: { code: 'PICKUP_NOT_AVAILABLE' } });
    expect(b.manager.requestPickup).not.toHaveBeenCalled();
  });

  it('already requested → 409 PICKUP_ALREADY_REQUESTED {pickupDate}; not purchased / moving → 409 SHIPMENT_NOT_ACTIVE', async () => {
    const requested = new MemoryActionStore();
    Object.assign(requested.shipment, {
      status: 'PICKUP_REQUESTED',
      pickupStatus: 'REQUESTED',
      pickupDate: new Date('2026-12-03T00:00:00.000Z'),
    });
    const a = setup(fakeManager(), requested);
    expect(
      await failure(
        a.service.pickup('shp-1', 'u', { date: '2026-12-04' }, 'p'),
      ),
    ).toMatchObject({
      status: 409,
      body: {
        code: 'PICKUP_ALREADY_REQUESTED',
        details: { pickupDate: '2026-12-03', pickupStatus: 'REQUESTED' },
      },
    });
    // T6 verify D4: CANCEL_REQUESTED wins over a pickup on record.
    const cancelling = new MemoryActionStore();
    Object.assign(cancelling.shipment, {
      status: 'CANCEL_REQUESTED',
      pickupStatus: 'REQUESTED',
      pickupDate: new Date('2026-12-03T00:00:00.000Z'),
    });
    expect(
      await failure(
        setup(fakeManager(), cancelling).service.pickup(
          'shp-1',
          'u',
          { date: '2026-12-04' },
          'p',
        ),
      ),
    ).toMatchObject({
      status: 409,
      body: {
        code: 'SHIPMENT_NOT_ACTIVE',
        details: { status: 'CANCEL_REQUESTED' },
      },
    });
    for (const status of [
      'IN_TRANSIT',
      'CANCEL_REQUESTED',
      'CANCELLED',
      'PURCHASE_UNKNOWN',
    ] as const) {
      const store = new MemoryActionStore();
      store.shipment.status = status;
      const { service } = setup(fakeManager(), store);
      expect(
        await failure(
          service.pickup('shp-1', 'u', { date: '2026-12-03' }, 'p'),
        ),
      ).toMatchObject({
        status: 409,
        body: { code: 'SHIPMENT_NOT_ACTIVE', details: { status } },
      });
    }
  });

  it('purchase guard → 403 before any write or call', async () => {
    const { service, store, manager } = setup();
    manager.assertPurchaseAllowed.mockImplementation(() => {
      throw new ProductionPurchaseBlockedError('ENVIOS_PERROS', 'production');
    });
    expect(
      await failure(service.pickup('shp-1', 'u', { date: '2026-12-03' }, 'p')),
    ).toMatchObject({
      status: 403,
      body: { code: 'PRODUCTION_PURCHASE_BLOCKED' },
    });
    expect(store.shipment.pickupStatus).toBeNull();
    expect(manager.requestPickup).not.toHaveBeenCalled();
  });

  it('provider refusal → mapped 422 / 409, pickup cleared, slot FAILED (same key may retry)', async () => {
    const { service, store, manager } = setup();
    manager.requestPickup.mockRejectedValueOnce(
      new ProviderPickupRefusedError(
        'PICKUP_DATE_OUT_OF_RANGE',
        'La hora seleccionada ya ha pasado.',
      ),
    );
    expect(
      await failure(service.pickup('shp-1', 'u', { date: '2026-12-03' }, 'p1')),
    ).toMatchObject({
      status: 422,
      body: {
        code: 'PICKUP_DATE_OUT_OF_RANGE',
        details: {
          earliestDate: '2026-12-03',
          latestDate: '2026-12-05',
          message: 'La hora seleccionada ya ha pasado.',
        },
      },
    });
    expect(store.shipment.pickupStatus).toBeNull();
    expect(store.slots.get('shipment_pickup:p1')?.status).toBe('FAILED');
    manager.requestPickup.mockRejectedValueOnce(
      new ProviderPickupRefusedError('PICKUP_NOT_AVAILABLE', 'No disponible'),
    );
    expect(
      await failure(service.pickup('shp-1', 'u', { date: '2026-12-03' }, 'p1')),
    ).toMatchObject({
      status: 422,
      body: {
        code: 'PICKUP_NOT_AVAILABLE',
        details: { carrier: 'DHL', service: 'Económica' },
      },
    });
    manager.requestPickup.mockRejectedValueOnce(
      new ProviderActionRejectedError('PROVIDER_VALIDATION', 'x', 'formato'),
    );
    expect(
      await failure(service.pickup('shp-1', 'u', { date: '2026-12-03' }, 'p1')),
    ).toMatchObject({
      status: 422,
      body: {
        code: 'PROVIDER_VALIDATION',
        details: { provider: 'ENVIOS_PERROS', message: 'formato' },
      },
    });
    expect(
      (await service.pickup('shp-1', 'u', { date: '2026-12-03' }, 'p1')).status,
    ).toBe(200);
  });

  it('uncertain outcome → 202, pickup UNKNOWN; replay without call; a new request → 409 PICKUP_ALREADY_REQUESTED', async () => {
    const { service, manager } = setup();
    manager.requestPickup.mockRejectedValueOnce(
      new ProviderActionUnknownError('timeout'),
    );
    const first = await service.pickup(
      'shp-1',
      'u',
      { date: '2026-12-03' },
      'p1',
    );
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({
      status: 'PURCHASED',
      pickup: { status: 'UNKNOWN', date: '2026-12-03' },
    });
    expect(
      (await service.pickup('shp-1', 'u', { date: '2026-12-03' }, 'p1')).status,
    ).toBe(202);
    expect(manager.requestPickup).toHaveBeenCalledTimes(1);
    expect(
      await failure(service.pickup('shp-1', 'u', { date: '2026-12-04' }, 'p2')),
    ).toMatchObject({
      status: 409,
      body: { code: 'PICKUP_ALREADY_REQUESTED' },
    });
  });

  it('§10.6: the shipment view pickup.rules are exactly what this validation accepts', async () => {
    const probe = new MemoryActionStore();
    const rules = toShipmentView(probe.shipment, [], {
      option: probe.context.option,
      now: NOW,
    }).pickup!.rules!;
    expect(rules).toMatchObject({
      earliestDate: '2026-12-03',
      latestDate: '2026-12-05',
    });
    const outside = [
      { date: '2026-12-02' }, // before earliestDate
      { date: '2026-12-07' }, // after latestDate
      { date: rules.earliestDate!, windowFrom: '10:00' }, // outside windows
    ];
    for (const body of outside) {
      const { service, manager } = setup();
      expect(
        await failure(service.pickup('shp-1', 'u', body, 'p')),
      ).toMatchObject({
        status: 422,
        body: {
          code: 'PICKUP_DATE_OUT_OF_RANGE',
          details: {
            earliestDate: rules.earliestDate,
            latestDate: rules.latestDate,
            windows: rules.windows,
          },
        },
      });
      expect(manager.requestPickup).not.toHaveBeenCalled();
    }
    for (const date of [rules.earliestDate!, '2026-12-04']) {
      const { service } = setup();
      const result = await service.pickup(
        'shp-1',
        'u',
        { date, windowFrom: rules.windows![0].from },
        'p',
      );
      expect(result.status).toBe(200);
      // Action responses carry the same rules.
      expect(result.body.pickup).toMatchObject({ status: 'REQUESTED', rules });
    }
  });

  it('Skydropx: only the past is refused locally; the provider coverage decides the rest', async () => {
    const manager = fakeManager('SKYDROPX');
    const store = new MemoryActionStore();
    store.shipment.provider = 'SKYDROPX';
    store.context = {
      option: {
        carrier: 'DHL',
        service: 'Económica',
        pickup: {
          available: true,
          requiredAtPurchase: false,
          earliestDate: null,
          latestDate: null,
          weekdaysOnly: null,
          windows: null,
        },
      },
      weightGrams: 2500,
    };
    const { service } = setup(manager, store);
    expect(
      await failure(service.pickup('shp-1', 'u', { date: '2026-12-01' }, 'p')),
    ).toMatchObject({
      status: 422,
      body: {
        code: 'PICKUP_DATE_OUT_OF_RANGE',
        details: {
          earliestDate: '2026-12-02',
          latestDate: null,
          windows: null,
        },
      },
    });
    manager.requestPickup.mockRejectedValueOnce(
      new ProviderPickupRefusedError('PICKUP_DATE_OUT_OF_RANGE', null, {
        earliestDate: '2026-12-03',
        latestDate: '2026-12-04',
        windows: [{ from: '09:00', to: '14:00' }],
      }),
    );
    expect(
      await failure(service.pickup('shp-1', 'u', { date: '2026-12-09' }, 'p')),
    ).toMatchObject({
      status: 422,
      body: {
        code: 'PICKUP_DATE_OUT_OF_RANGE',
        details: {
          earliestDate: '2026-12-03',
          latestDate: '2026-12-04',
          windows: [{ from: '09:00', to: '14:00' }],
        },
      },
    });
    expect(
      (await service.pickup('shp-1', 'u', { date: '2026-12-08' }, 'p2')).status,
    ).toBe(200);
  });
});
