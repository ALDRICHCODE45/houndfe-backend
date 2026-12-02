# 39 — POS orders («Pasar a pedido»), slice 6: cancel label, carrier pickup, sale-cancel guard

Contract: `docs/proposals/pos-orders-shipping-contract.md` v1 (§4.5, §4.6, §10.5, §10.6, §11.1 Q4/Q7, §11.6, §11.7, §11.8). Previous slice: [38-pos-orders-slice5-tracking.md](38-pos-orders-slice5-tracking.md). Everything is additive: counter sales, own route, store pickup and the bot keep working as before (the bot only may see new carrier **values**, see §8).

**Nothing in this slice has been called live against a provider.** Cancel and pickup move money (a refund to our provider balance; a pickup may be charged), so both adapters are built from the public docs (Envíos Perros v3 `cancelLabelsV3`, `requestPickupV3`; Skydropx OpenAPI `sb-pro.skydropx.com/es-MX/api-docs.json`: `POST /api/v1/shipments/{id}/cancellations`, `GET /api/v1/pickups/coverage`, `POST /api/v1/pickups/`, read 2026-12-02) and tested with fakes / mocked HTTP only. §9 lists what to confirm on the first staging / sandbox use.

## 1. `POST /shipments/:id/cancel` — `delete:Shipment`, header `Idempotency-Key` required

```json
{ "reason": "El cliente canceló el pedido" }
```

- `reason`: 3–200 characters → else `422 CANCEL_REASON_REQUIRED { minLength: 3, maxLength: 200 }`.
- Allowed while the label is `PURCHASED`, `PICKUP_REQUESTED`, `EXCEPTION` (the provider decides) or `CANCEL_REQUESTED` (asking again reconciles an unconfirmed cancel, §1.2). Anything else → `409 SHIPMENT_NOT_CANCELLABLE { status, reason }` without calling the provider:
  - `IN_TRANSIT`, `OUT_FOR_DELIVERY`, `DELIVERED`, `RETURNED` → `reason: "IN_TRANSIT"`;
  - `PURCHASING`, `PURCHASE_UNKNOWN`, `FAILED` → `reason: "NOT_PURCHASED"` (**new value**, not in the contract table);
  - `CANCELLED` → `reason: "ALREADY_CANCELLED"` (**new value**);
  - Envíos Perros label bought more than **3 calendar days** ago (Mexico City day of the purchase + 3 already passed) → `reason: "CANCEL_WINDOW_EXPIRED"` plus `cancellableUntil` (`YYYY-MM-DD`, the last day it could be cancelled) (**new value**, EP audit 2026-12-02). Not checked for `CANCEL_REQUESTED` (asking again only reconciles). Hide `cancel_label` / explain «La paquetería ya no permite cancelar esta guía (más de 3 días)».
- **One cancel at a time.** While a cancel of this label is still running (another `Idempotency-Key`, the provider call not answered yet) a new key → `409 SHIPMENT_CANCEL_IN_PROGRESS { shipmentId }` without calling the provider and without using the new key (it may be sent again later). Show «Ya hay una cancelación en curso» and re-read the shipment. The same key still answers `409 IDEMPOTENCY_KEY_IN_FLIGHT` / its replay (§1.2). A request that crashed mid-call stops blocking after 10 minutes.
- Purchase guard (§11.6): a dev/staging backend with a production provider account → `403 PRODUCTION_PURCHASE_BLOCKED { provider, environment }` before anything is written or sent.
- Providers: Envíos Perros `DELETE /v3/labels { trackingNumbers: [tn] }` (only within **3 calendar days** of the label; the refund reaches the Envíos Perros balance «después de un periodo de gracia»); Skydropx `POST /api/v1/shipments/{id}/cancellations { reason, shipment_id }` (the account must have cancellations enabled).

### 1.1 Responses (body = the shipment, handoff 37 §5 + §6 below)

| HTTP          | `status`           | When                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`         | `CANCELLED`        | the provider confirmed. `refund`: Envíos Perros `{ status: "PENDING", refundedCents: null, daysRemaining }` (grace period, no endpoint reports it; `daysRemaining` = days until the refund reaches the balance when the cancel answer says it, else `null`); Skydropx `approved` → `{ status: "REFUNDED", refundedCents: <label cost>, daysRemaining: null }` (**assumption**, §9)                            |
| `202`         | `CANCEL_REQUESTED` | the provider took it but did not confirm (Skydropx «pending» review → `refund.status: "PENDING"`), **or** the outcome is uncertain (timeout / 5xx / network). Show «Cancelación en proceso con la paquetería».                                                                                                                                                                                                |
| `409`         | —                  | `SHIPMENT_NOT_CANCELLABLE { status, reason, message }`: the provider refused (`reason`: `PROVIDER_REFUSED`, `IN_TRANSIT`, `CANCELLATIONS_DISABLED`, `CANCEL_WINDOW_EXPIRED` — Envíos Perros «… pasados 3 días de su creación»; `message` = provider text, Spanish, may be `null`). The label is **unchanged** (`status` = the status it has again; `PICKUP_REQUESTED` when a pickup was confirmed meanwhile). |
| `502` / `503` | —                  | `PROVIDER_ERROR { provider, message }` (definite, nothing cancelled; `message` = provider text or `null`) / `PROVIDER_AUTH_FAILED { provider }`, `PROVIDER_NOT_CONNECTED { provider }`. Label unchanged.                                                                                                                                                                                                      |

When the provider refuses but the label already left `CANCEL_REQUESTED` meanwhile (tracking confirmed the cancel), the answer is the shipment as it is now (`200`, e.g. `CANCELLED`) instead of the `409` / `502` / `503`; the key replays it.

### 1.2 Never twice (same discipline as the purchase, handoff 37 §2.4)

- The shipment is saved as `CANCEL_REQUESTED` **before** the provider is called. An uncertain outcome stays `CANCEL_REQUESTED`: **never retried automatically**.
- Same key + same reason → the shipment as it is now (no provider call; `202` while `CANCEL_REQUESTED`, else `200`). Same key + other reason → `409 IDEMPOTENCY_KEY_CONFLICT`; still running → `409 IDEMPOTENCY_KEY_IN_FLIGHT`. After a definite refusal the same key may try again.
- `CANCEL_REQUESTED` is reconciled by **tracking** (poll every ~2 h and `POST /shipments/:id/tracking/refresh` now accept it; a provider «cancelled» event moves it to `CANCELLED`, stamps `cancellation.cancelledAt` and sets `refund: { status: "PENDING" }` unless a refund status is already known) or by **asking to cancel again with a new key** (Envíos Perros answers the current state of an already cancelled label; a Skydropx «ya cancelado» is read as cancelled). Any other provider movement leaves it `CANCEL_REQUESTED` for a person.

### 1.3 After a cancel

The order stays `CONFIRMED` and its `deliveryStatus` `PENDING` (an `EXCEPTION` label that had moved the sale to `SHIPPED` brings it back to `PENDING`). The cashier may buy a new label (`buy_label`; re-quote / re-select first if needed, handoff 37 §2.6), or cancel the sale (§3). Refunding the customer stays in the existing refund flows.

## 2. `POST /shipments/:id/pickup` — `create:Shipment`, header `Idempotency-Key` required

```json
{ "date": "2026-12-03", "windowFrom": "12:00", "windowTo": null }
```

- `date` `YYYY-MM-DD` (Mexico City calendar), `windowFrom` / `windowTo` `HH:MM` 24 h, both optional (bad shapes → `400`).
- Only a `PURCHASED` label without a pickup:
  - `CANCEL_REQUESTED` (a cancel is running) → `409 SHIPMENT_NOT_ACTIVE { status: "CANCEL_REQUESTED" }`, even when a pickup is on record;
  - a pickup already asked (`pickup.status` `REQUESTING`, `REQUESTED`, `UNKNOWN`) or `PICKUP_REQUESTED` → `409 PICKUP_ALREADY_REQUESTED { pickupDate, pickupStatus }`;
  - any other status → `409 SHIPMENT_NOT_ACTIVE { status }`.
- Rules from the selected option (`option.pickup`, §10.6), recomputed from the **real label date** — exactly the shipment's `pickup.rules` (§6.1): a date / window inside them is never refused locally:
  - no pickup for the service (Estafeta and J&T at Envíos Perros; `pickup.available: false`; «Económica con Recolección», which only takes it at purchase) → `422 PICKUP_NOT_AVAILABLE { carrier, service }`;
  - Envíos Perros: from the day after the label (and not before today), at most 4 days after it **and at most 3 days ahead of today**, Monday–Friday, the window inside **one** of the documented windows `11:00–16:00`, `12:00–17:00`, `13:00–18:00`, `14:00–19:00` (`windowFrom < windowTo`; `11:00–19:00` is refused now) → else `422 PICKUP_DATE_OUT_OF_RANGE { earliestDate, latestDate, windows }`. Without `windowFrom` the backend asks for 11:00. Envíos Perros allows at most 3 pickup requests per label; this backend asks once (a provider «límite» → `409 PICKUP_ALREADY_REQUESTED`). _(EP audit 2026-12-02: was «4 days after the label, 11:00–19:00».)_
  - Skydropx: only a past date is refused locally (`earliestDate` = today, `latestDate`/`windows` `null`); the backend then reads the Skydropx **coverage** for the label (`GET /api/v1/pickups/coverage`) and refuses a date / window it does not offer with `422 PICKUP_DATE_OUT_OF_RANGE` carrying the offered `earliestDate`, `latestDate`, `windows` — before the paid call. Without a window the coverage window of that date is used.
- Purchase guard as in §1 (`403 PRODUCTION_PURCHASE_BLOCKED`).

### 2.1 Responses (body = the shipment)

| HTTP          | Shipment                                                                                         | When                                                                                                                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`         | `status: "PICKUP_REQUESTED"`, `pickup: { status: "REQUESTED", date, windowFrom, windowTo, ref }` | confirmed; `ref` = Envíos Perros `folio` / Skydropx `request_number`; the window is the provider's (Envíos Perros may answer e.g. 11:00–16:00)                                                                              |
| `202`         | `status` unchanged, `pickup: { status: "UNKNOWN", date, … }`                                     | uncertain outcome: **not retried**; a new request answers `409 PICKUP_ALREADY_REQUESTED` (check the provider panel; tracking still moves the label)                                                                         |
| `422`         | —                                                                                                | `PICKUP_NOT_AVAILABLE { carrier, service, message }`, `PICKUP_DATE_OUT_OF_RANGE { earliestDate, latestDate, windows, message }` (provider refusals add the provider `message`), `PROVIDER_VALIDATION { provider, message }` |
| `409`         | —                                                                                                | `PICKUP_ALREADY_REQUESTED` (also Envíos Perros «límite de recolecciones»), `SHIPMENT_NOT_ACTIVE`                                                                                                                            |
| `502` / `503` | —                                                                                                | `PROVIDER_ERROR`, `PROVIDER_AUTH_FAILED`, `PROVIDER_NOT_CONNECTED`                                                                                                                                                          |

Idempotency as in §1.2 (`shipment_pickup` slot): replay without a call; after a definite refusal the pickup is cleared and the same key may try again.

## 3. Sale cancel with an active label — `POST /sales/:id/cancel` (existing route)

While the sale has an **active** shipment (anything but `CANCELLED` / `FAILED`, so `PURCHASING`, `PURCHASE_UNKNOWN` and `CANCEL_REQUESTED` count) → `409 SHIPMENT_ACTIVE { shipmentId }`, nothing cancelled. Show «Cancela la guía primero» and offer `cancel_label`. Counter sales, own-route / store-pickup orders and carrier orders without labels (or with only cancelled / failed ones) cancel exactly as before. A refused attempt does not consume the sale's cancel idempotency: once the label is cancelled the sale can be cancelled.

## 4. Declared value on a charged order (L21)

- `POST /sales/:id/shipping-quotes` on a `CONFIRMED` carrier order **without** `declaredValueCents` reuses the declared value of the order's selected quote (the charge-time quote, or the one a later option change selected). Send `declaredValueCents: <n>` to change it or `declaredValueCents: null` to quote without insurance. Drafts are unchanged (absent = no declared value).
- Reads: `order.shipping.declaredValueCents` (`GET /sales/:id`, selection response) = the declared value of the selected quote, `null` when none.

## 5. `order.actions` additions (detail and list rows)

Order in the array: `buy_label`, `reprint_label`, `refresh_tracking`, `request_pickup`, `cancel_label`, `reconcile`, `handover`, `collect_balance`.

- `request_pickup` — active shipment `PURCHASED` with no pickup asked, caller has `create:Shipment`.
- `cancel_label` — active shipment `PURCHASED`, `PICKUP_REQUESTED` or `EXCEPTION`, caller has `delete:Shipment`. **Not** offered while `CANCEL_REQUESTED` (a cancel is already out; use `refresh_tracking`). The route still accepts a new key for a `CANCEL_REQUESTED` label once no other cancel is running (reconcile, §1.2).
- `refresh_tracking` now also for `CANCEL_REQUESTED` (handoff 38 §2 said `409`; it is now allowed: it reconciles the cancel).

The rules still apply on the routes (e.g. `request_pickup` does not know the option rules; `cancel_label` may still get `409 SHIPMENT_NOT_CANCELLABLE` from the provider).

## 6. Shipment body additions (handoff 37 §5)

```json
{
  "pickup": {
    "status": "REQUESTED",
    "date": "2026-12-03",
    "windowFrom": "11:00",
    "windowTo": "16:00",
    "ref": "PICKUP-123456",
    "rules": {
      "available": true,
      "requiredAtPurchase": false,
      "earliestDate": "2026-12-03",
      "latestDate": "2026-12-05",
      "weekdaysOnly": true,
      "windows": [
        { "from": "11:00", "to": "16:00" },
        { "from": "12:00", "to": "17:00" },
        { "from": "13:00", "to": "18:00" },
        { "from": "14:00", "to": "19:00" }
      ]
    }
  },
  "refund": { "status": "PENDING", "refundedCents": null, "daysRemaining": 7 },
  "cancellation": {
    "reason": "El cliente canceló el pedido",
    "userId": "…",
    "requestedAt": "…",
    "cancelledAt": "…"
  },
  "lastTrackedAt": "2026-12-02T18:00:00.000Z"
}
```

- `pickup.status`: `REQUESTING` (being asked right now), `REQUESTED`, `UNKNOWN`, or `null` when none was asked yet (only `rules` known, §6.1). `pickup` is `null` when none was asked **and** the option's pickup rules are unknown. `windowFrom` / `windowTo` / `ref` are new (`null` when unknown). **Do not** use `pickup !== null` as «pickup asked»: use `pickup?.status` (or the `request_pickup` action).
- `refund`: `null` until a cancel is confirmed or pending; then `{ status: "PENDING" | "REFUNDED" | "REJECTED", refundedCents, daysRemaining }`. `daysRemaining` (**new**, EP audit): only for a `PENDING` refund whose provider said it (Envíos Perros `cancelations[].daysRemaining`): the provider's value minus the whole days since `cancellation.cancelledAt`, never below 0; `null` otherwise. Show «Reembolso al saldo en N días».
- `cancellation` (**new**): `null` until a cancel is requested; `cancelledAt` `null` while `CANCEL_REQUESTED`. A refused cancel clears it.
- `lastTrackedAt` (**new**, ISO or `null`): the last time the provider was asked by the poller or a refresh, **even when it returned no new event**. Present in `GET /shipments/:id`, `GET /sales/:id/shipments`, `order.shipments[]` of `GET /sales/:id`, the refresh response, and `order.shipment` of `GET /sales` rows. Use it for «Actualizado hace N min».
- `labelUrl` is `null` once `CANCELLED` (a void label is never reprinted).
- New event descriptions (`source: "SYSTEM"`): «Cancelación solicitada», «Guía cancelada; reembolso pendiente en el saldo del proveedor» / «…acreditado…», «Cancelación en revisión del proveedor», «No se pudo confirmar la cancelación con el proveedor», «Cancelación rechazada por el proveedor: …», «Recolección solicitada para el 2026-12-03 (11:00–16:00), folio …», «No se pudo confirmar la recolección con el proveedor».

### 6.1 Pickup rules: `pickup.rules` (shipment) and `order.shipping.pickup` (order)

Both carry the §10.6 object:

```json
{
  "available": true,
  "requiredAtPurchase": false,
  "earliestDate": "2026-12-03",
  "latestDate": "2026-12-05",
  "weekdaysOnly": true,
  "windows": [
    { "from": "11:00", "to": "16:00" },
    { "from": "12:00", "to": "17:00" },
    { "from": "13:00", "to": "18:00" },
    { "from": "14:00", "to": "19:00" }
  ]
}
```

- **`pickup.rules`** on every shipment body (`GET /shipments/:id`, `GET /sales/:id/shipments`, `order.shipments[]` of `GET /sales/:id`, the tracking refresh response, the cancel / pickup responses): the selected option's rules **recomputed from the label purchase date** by the same function `POST /shipments/:id/pickup` validates with. Pre-fill the date picker with it: a weekday in `[earliestDate, latestDate]` and a window inside `windows` passes the local check (Skydropx may still refuse after reading its coverage, §2).
  - Envíos Perros: `earliestDate` = the day after the label, but never before today (Mexico City); `latestDate` = the earlier of 4 days after the label and 3 days after today; `weekdaysOnly: true`; `windows` = the four documented windows (pick one; send its `from` as `windowFrom`). Once the window has passed, `earliestDate > latestDate` (no valid day; the pickup route answers `422 PICKUP_DATE_OUT_OF_RANGE`).
  - Estafeta and J&T (no pickup at Envíos Perros) → `available: false`, dates / `weekdaysOnly` / `windows` `null`.
  - «Económica con Recolección» (pickup only at purchase) → `requiredAtPurchase: true`, `available: false` (no pickup after the label), dates `null`.
  - Skydropx: `available` from the option, `earliestDate` = today (only the past is refused locally), `latestDate` / `weekdaysOnly` / `windows` `null` (the coverage is read when the pickup is requested).
  - `rules: null` when the order's selected option is unknown for the label (no POS quote, or an older label of another service than the selected one).
- **`order.shipping.pickup`** (`GET /sales/:id` draft and detail, selection responses): the selected carrier option's `pickup` **as quoted** (dates assume a label bought at quote time). `null` without a carrier selection (none, own route, store pickup). After the label, prefer the shipment's `pickup.rules`.

## 7. Label purchase changes (handoff 37 §2.2, §2.4)

- **Price check split (L19-1).** After an option change, the purchase compares **shipping with shipping** (the original option's shipping cost) and **insurance with insurance** (the original insurance when it was insured, else the new option's quoted insurance) separately: dropping store-paid insurance can no longer hide a shipping increase. `409 SHIPPING_COST_CHANGED` keeps `{ quotedCostCents, currentCostCents }` (totals; `acceptCostCents` must equal `currentCostCents`) and adds `shipping: { quotedCents, currentCents }` and `insurance: { quotedCents, currentCents } | null`. Without an option change the same split applies to the selected option.
- **Same key after reconcile (L19-2).** A `PURCHASE_UNKNOWN` reconciled as not purchased (manual `not_purchased` or provider absent) now releases its `Idempotency-Key`: the same key may buy again (before, a new key was needed). Reconciled as purchased, the key replays that shipment.
- Server-side hardening only (no UI effect): Skydropx label downloads also refuse the IPv6 translation / tunnel prefixes `64:ff9b:1::/48`, `2002::/16`, `2001::/32`.

## 8. Bot (Q7, for information)

The bot's cheapest-quote engine now includes Envíos Perros (`option.carrier` may be `EnviosPerros/<paquetería>`); the bot contract shape is unchanged. Not visible to the POS. Note for the bot team: `docs/chatbot-handoff/pos-orders-carrier-values.md`.

## 9. Errors of the slice-6 routes

Envelope `{ statusCode, error, code, message, details? }`. Permission guard: `403` with `error: "INSUFFICIENT_PERMISSIONS"`.

| Route                               | HTTP      | `code`                                                              | `details`                                                                                                                                                                                                                          |
| ----------------------------------- | --------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| both                                | 400       | `IDEMPOTENCY_KEY_REQUIRED`                                          | —                                                                                                                                                                                                                                  |
| both                                | 404       | `SHIPMENT_NOT_FOUND`                                                | — (also another tenant, non-UUID)                                                                                                                                                                                                  |
| both                                | 409       | `IDEMPOTENCY_KEY_CONFLICT` / `IDEMPOTENCY_KEY_IN_FLIGHT`            | —                                                                                                                                                                                                                                  |
| `POST /shipments/:id/cancel`        | 409       | `SHIPMENT_CANCEL_IN_PROGRESS`                                       | `{ shipmentId }` (another key's cancel still running, §1)                                                                                                                                                                          |
| both                                | 403       | `PRODUCTION_PURCHASE_BLOCKED`                                       | `{ provider, environment }`                                                                                                                                                                                                        |
| both                                | 502 / 503 | `PROVIDER_ERROR` / `PROVIDER_AUTH_FAILED`, `PROVIDER_NOT_CONNECTED` | `{ provider }` (`PROVIDER_ERROR` adds `message`: provider text or `null`)                                                                                                                                                          |
| `POST /shipments/:id/cancel`        | 422       | `CANCEL_REASON_REQUIRED`                                            | `{ minLength: 3, maxLength: 200 }`                                                                                                                                                                                                 |
| 〃                                  | 409       | `SHIPMENT_NOT_CANCELLABLE`                                          | `{ status, reason: "IN_TRANSIT" \| "PROVIDER_REFUSED" \| "CANCELLATIONS_DISABLED" \| "CANCEL_WINDOW_EXPIRED" \| "NOT_PURCHASED" \| "ALREADY_CANCELLED", message?, cancellableUntil? }` (`CANCEL_WINDOW_EXPIRED` **new**, EP audit) |
| 〃                                  | 202       | (not an error) `status: "CANCEL_REQUESTED"`                         | body = shipment                                                                                                                                                                                                                    |
| `POST /shipments/:id/pickup`        | 422       | `PICKUP_NOT_AVAILABLE`                                              | `{ carrier, service, message? }`                                                                                                                                                                                                   |
| 〃                                  | 422       | `PICKUP_DATE_OUT_OF_RANGE`                                          | `{ earliestDate, latestDate, windows, message? }`                                                                                                                                                                                  |
| 〃                                  | 422       | `PROVIDER_VALIDATION`                                               | `{ provider, message }`                                                                                                                                                                                                            |
| 〃                                  | 409       | `PICKUP_ALREADY_REQUESTED`                                          | `{ pickupDate, pickupStatus, message? }`                                                                                                                                                                                           |
| 〃                                  | 409       | `SHIPMENT_NOT_ACTIVE`                                               | `{ status }` (also `CANCEL_REQUESTED`)                                                                                                                                                                                             |
| 〃                                  | 202       | (not an error) `pickup.status: "UNKNOWN"`                           | body = shipment                                                                                                                                                                                                                    |
| `POST /sales/:id/cancel` (existing) | 409       | `SHIPMENT_ACTIVE`                                                   | `{ shipmentId }`                                                                                                                                                                                                                   |
| `POST /sales/:id/shipments`         | 409       | `SHIPPING_COST_CHANGED`                                             | `{ quotedCostCents, currentCostCents, shipping, insurance }` (§7)                                                                                                                                                                  |

## 10. To confirm on the first staging / sandbox use (not verified live)

Envíos Perros: cancel `cancelations[].reference` = the tracking number and `status: "ACCEPTED"` (other statuses read as «not confirmed yet»), `daysRemaining` → `refund.daysRemaining`; `errors[<tn>]` texts (those mentioning recolección / tránsito are shown as `IN_TRANSIT`, «pasados 3 días de su creación» as `CANCEL_WINDOW_EXPIRED`; a single error under another key is read as ours); a cancel `500 { error }` stays `CANCEL_REQUESTED` (uncertain); the 3-day window counted in Mexico City calendar days (the local pre-check is lenient: the provider still decides inside it); method / body `DELETE /v3/labels { trackingNumbers }` and pickup `POST /v3/labels/{tn}/pickup { pickupAt: "YYYY-MM-DDTHH:mm" }` verified against the docs 2026-12-02; pickup 403 texts mapping (límite → already requested; expiró / lunes a viernes / ya ha pasado / debe estar entre / anticipación → out of range; no disponible → not available); the answer window = the last `pickups` row. Skydropx: cancellation `status` values (`approved` = credits returned with the label cost; `pending` / others = in review; `rejected` / `success: false` = refused) and the 422 texts (habilitadas → `CANCELLATIONS_DISABLED`; tránsito / recolectado → `IN_TRANSIT`; «ya … cancelado» → cancelled); `shipment_id` accepted with the tracking number when the label was reconciled by hand; coverage `pickupDates` shape; `POST /api/v1/pickups/` (trailing slash as documented) with `total_weight` in kg and `scheduled_from` / `scheduled_to` `YYYY-MM-DD HH:MM:SS`; whether a pickup is charged (treated as money-moving anyway).
