# 38 — POS orders («Pasar a pedido»), slice 5: carrier tracking

Contract: `docs/proposals/pos-orders-shipping-contract.md` v1 (§4.1, §4.4, §5, §10.3–§10.5, §11.6). Previous slice: [37-pos-orders-slice4-labels.md](37-pos-orders-slice4-labels.md). Everything is additive: counter sales, own route, store pickup, the bot and its `PATCH /chatbot-api/sales/:id/delivery` (ONLINE sales) are unchanged.

**Nothing in this slice has been called live against a provider.** Both trackers are built from the public docs (Envíos Perros v3 `trackLabelV3`; Skydropx OpenAPI `sb-pro.skydropx.com/es-MX/api-docs.json`, tag «Webhooks» and `GET /api/v1/shipments/tracking`, read 2026-12-02) and tested with fakes / mocked HTTP only. §8 lists what must be confirmed with the first real movements.

## 1. What changes for the POS

- A bought label now moves by itself: `PURCHASED` → `IN_TRANSIT` → `OUT_FOR_DELIVERY` → `DELIVERED` (or `EXCEPTION` / `RETURNED` / `CANCELLED`), from three sources: a poller (both providers, about every 2 h per shipment), the Skydropx webhook (immediate, when the owner configures it) and a manual refresh (§2).
- The order's sale `deliveryStatus` follows the shipment (§3): `SHIPPED` once the carrier has the package, `DELIVERED` when delivered. CARRIER orders become `DELIVERED` **only** from tracking.
- `order.shipment.lastEvent` (list rows), `order.shipments[].lastEvent` / `events` (detail) and `GET /shipments/:id` show the provider events (`source: "POLL"` or `"WEBHOOK"`; `"SYSTEM"` stays for the backend's own events).
- `order.actions` gains `refresh_tracking` (§4).

## 2. `POST /shipments/:id/tracking/refresh` — `read:Shipment`

Asks the provider now and stores what is new. No body.

- `200` → the shipment (body of handoff 37 §5, **every** event, newest first), after ingesting.
- At most **one refresh per shipment per minute** (shared by all users; the poller's pull counts too). Too soon → `429 TRACKING_REFRESH_TOO_SOON`, header `Retry-After: <seconds>` and `details.retryAfterSeconds`. Show «Actualizado hace un momento; intenta en N s» and disable the button for that time.
- A provider that answers «no events yet» is a `200` with the events unchanged (normal right after buying: the carrier has not scanned the package).

| HTTP | `code` | `details` | When |
| --- | --- | --- | --- |
| 404 | `SHIPMENT_NOT_FOUND` | — | unknown, another tenant, non-UUID |
| 409 | `SHIPMENT_NOT_TRACKABLE` | `{ status }` | **new** — not bought yet (`PURCHASING`, `PURCHASE_UNKNOWN`, `FAILED`) or already terminal (`DELIVERED`, `RETURNED`, `CANCELLED`), or `CANCEL_REQUESTED` |
| 429 | `TRACKING_REFRESH_TOO_SOON` | `{ retryAfterSeconds }` + `Retry-After` | within a minute of the last pull |
| 502 | `PROVIDER_ERROR` | `{ provider }` | the provider failed / timed out (20 s); try later. The minute slot is spent anyway. |
| 503 | `PROVIDER_NOT_CONNECTED` | `{ provider }` | provider credentials removed |
| 503 | `TRACKING_UNAVAILABLE` | `{ provider, reason: "PRODUCTION_BLOCKED_IN_NON_PRODUCTION" }` | **new** — dev/staging backend pointing at a production provider without `SHIPPING_ALLOW_PRODUCTION_READS=true` (§11.6). Never in production. |

Envelope as always: `{ statusCode, error, code, message, details? }`. Permission guard: `403` with `error: "INSUFFICIENT_PERMISSIONS"`.

## 3. Statuses and mapping

### 3.1 Shipment → sale (§5.1)

| Shipment `status` | Sale `deliveryStatus` | Notes |
| --- | --- | --- |
| `PURCHASING`, `PURCHASED`, `PURCHASE_UNKNOWN`, `PICKUP_REQUESTED` | `PENDING` (unchanged) | |
| `IN_TRANSIT`, `OUT_FOR_DELIVERY`, `EXCEPTION` | `SHIPPED` | also fills the sale `carrierName` (shipment carrier), `trackingRef` (tracking number) and `estimatedDeliveryAt` (Envíos Perros estimate when given) |
| `DELIVERED` | `DELIVERED` | final |
| `RETURNED`, `CANCELLED` | `PENDING` | the order may buy a new label (`buy_label`) |

Only CONFIRMED CARRIER orders are touched; a cancelled sale is never changed (its shipment still records events).

The sale follows **only its current shipment**, and only when that shipment's status **changes** (or, while it is still moving — `IN_TRANSIT` / `OUT_FOR_DELIVERY` / `EXCEPTION` — when new events refresh the carrier data / estimate):

- a late event of an old **cancelled** label (e.g. the carrier reports the cancellation again after the order bought a new label) is stored in that label's `events`, but the sale keeps following the new label (e.g. stays `SHIPPED`);
- a shipment that is already final (`DELIVERED`, `RETURNED`, `CANCELLED`) and receives more events (late scans, webhook retries) never changes the sale again.

### 3.2 Rules

- **Monotonic.** A shipment never goes back (an old «en tránsito» arriving after «en ruta de entrega» changes nothing). `DELIVERED`, `RETURNED` and `CANCELLED` are final. `EXCEPTION` applies only when it is the newest movement and recovers with a newer normal movement (e.g. `EXCEPTION` → `IN_TRANSIT`).
- **Unknown provider status.** Stored as an event with the provider's raw code and the shipment's current status (`events[].status` = the status the shipment kept); the shipment does not move. Show `description` when present.
- **Duplicates** are dropped (same time + provider status + description + location). Events **without a provider time** (Skydropx webhook package events) are compared without the time: an identical repeat of the same webhook status + description is stored once, even if the carrier really repeated it later. The poller still records every timed movement, so the history fills in from polling.

### 3.3 Provider status tables

Envíos Perros (`status.code`):

| Raw | Shipment status | Raw | Shipment status |
| --- | --- | --- | --- |
| `created` | `PURCHASED` | `return` | `RETURNED` |
| `documented` (la paquetería recibió el envío) | `IN_TRANSIT` | `canceled` | `CANCELLED` |
| `traveling` | `IN_TRANSIT` | `interrupted`, `attempted`, `inaccessible`, `delayed`, `confiscated` | `EXCEPTION` |
| `drop_off` | `IN_TRANSIT` | `unknown` | unknown (kept) |
| `delivering` | `OUT_FOR_DELIVERY` | | |
| `delivered` | `DELIVERED` | | |

Skydropx (webhook `attributes.status` / tracking `status`):

| Raw | Shipment status | Raw | Shipment status |
| --- | --- | --- | --- |
| `created` | `PURCHASED` | `delivery_attempt`, `exception`, `retained`, `destroyed` | `EXCEPTION` |
| `picked_up` | `IN_TRANSIT` | `delivered` | `DELIVERED` |
| `in_transit` | `IN_TRANSIT` | `in_return` | `RETURNED` |
| `last_mile` | `OUT_FOR_DELIVERY` | `canceled` / `cancelled` | `CANCELLED` |
| `delivered_to_branch` (disponible en sucursal) | `OUT_FOR_DELIVERY` | `error` | unknown (kept) |

Suggested Spanish labels: `PURCHASED` «Guía generada», `PICKUP_REQUESTED` «Recolección solicitada», `IN_TRANSIT` «En tránsito», `OUT_FOR_DELIVERY` «En ruta de entrega», `DELIVERED` «Entregado», `EXCEPTION` «Incidencia» (show the event description), `RETURNED` «Devuelto», `CANCELLED` «Cancelada».

## 4. `order.actions`

`refresh_tracking` — CONFIRMED CARRIER order whose active shipment is `PURCHASED`, `PICKUP_REQUESTED`, `IN_TRANSIT`, `OUT_FOR_DELIVERY` or `EXCEPTION`, caller has `read:Shipment`. Order in the array: `buy_label`, `reprint_label`, `refresh_tracking`, `reconcile`, `handover`, `collect_balance` (a purchased label now gives `["reprint_label", "refresh_tracking"]`). The `429` still applies (the action does not know the last pull time).

## 5. Events

Same shape as handoff 37 §5 (`status`, `description`, `location`, `occurredAt`, `source`), newest first by `occurredAt`.

- `occurredAt` is the provider's time. A provider time without offset (`2026-12-02T10:00:00`, `2026-12-02 10:00:00` or date-only `2026-12-02`) is read as Mexico City time (UTC−6), whatever the server's time zone; times with `Z` / an offset are kept. Skydropx webhook events carry no time: the backend uses the moment it received them.
- `location`: Envíos Perros `location.city`; Skydropx tracking `location`; webhook events `null`.
- Polling and webhook may both report the same movement with slightly different texts (the webhook has no location/time): two rows are possible for one movement. The status is not affected.

## 6. Cadence (for expectations in the UI)

- Poller: every 10 min it pulls the shipments not pulled for **2 h** (oldest first), so each active label is refreshed about every 2 h; restarts or several backend instances never pull the same label twice in that window. It skips terminal shipments and providers blocked by the production read guard, and does nothing while no provider is connected.
- Skydropx webhook: immediate once the owner configures it (ops: `docs/shipping-quotes.md` §6.3, `docs/deploy/production-launch-checklist.md` §6). Envíos Perros has no webhooks: poll + refresh only.
- So for Envíos Perros (and Skydropx without webhook) a «Entregado» may show up to ~2 h late; that is what `refresh_tracking` is for.

## 7. Webhook behaviour (ops, not called by the POS)

`POST /webhooks/skydropx` — public, no JWT, outside the tenant guards. HMAC-SHA512 of the raw body with `SKYDROPX_WEBHOOK_SECRET`, header `Authorization: HMAC <hex>` (header name configurable with `SKYDROPX_WEBHOOK_HEADER`). Secret not set → `404` (disabled; `GET /shipping/providers` shows `webhookConfigured: false`); bad / missing signature → `401`; signed but not JSON → `400`; over 256 KB → `413`; unknown shipment or non-shipment event → `200` ignored. The tenant is never taken from the payload: the shipment is found by the Skydropx shipment id or tracking number and its own tenant is used. Skydropx retries twice at 5 min; duplicates are dropped.

## 8. To confirm with the first real movements (not verified live)

Envíos Perros: event `status.description` vs `label` as the text; `drop_off` meaning; the 404 «no events» right after buying. Skydropx: `GET /api/v1/shipments/tracking` event codes equal the webhook ones; `carrier_name` value accepted by tracking (taken from `GET /api/v1/shipments/{id}` `carrier_name`, e.g. `FEDEX`; after a manual reconcile without shipment id the stored carrier name is sent); `date` timezone; the webhook signature header value (`HMAC <hex>`) and that package events have no timestamp (`updated_at` is used if present). Both: whether the mapping judgement calls (`delivered_to_branch` → en ruta, `delayed` → incidencia) match what the store wants to see.
