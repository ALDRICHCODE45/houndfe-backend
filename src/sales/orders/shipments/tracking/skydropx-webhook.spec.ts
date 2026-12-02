import { createHmac } from 'node:crypto';
import {
  parseSkydropxWebhook,
  readSkydropxWebhookOptions,
  verifySkydropxSignature,
} from './skydropx-webhook';

const SECRET = 'whsec-test';
const BODY = Buffer.from('{"data":{"type":"packages"}}');
const hex = (body: Buffer, secret = SECRET) =>
  createHmac('sha512', secret).update(body).digest('hex');

describe('verifySkydropxSignature (HMAC-SHA512 hex over the raw body)', () => {
  it('accepts «HMAC <hex>» (documented) and the bare hex', () => {
    expect(verifySkydropxSignature(BODY, `HMAC ${hex(BODY)}`, SECRET)).toBe(
      true,
    );
    expect(verifySkydropxSignature(BODY, `hmac ${hex(BODY)}`, SECRET)).toBe(
      true,
    );
    expect(verifySkydropxSignature(BODY, hex(BODY), SECRET)).toBe(true);
  });

  it('rejects a wrong secret, a changed body, a truncated / non-hex / missing signature', () => {
    expect(
      verifySkydropxSignature(BODY, `HMAC ${hex(BODY, 'other')}`, SECRET),
    ).toBe(false);
    expect(
      verifySkydropxSignature(
        Buffer.from('{"data":{"type":"packages"} }'),
        `HMAC ${hex(BODY)}`,
        SECRET,
      ),
    ).toBe(false);
    expect(
      verifySkydropxSignature(BODY, `HMAC ${hex(BODY).slice(0, 64)}`, SECRET),
    ).toBe(false);
    expect(verifySkydropxSignature(BODY, 'HMAC zz', SECRET)).toBe(false);
    expect(verifySkydropxSignature(BODY, 'Bearer abc', SECRET)).toBe(false);
    expect(verifySkydropxSignature(BODY, undefined, SECRET)).toBe(false);
    expect(verifySkydropxSignature(BODY, ['a', 'b'], SECRET)).toBe(false);
  });
});

describe('readSkydropxWebhookOptions', () => {
  const env = (values: Record<string, string>) => ({
    get: (key: string) => values[key],
  });

  it('secret from SKYDROPX_WEBHOOK_SECRET; header default Authorization (lower-cased)', () => {
    expect(readSkydropxWebhookOptions(env({}))).toEqual({
      secret: null,
      headerName: 'authorization',
    });
    expect(
      readSkydropxWebhookOptions(
        env({
          SKYDROPX_WEBHOOK_SECRET: ' s3cret ',
          SKYDROPX_WEBHOOK_HEADER: 'X-Skydropx-Signature',
        }),
      ),
    ).toEqual({ secret: 's3cret', headerName: 'x-skydropx-signature' });
  });

  it('an invalid header name (docs: 3–25 chars, no spaces) falls back to Authorization', () => {
    for (const bad of ['ab', 'with space', 'x'.repeat(26)]) {
      expect(
        readSkydropxWebhookOptions(env({ SKYDROPX_WEBHOOK_HEADER: bad }))
          .headerName,
      ).toBe('authorization');
    }
  });
});

describe('parseSkydropxWebhook (documented «Envíos» payload)', () => {
  const pkg = (
    attributes: Record<string, unknown>,
    shipmentId: unknown = 'sky-1',
  ) => ({
    data: {
      id: 'pkg-1',
      type: 'packages',
      attributes,
      relationships: {
        shipment: { data: { id: shipmentId, type: 'shipments' } },
      },
    },
  });

  it('maps a package status event; no provider timestamp → occurredAt null', () => {
    expect(
      parseSkydropxWebhook(
        pkg({
          status: 'last_mile',
          tracking_number: '794874381730',
          event_description: 'En ruta de entrega - Cordoba',
          returned: false,
          returned_status: null,
        }),
      ),
    ).toEqual({
      providerShipmentId: 'sky-1',
      trackingNumber: '794874381730',
      event: {
        occurredAt: null,
        status: 'OUT_FOR_DELIVERY',
        rawStatus: 'last_mile',
        description: 'En ruta de entrega - Cordoba',
        location: null,
      },
    });
  });

  it('in_return → RETURNED; an unknown status is kept with status null', () => {
    expect(
      parseSkydropxWebhook(
        pkg({
          status: 'in_return',
          tracking_number: 'T',
          event_description: '',
          returned: true,
          returned_status: 'in_transit',
        }),
      )?.event,
    ).toMatchObject({
      status: 'RETURNED',
      rawStatus: 'in_return',
      description: null,
    });
    expect(
      parseSkydropxWebhook(
        pkg({ status: 'lost_in_space', tracking_number: 'T' }),
      )?.event,
    ).toMatchObject({ status: null, rawStatus: 'lost_in_space' });
  });

  it('uses updated_at when present (ASSUMPTION: not documented for packages)', () => {
    expect(
      parseSkydropxWebhook(
        pkg({
          status: 'delivered',
          tracking_number: 'T',
          updated_at: '2026-12-02T12:00:00-06:00',
        }),
      )?.event.occurredAt,
    ).toEqual(new Date('2026-12-02T18:00:00.000Z'));
  });

  it('non-package payloads, no status, or no identifiers → null', () => {
    expect(
      parseSkydropxWebhook({
        data: { type: 'orders', attributes: { status: 'sent' } },
      }),
    ).toBeNull();
    expect(parseSkydropxWebhook(pkg({ tracking_number: 'T' }))).toBeNull();
    expect(parseSkydropxWebhook(pkg({ status: 'delivered' }, null))).toBeNull();
    expect(parseSkydropxWebhook(null)).toBeNull();
    expect(parseSkydropxWebhook([1])).toBeNull();
  });
});
