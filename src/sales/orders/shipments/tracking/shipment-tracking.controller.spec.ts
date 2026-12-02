import { createHmac } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import type { Request, Response } from 'express';
import { PERMISSIONS_KEY } from '../../../../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../../../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../../../../shared/tenant/tenant-context.guard';
import {
  ShipmentTrackingController,
  SkydropxWebhookController,
} from './shipment-tracking.controller';
import { TrackingRefreshTooSoonError } from './shipment-tracking.service';

const ID = '11111111-1111-4111-8111-111111111111';

function response() {
  const headers: Record<string, string> = {};
  return {
    headers,
    res: {
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
    } as unknown as Response,
  };
}

describe('ShipmentTrackingController (POST /shipments/:id/tracking/refresh)', () => {
  it('is JWT + tenant + permissions guarded with read:Shipment', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, ShipmentTrackingController),
    ).toEqual([JwtAuthGuard, TenantContextGuard, PermissionsGuard]);
    expect(
      Reflect.getMetadata(
        PERMISSIONS_KEY,
        // eslint-disable-next-line @typescript-eslint/unbound-method
        ShipmentTrackingController.prototype.refresh,
      ),
    ).toEqual([['read', 'Shipment']]);
  });

  it('returns the view; a 429 sets Retry-After before rethrowing', async () => {
    const service = { refresh: jest.fn() };
    const controller = new ShipmentTrackingController(service as never);
    service.refresh.mockResolvedValueOnce({ id: ID });
    const ok = response();
    await expect(controller.refresh(ID, ok.res)).resolves.toEqual({ id: ID });
    expect(ok.headers['Retry-After']).toBeUndefined();

    service.refresh.mockRejectedValueOnce(new TrackingRefreshTooSoonError(37));
    const tooSoon = response();
    await expect(controller.refresh(ID, tooSoon.res)).rejects.toBeInstanceOf(
      TrackingRefreshTooSoonError,
    );
    expect(tooSoon.headers['Retry-After']).toBe('37');
  });
});

describe('SkydropxWebhookController (POST /webhooks/skydropx)', () => {
  const SECRET = 'whsec';
  const body = Buffer.from(JSON.stringify({ data: { type: 'packages' } }));
  const sign = (raw: Buffer) =>
    `HMAC ${createHmac('sha512', SECRET).update(raw).digest('hex')}`;
  const req = (raw: unknown, headers: Record<string, string> = {}) =>
    ({ body: raw, headers }) as unknown as Request;

  const setup = (secret: string | null = SECRET) => {
    const service = {
      handleSkydropxWebhook: jest.fn(() => Promise.resolve('ingested')),
    };
    const controller = new SkydropxWebhookController(service as never, {
      secret,
      headerName: 'authorization',
    });
    return { controller, service };
  };

  const statusOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      if (error instanceof HttpException) {
        return { status: error.getStatus(), body: error.getResponse() };
      }
      throw error;
    }
    return { status: 200, body: null };
  };

  it('has no guards (public; never the tenant / JWT chain)', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, SkydropxWebhookController),
    ).toBeUndefined();
  });

  it('without SKYDROPX_WEBHOOK_SECRET → 404 (route disabled), nothing read', async () => {
    const { controller, service } = setup(null);
    expect(
      await statusOf(
        controller.receive(req(body, { authorization: sign(body) })),
      ),
    ).toMatchObject({ status: 404 });
    expect(service.handleSkydropxWebhook).not.toHaveBeenCalled();
  });

  it('missing / bad signature or a non-raw body → 401 with a fixed body', async () => {
    const { controller, service } = setup();
    for (const request of [
      req(body),
      req(body, { authorization: 'HMAC deadbeef' }),
      req({ data: {} }, { authorization: sign(body) }),
    ]) {
      expect(await statusOf(controller.receive(request))).toEqual({
        status: 401,
        body: { statusCode: 401, message: 'Unauthorized' },
      });
    }
    expect(service.handleSkydropxWebhook).not.toHaveBeenCalled();
  });

  it('valid signature → parsed body to the service, 200 { received: true }', async () => {
    const { controller, service } = setup();
    await expect(
      controller.receive(req(body, { authorization: sign(body) })),
    ).resolves.toEqual({ received: true });
    expect(service.handleSkydropxWebhook).toHaveBeenCalledWith({
      data: { type: 'packages' },
    });
  });

  it('signed but malformed JSON → 400 without echoing the body', async () => {
    const { controller } = setup();
    const bad = Buffer.from('{not json');
    expect(
      await statusOf(
        controller.receive(req(bad, { authorization: sign(bad) })),
      ),
    ).toEqual({
      status: 400,
      body: { statusCode: 400, message: 'Invalid payload' },
    });
  });
});
