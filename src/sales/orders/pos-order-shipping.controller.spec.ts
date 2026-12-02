/**
 * pos-orders-shipping / T2 (S3b, S8) — route metadata and the client
 * disconnect wiring of the POS quote route.
 */
import { EventEmitter } from 'node:events';
import type { HttpException } from '@nestjs/common';
import { PERMISSIONS_KEY } from '../../auth/authorization/decorators/require-permissions.decorator';
import { QuoteAbortedError } from '../../shipping/pos-quotes/application/quote-all-providers';
import { clientDisconnectSignal } from './client-disconnect';
import { PosOrderShippingController } from './pos-order-shipping.controller';
import type { PosOrderShippingService } from './pos-order-shipping.service';

class FakeResponse extends EventEmitter {
  writableEnded = false;
}

const user = { userId: 'u1' } as never;

describe('clientDisconnectSignal (S3b)', () => {
  it('aborts when the response closes before it was written', () => {
    const res = new FakeResponse();
    const { signal } = clientDisconnectSignal(res);
    res.emit('close');
    expect(signal.aborted).toBe(true);
  });

  it('does not abort on the normal close after the response ended', () => {
    const res = new FakeResponse();
    const { signal } = clientDisconnectSignal(res);
    res.writableEnded = true;
    res.emit('close');
    expect(signal.aborted).toBe(false);
  });

  it('dispose removes the listener', () => {
    const res = new FakeResponse();
    const { signal, dispose } = clientDisconnectSignal(res);
    dispose();
    res.emit('close');
    expect(signal.aborted).toBe(false);
    expect(res.listenerCount('close')).toBe(0);
  });
});

describe('PosOrderShippingController', () => {
  const permissions = (method: keyof PosOrderShippingController) =>
    Reflect.getMetadata(
      PERMISSIONS_KEY,
      PosOrderShippingController.prototype[method],
    ) as unknown;

  it('guards every route with the contract permission (§2.1, §10.7)', () => {
    expect(permissions('setFulfillment')).toEqual([['update', 'Sale']]);
    expect(permissions('clearFulfillment')).toEqual([['update', 'Sale']]);
    expect(permissions('quote')).toEqual([['update', 'Sale']]);
    expect(permissions('select')).toEqual([['update', 'Sale']]);
    expect(permissions('adjustCharge')).toEqual([['update', 'ShippingCharge']]);
  });

  it('passes the disconnect signal and the update:ShippingCharge ability to the quote', async () => {
    const quote = jest
      .fn<Promise<unknown>, [string, unknown, unknown]>()
      .mockResolvedValue({ quoteId: 'shq_x' });
    const controller = new PosOrderShippingController({
      quote,
    } as unknown as PosOrderShippingService);
    const res = new FakeResponse();
    const can = jest.fn().mockReturnValue(true);
    await controller.quote('s1', {}, user, { ability: { can } }, res);
    const context = quote.mock.calls[0][2] as {
      signal: AbortSignal;
      canOverridePackage: boolean;
    };
    expect(can).toHaveBeenCalledWith('update', 'ShippingCharge');
    expect(context.canOverridePackage).toBe(true);
    expect(context.signal.aborted).toBe(false);
    expect(res.listenerCount('close')).toBe(0);
  });

  it('aborts the running quote when the client disconnects', async () => {
    let seen: AbortSignal | undefined;
    const quote = jest.fn(
      (_id: string, _dto: unknown, context: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          seen = context.signal;
          context.signal.addEventListener('abort', () =>
            reject(new QuoteAbortedError()),
          );
        }),
    );
    const controller = new PosOrderShippingController({
      quote,
    } as unknown as PosOrderShippingService);
    const res = new FakeResponse();
    const pending = controller.quote('s1', {}, user, {}, res);
    res.emit('close');
    const error = (await pending.catch((e: unknown) => e)) as HttpException;
    expect(seen?.aborted).toBe(true);
    expect(error.getStatus()).toBe(499);
    expect(quote.mock.calls[0][2]).toMatchObject({ canOverridePackage: false });
  });
});
