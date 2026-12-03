# 42 — Shipping charge decisions («revisión de cobro de envío» del chatbot)

Contract: `docs/proposals/shipping-support-policy.md` v1 (§10, §11.1 Q4). Slice 5 of the contract (§11.2). Builds on `40-shipping-support-policy-config.md` (the policy and its `botEscalation` limits). Bot side: `docs/chatbot-handoff/shipping-support-fields.md` §6–§7.

> **Ya aparece en el inbox unificado (T5b).** Every `SHIPPING_CHARGE` decision is now also a chatbot-requests inbox item, exactly like a `DELIVERY_ZONE` one: subtype `SHIPPING_CHARGE`, folio, claim / release / reassign, SLA, staff notifications («Revisión de cobro de envío») and the «Resolver» actions `APPROVE_SHIPPING_CHARGE` / `REJECT_SHIPPING_CHARGE` (§6). The dedicated routes below keep working on the same rows; resolving from either place resolves both (the inbox request closes, and this decision goes `RESOLVED` v2).

## 1. What it is

When the owner sets bot escalation limits in the support policy (`botEscalation.orderTotalAboveCents` / `supportAboveCents`, both empty today, so nothing happens until then), a bot quote that crosses one is not priced: the chatbot opens a `SHIPPING_CHARGE` decision and waits for a person. The staff sees the cart, the destination and what the policy would have given, and either:

- **approves** a customer shipping charge (or, equivalently, the support amount the store absorbs) → the backend re-prices and signs a real quote the bot uses at checkout; or
- **rejects** → the bot offers store pickup or a human.

The customer is waiting in WhatsApp: the decision should be taken within 24 h of the customer's last message (`urgency`).

## 2. Permission

Same as the delivery-zone validation: `validate:DeliveryZone` (`manage:DeliveryZone` and `manage:all` also pass). Without it: `403`.

## 3. Routes

| Method | Path                                                                  | Purpose                                                                                                       |
| ------ | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| GET    | `/shipping-charge-decisions?status=PENDING\|RESOLVED&page=1&limit=20` | List. `status` defaults to `PENDING` (oldest customer message first); `RESOLVED` newest first. `limit` ≤ 100. |
| GET    | `/shipping-charge-decisions/:id`                                      | One decision.                                                                                                 |
| POST   | `/shipping-charge-decisions/:id/resolve`                              | Approve or reject. `200` on first resolve and on an exact replay.                                             |

List answer: `{ data: Decision[], pagination: { pageIndex, pageSize, totalCount, pageCount } }` (`pageIndex` 0-based, as `/delivery-zone-validations`).

## 4. `Decision`

```json
{
  "id": "uuid",
  "type": "SHIPPING_CHARGE",
  "status": "PENDING",
  "version": 1,
  "createdAt": "2026-12-03T17:31:00.000Z",
  "branchName": "Sucursal Centro",
  "reasonCode": "ORDER_OVER_LIMIT",
  "expectedTotalCents": 600000,
  "items": [
    {
      "productId": "uuid",
      "variantId": null,
      "quantity": 2,
      "productName": "Croquetas 20 kg"
    }
  ],
  "destination": {
    "zipCode": "64000",
    "state": "Nuevo León",
    "municipality": "Monterrey",
    "neighborhood": "Centro"
  },
  "zoneType": "CARRIER_ONLY",
  "costCents": 30000,
  "computedSupportCents": 24000,
  "computedChargeCents": 6000,
  "supportPolicyVersion": 3,
  "lastCustomerMessageAt": "2026-12-03T17:30:00.000Z",
  "urgency": { "deadlineAt": "2026-12-04T17:30:00.000Z", "hoursLeft": 23 },
  "resolution": null
}
```

| Field                                                        | Meaning                                                                                                                                                                                            |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reasonCode`                                                 | `ORDER_OVER_LIMIT` («Pedido mayor al límite»): merchandise total above `orderTotalAboveCents`. `SUPPORT_OVER_LIMIT` («Apoyo mayor al límite»): computed support above `supportAboveCents`.         |
| `expectedTotalCents`                                         | Merchandise total of the cart (after discounts), not shipping.                                                                                                                                     |
| `destination`                                                | As the bot sent it: the four place fields, or `{ "shippingAddressId": "uuid" }` (a saved address of the customer).                                                                                 |
| `zoneType`                                                   | `FREE` \| `SURCHARGE` (own route) \| `CARRIER_ONLY` (paquetería).                                                                                                                                  |
| `costCents` / `computedSupportCents` / `computedChargeCents` | At the moment the bot asked: shipping cost, what the active policy would give (`supportPolicyVersion`) and what the customer would pay (`cost − support`). Reference only: the approval re-prices. |
| `urgency`                                                    | PENDING only: `lastCustomerMessageAt + 24 h` and whole hours left (≥ 0). `null` once resolved.                                                                                                     |

The customer phone and the conversation are **not** in this payload.

RESOLVED adds:

```json
"resolution": {
  "outcome": "APPROVED",
  "resolvedAt": "2026-12-03T18:02:00.000Z",
  "resolvedBy": { "id": "uuid", "name": "Gerente Ana" },
  "quote": {
    "zoneStatus": "CARRIER_ONLY",
    "costCents": 30000,
    "creditCents": 25000,
    "customerChargeCents": 5000,
    "option": { "carrier": "Alpha", "service": "standard", "etaDays": 4 },
    "expiresAt": "2026-12-03T18:32:00.000Z"
  },
  "applyBefore": "2026-12-04T18:02:00.000Z",
  "botApplication": null
}
```

- `quote` only when `APPROVED` (absent on `REJECTED`). `option` is `null` for own route.
- `applyBefore` = `resolvedAt + 24 h`: while it lasts, the bot gets the approved charge again for the same cart and address (a fresh quote each time). With paquetería the cost may move: while it is **equal or lower** than the approved `costCents` the customer charge stays (capped by the cost) and the store absorbs less; when it is **higher** the approval is not reused (the store would absorb more than you approved): the bot asks again and a **new** decision for the same cart appears in the list. A saved address edited after the approval (same address, other postal code / state / municipality / neighborhood) also voids it.
- `botApplication`: what the bot reported after telling the customer (`PROVIDER_ACCEPTED`, `PROVIDER_ACCEPTED_LATE`, `DELIVERY_UNKNOWN`, `STALE`) or `null` while it has not.

## 5. Resolve

`POST /shipping-charge-decisions/:id/resolve`, exactly one of these bodies (unknown keys → 400):

```json
{
  "expectedVersion": 1,
  "resolutionRequestId": "uuid generated by the frontend per attempt",
  "action": "APPROVE_SHIPPING_CHARGE",
  "customerChargeCents": 5000
}
```

```json
{
  "expectedVersion": 1,
  "resolutionRequestId": "uuid",
  "action": "APPROVE_SHIPPING_CHARGE",
  "supportCents": 25000
}
```

```json
{
  "expectedVersion": 1,
  "resolutionRequestId": "uuid",
  "action": "REJECT_SHIPPING_CHARGE"
}
```

- APPROVE takes **either** `customerChargeCents` (what the customer pays for shipping) **or** `supportCents` (what the store absorbs); integers ≥ 0. Suggested UI: presets «Envío gratis» (`customerChargeCents: 0`), «Lo que diría la política» (`customerChargeCents: computedChargeCents`) and a free amount.
- On APPROVE the backend re-prices the cart **now** (paquetería: the cheapest carrier at this instant), checks `0 ≤ charge ≤ current cost`, signs the quote and stores it. `supportCents` is turned into a charge with the current cost (`charge = cost − supportCents`).
- Answer: the updated `Decision` (status `RESOLVED`, version 2).
- Retrying the same request (same `resolutionRequestId`, action and amount) returns the same result. The same `resolutionRequestId` with another action or amount → `409 IDEMPOTENCY_CONFLICT` (generate a new id per attempt).
- Two people resolving at once: one wins, the other gets `409 ALREADY_RESOLVED` (or `VERSION_CONFLICT`); only the winner's quote reaches the bot.
- In the shipping support report (handoff 40 §8) an approved order counts in `MANUAL_ADJUSTMENT`: the difference between what the policy would have given and what you approved.

### Errors

Shipping envelope, like the POS shipping routes: `{ "statusCode", "error", "message", ...details }`.

| Status                | `error`                                                                                                                                                                                         | When / UI                                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 400                   | `VALIDATION_ERROR`                                                                                                                                                                              | Body invalid (both or no amount, negative, unknown key, bad UUID).                                                  |
| 403                   | —                                                                                                                                                                                               | No `validate:DeliveryZone`.                                                                                         |
| 404                   | `NOT_FOUND`                                                                                                                                                                                     | Unknown id or another sucursal.                                                                                     |
| 409                   | `ALREADY_RESOLVED`                                                                                                                                                                              | Someone else resolved it: reload.                                                                                   |
| 409                   | `IDEMPOTENCY_CONFLICT`                                                                                                                                                                          | Same `resolutionRequestId` sent before with another action or amount: reload (new id per attempt).                  |
| 409                   | `VERSION_CONFLICT`                                                                                                                                                                              | `expectedVersion` stale: reload.                                                                                    |
| 422                   | `SHIPPING_CHARGE_OUT_OF_RANGE` `{costCents}`                                                                                                                                                    | Amount above the current shipping cost; show `costCents` as the maximum.                                            |
| 422                   | `EXPECTED_TOTAL_MISMATCH` `{currentTotalCents}`                                                                                                                                                 | Cart prices changed since the bot asked; the approval cannot be bound to that cart. Reject; the bot will ask again. |
| 422                   | `DELIVERY_ZONE_DENIED` / `DELIVERY_ZONE_PENDING`                                                                                                                                                | The destination zone changed; reject.                                                                               |
| 404 / 409 / 422 / 503 | `PRODUCT_NOT_FOUND`, `CUSTOMER_PHONE_AMBIGUOUS`, `SHIPPING_ADDRESS_NOT_FOUND`, `SHIPPING_ORIGIN_NOT_CONFIGURED`, `PACKAGING_DATA_MISSING`, `NO_SHIPPING_BOX_FITS`, `SHIPPING_QUOTE_UNAVAILABLE` | Same meaning as the quote; usually fix the data or retry (503) or reject.                                           |

## 6. In the unified inbox (T5b)

Same rules as the other wrapped decisions (handoffs 12 and 13): the decision is a `kind: "DECISION"`, `subtype: "SHIPPING_CHARGE"` request in `/chatbot-requests` (filters `subtype=SHIPPING_CHARGE`, groups, counts, history), with its folio, claim / release / reassign, SLA deadlines and notifications. Its summary is «Revisión de cobro de envío» (or what the bot wrote).

- **Permission to resolve**: `read` + `update:ChatbotRequest` **and** `validate:DeliveryZone`, the same permission as §2 (the request's subtype table of handoff 12 gains `SHIPPING_CHARGE → validate:DeliveryZone`; there is no permission of its own). Without it the inbox answers `403 INSUFFICIENT_PERMISSIONS` and `allowedActions` does not offer `RESOLVE`.
- **Detail** (`GET /chatbot-requests/:id`): `decision` is this document's `Decision` (§4, the same projection) **except `resolution`**, which, as for every inbox subtype, comes from the request row in the inbox shape: `{ "action": "APPROVE_SHIPPING_CHARGE" | "REJECT_SHIPPING_CHARGE", "customerChargeCents": 0, "resolvedBy": { "id": "uuid", "displayName": "…" }, "resolvedAt": "…" }` (`customerChargeCents` only on APPROVE). The §4 `resolution` (`outcome`, `quote`, `resolvedBy.name`) is what `GET /shipping-charge-decisions/:id` returns with `subtype: "SHIPPING_CHARGE"` instead of `type`; `zoneImpact` is `null` (no zone set, no siblings).
- **Resolve** (`POST /chatbot-requests/:id/resolve`, `Idempotency-Key` header, body flat with the request's `expectedVersion`, never `resolutionRequestId`):

| `action`                  | Fields                                                                          |
| ------------------------- | ------------------------------------------------------------------------------- |
| `APPROVE_SHIPPING_CHARGE` | exactly one of `customerChargeCents` / `supportCents`, integer ≥ 0 (same as §5) |
| `REJECT_SHIPPING_CHARGE`  | none                                                                            |

```json
{ "expectedVersion": 1, "action": "APPROVE_SHIPPING_CHARGE", "customerChargeCents": 5000 }
{ "expectedVersion": 1, "action": "REJECT_SHIPPING_CHARGE" }
```

It runs the **same** resolve as §5 (re-price now, `0 ≤ charge ≤ current cost`, signed quote, same replay rules): the decision of §4 and the bot read show the same status, version 2, resolution and `applyBefore`. The request's `resolution` is `{ "action": "APPROVE_SHIPPING_CHARGE", "customerChargeCents": 5000 }` (or `supportCents`, as sent) / `{ "action": "REJECT_SHIPPING_CHARGE" }`. The bot also gets one feed answer.

- **Errors** in the inbox envelope `{ statusCode, code, message, current? }` (handoff 11): the usual ones (`409 REQUEST_CLAIMED_BY_OTHER`, `409 REQUEST_CLOSED` when already resolved — also from the §5 screen, `409 VERSION_CONFLICT`, `422 ACTION_NOT_ALLOWED`, `403 INSUFFICIENT_PERMISSIONS`, `400 VALIDATION_ERROR`) plus the §5 shipping codes **under `code`** with the same status and details: `422 SHIPPING_CHARGE_OUT_OF_RANGE {costCents}`, `422 EXPECTED_TOTAL_MISMATCH {currentTotalCents}`, `422 DELIVERY_ZONE_DENIED` / `DELIVERY_ZONE_PENDING`, `404 PRODUCT_NOT_FOUND`, `409 CUSTOMER_PHONE_AMBIGUOUS`, `503 SHIPPING_QUOTE_UNAVAILABLE`, …. These are checked before anything is written (the approval is priced first), so they carry no `current`; nothing changed.
- **Settings** (`/chatbot-settings`, handoff 16): `slas` has a 9th entry `SHIPPING_CHARGE` (default claim 60 min / resolve 240 min, like `DELIVERY_ZONE`; same validation). A PUT that leaves it out keeps the stored value (older screens keep working); `enabledSubtypes` accepts it.
- The dedicated `/shipping-charge-decisions` routes stay (a list of reviews only); you may keep or drop that screen.
