/**
 * pos-orders-shipping / T5 (S6; contract §5.2, §6.1) — Skydropx webhook:
 * signature check and payload reading. Pure.
 *
 * Documented (OpenAPI tag «Webhooks», sb-pro.skydropx.com/es-MX/api-docs.json,
 * read 2026-12-02): created in the panel (Conexiones → Webhooks); the auth
 * header name is configurable there (default `Authorization`, 3–25 chars, no
 * spaces); HMAC mode sends `Authorization: HMAC <firma>` where the signature
 * is HMAC-SHA512 of the RAW request body (exact bytes) with the secret,
 * lower-case hex. Shipment events are `data.type = "packages"` with
 * `attributes.status` (created, picked_up, in_transit, last_mile,
 * delivery_attempt, delivered, delivered_to_branch, exception, in_return,
 * canceled, error), `attributes.tracking_number`, `attributes.event_description`
 * and the Skydropx shipment id in `relationships.shipment.data.id`. No event
 * timestamp is documented.
 *
 * Accepted signature values: `HMAC <hex>` (any case of «HMAC») or the bare
 * hex (ASSUMPTION, harmless: same secret, same digest). Compared with
 * `timingSafeEqual` on the decoded bytes. The Bearer-token mode is not
 * supported (the owner must choose HMAC in the panel).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NormalizedTrackingEvent } from '../../../../shipping/pos-quotes/domain/shipping-label-provider.port';
import {
  mapProviderTrackingStatus,
  parseProviderTimestamp,
} from '../../../../shipping/pos-quotes/domain/tracking-status';

export const SKYDROPX_WEBHOOK_PATH = '/webhooks/skydropx';
/** Bound of the raw body (route-scoped parser). */
export const SKYDROPX_WEBHOOK_BODY_LIMIT_BYTES = 256 * 1024;
export const DEFAULT_SKYDROPX_WEBHOOK_HEADER = 'authorization';

export interface SkydropxWebhookOptions {
  /** SKYDROPX_WEBHOOK_SECRET; null → the route answers 404. */
  secret: string | null;
  /** Lower-cased header carrying the signature (SKYDROPX_WEBHOOK_HEADER). */
  headerName: string;
}

export const SKYDROPX_WEBHOOK_OPTIONS = Symbol('SKYDROPX_WEBHOOK_OPTIONS');

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{3,25}$/;

export function readSkydropxWebhookOptions(env: {
  get(key: string): string | undefined;
}): SkydropxWebhookOptions {
  const secret = env.get('SKYDROPX_WEBHOOK_SECRET')?.trim() || null;
  const header = env.get('SKYDROPX_WEBHOOK_HEADER')?.trim() ?? '';
  return {
    secret,
    headerName: HEADER_NAME.test(header)
      ? header.toLowerCase()
      : DEFAULT_SKYDROPX_WEBHOOK_HEADER,
  };
}

const HEX_SHA512 = /^[0-9a-f]{128}$/i;

export function verifySkydropxSignature(
  rawBody: Buffer,
  headerValue: string | string[] | undefined,
  secret: string,
): boolean {
  if (typeof headerValue !== 'string') return false;
  const value = headerValue.trim().replace(/^hmac\s+/i, '');
  if (!HEX_SHA512.test(value)) return false;
  const expected = createHmac('sha512', secret).update(rawBody).digest();
  const received = Buffer.from(value, 'hex');
  return (
    received.length === expected.length && timingSafeEqual(received, expected)
  );
}

export interface SkydropxWebhookEvent {
  providerShipmentId: string | null;
  trackingNumber: string | null;
  event: NormalizedTrackingEvent;
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

/** A package status event, or null for anything else (ignored). */
export function parseSkydropxWebhook(
  body: unknown,
): SkydropxWebhookEvent | null {
  const data = obj(obj(body)?.data);
  const type = text(data?.type)?.toLowerCase();
  if (!data || (type !== 'packages' && type !== 'package')) return null;
  const attributes = obj(data.attributes) ?? {};
  const raw = text(attributes.status);
  if (!raw) return null;
  const providerShipmentId = text(
    obj(obj(obj(data.relationships)?.shipment)?.data)?.id,
  );
  const trackingNumber = text(attributes.tracking_number);
  if (!providerShipmentId && !trackingNumber) return null;
  return {
    providerShipmentId,
    trackingNumber,
    event: {
      occurredAt: parseProviderTimestamp(
        attributes.updated_at ?? attributes.occurred_at,
      ),
      status: mapProviderTrackingStatus('SKYDROPX', raw),
      rawStatus: raw,
      description: text(attributes.event_description),
      location: null,
    },
  };
}
