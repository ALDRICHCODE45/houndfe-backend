import { createRequire } from 'node:module';
import request from 'supertest';
import { installSkydropxWebhookBodyParser } from './skydropx-webhook-body-parser';
import { SKYDROPX_WEBHOOK_BODY_LIMIT_BYTES } from './skydropx-webhook';

const localRequire = createRequire(__filename);
const express = createRequire(localRequire.resolve('@nestjs/platform-express'))(
  'express',
) as typeof import('express');

function app() {
  const server = express();
  installSkydropxWebhookBodyParser(server as never);
  // What Nest mounts later: the default JSON parser.
  server.use(express.json());
  server.post('/webhooks/skydropx', (req, res) => {
    res.json({
      isBuffer: Buffer.isBuffer(req.body),
      text: Buffer.isBuffer(req.body) ? req.body.toString('utf8') : null,
    });
  });
  server.post('/other', (req, res) => {
    res.json({
      isBuffer: Buffer.isBuffer(req.body),
      body: req.body as unknown,
    });
  });
  return server;
}

describe('installSkydropxWebhookBodyParser', () => {
  it('keeps the exact raw bytes on POST /webhooks/skydropx (any content type)', async () => {
    const raw = '{"data":  {"type":"packages"}}';
    for (const type of [
      'application/json',
      'text/plain',
      'application/json; charset=utf-8',
    ]) {
      const res = await request(app())
        .post('/webhooks/skydropx')
        .set('Content-Type', type)
        .send(raw);
      expect(res.body).toEqual({ isBuffer: true, text: raw });
    }
  });

  it('other routes keep the default JSON parser', async () => {
    const res = await request(app())
      .post('/other')
      .set('Content-Type', 'application/json')
      .send('{"a":1}');
    expect(res.body).toEqual({ isBuffer: false, body: { a: 1 } });
  });

  it('a body over 256 KB → 413 with a fixed body', async () => {
    const res = await request(app())
      .post('/webhooks/skydropx')
      .set('Content-Type', 'application/json')
      .send('x'.repeat(SKYDROPX_WEBHOOK_BODY_LIMIT_BYTES + 1));
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ statusCode: 413, message: 'Payload Too Large' });
  });
});
