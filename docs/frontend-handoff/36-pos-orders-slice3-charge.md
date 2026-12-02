# 36 — POS orders («Pasar a pedido»), slice 3: order charge, store pickup handover, order reads

Contract: `docs/proposals/pos-orders-shipping-contract.md` v1 (§3, §5.1, §10.3, §10.4, §10.5, §11.1). Previous slice: [35-pos-orders-slice2-quote.md](35-pos-orders-slice2-quote.md). Everything is additive: counter sales, the legacy `delivery: true` flag and the bot routes behave exactly as before. **`422 ORDER_CHARGE_NOT_AVAILABLE` no longer exists**: a draft with a `deliveryMethod` is now charged as an order.

Shipments (label purchase, tracking) are slice 4: `order.shipments` is always `[]`, the list row `order.shipment` is always `null`, and `buy_label` / `reprint_label` / `cancel_shipment` / `request_pickup` / `refresh_tracking` / `reconcile` never appear in `actions` yet.

## 1. Charging an order — `POST /sales/drafts/:id/charge`

Same route, body, headers (`Idempotency-Key`) and permission as today. When the draft has a `deliveryMethod`:

- **Total.** `totalCents = merchandiseTotalCents + shippingChargeCents`: the preview total of the lines plus the draft's shipping charge (the selection, plus a manager adjustment if any). Same formula as the bot and as `PUT /sales/:id/shipping-selection`. Payments, `debtCents` and `paymentStatus` are computed against that total. `subtotalCents` / `discountCents` stay the merchandise numbers.
- **Checks** (in this order, before any stock, folio, payment or cash write):
  1. `delivery: true` in the body → `422 DELIVERY_FLAG_CONFLICT` (do not send the legacy flag for an order).
  2. The draft still has a customer → else `422 CUSTOMER_REQUIRED_FOR_ORDER` (e.g. the customer was removed after `PUT /sales/:id/fulfillment`).
  3. `CARRIER` / `OWN_ROUTE`: a selection exists → else `422 SHIPPING_SELECTION_REQUIRED`; its quote is not expired → else `409 SHIPPING_QUOTE_EXPIRED { expiredAt }`.
  4. Existing charge checks (price out of date, promotion capacity, …).
  5. `CARRIER` / `OWN_ROUTE`: the quote still matches the draft **as charged** (recomputed lines and net prices, the customer's address re-read at charge time, the box) → else `409 SHIPPING_QUOTE_STALE { changed: ["LINES"|"DESTINATION"|"PACKAGE"] }`. Re-quote and select again (a re-quote picks up a corrected customer address, §6).
  6. `merchandiseTotalCents + shippingChargeCents` above the storage limit (2,147,483,647 cents) → `422 TOTAL_OUT_OF_RANGE`.
  7. Existing payment checks (`PAYMENT_AMOUNT_INVALID`, `CHANGE_EXCEEDS_CASH_TENDERED`, …).
  
  A failed check writes nothing (the draft stays as it was; the idempotency key is not marked succeeded; with `cashSessionId` no slot is kept).
- **`STORE_PICKUP`** needs no selection and charges no shipping (`shippingChargeCents: 0`).
- **Payments (owner D2).** Partial payment («anticipo») and credit are allowed for every method at the charge, with the same rules as a counter sale with a customer. CARRIER's «todo pagado antes de la guía» is enforced at label purchase (slice 4), not here.
- **Stock (D7)** is decremented at the charge, as today.
- **Result:** `status: CONFIRMED`, `deliveryStatus: PENDING`, `fulfillmentMode: DELIVERY` (CARRIER / OWN_ROUTE) or `PICKUP` (STORE_PICKUP). The selected POS quote stays linked to the sale.

Response `201`: the usual payload plus four fields **on orders only** (a counter sale keeps the exact previous shape):

```json
{
  "saleId": "…", "folio": "A-202612-000014",
  "subtotalCents": 1000, "discountCents": 0,
  "totalCents": 4000, "paidCents": 1000, "debtCents": 3000, "changeDueCents": 0,
  "paymentStatus": "PARTIAL", "confirmedAt": "…",
  "shippingChargeCents": 3000,
  "deliveryMethod": "CARRIER",
  "fulfillmentMode": "DELIVERY",
  "deliveryStatus": "PENDING"
}
```

The receipt (PDF ticket / A4) and `GET /sales/:id` show the shipping line from the same `shippingChargeCents`, and `totalCents` includes it.

**Legacy `delivery: true`** on a draft **without** a delivery method is unchanged (OWN_ROUTE semantics, no zone check, no shipping charge, `deliveryStatus: PENDING`, no `deliveryMethod`). Deprecated: use `PUT /sales/:id/fulfillment`.

## 2. Store pickup handover — `POST /sales/:id/handover`

`update:Sale`, header `Idempotency-Key` required (`400 IDEMPOTENCY_KEY_REQUIRED`). Any staff member may hand over (not only the cashier who created the order).

```json
{
  "payments": [ { "method": "cash", "amountCents": 700, "reference": "…", "paymentMethodId": "uuid (optional)" } ],
  "cashSessionId": "uuid (optional)"
}
```

- `payments[]` (optional, up to 5): the same tenders and rules as `POST /sales/:id/payments` (no `credit`; catalog `paymentMethodId`; with `cashSessionId` the session must be yours and OPEN and the cash movement is recorded). They are applied **in the same transaction** as the handover.
- Only a `STORE_PICKUP` order that is `CONFIRMED` and `deliveryStatus: PENDING`. Then `deliveryStatus` becomes `DELIVERED`.
- Balance still due after the payments → `422 ORDER_BALANCE_DUE { openDebtCents }` and **nothing** is written (the payments of that request are rolled back too).
- Already `DELIVERED` → `200` with the current state; any `payments` in that request are **ignored** (a retry never charges twice).
- No auto-cancel and no sweep (owner Q2): `pickupBy` is informative; use the overdue filter (§4).

`200`:

```json
{ "saleId": "…", "deliveryStatus": "DELIVERED", "totalCents": 1000, "paidCents": 1000, "debtCents": 0, "paymentStatus": "PAID", "paymentIds": ["…"] }
```

(`paymentIds: []` when nothing was paid in this request.) Same key + same body → the stored response; same key + different body → `409 IDEMPOTENCY_KEY_CONFLICT`.

Errors: `404 SALE_NOT_FOUND` (also another tenant), `422 HANDOVER_NOT_ALLOWED { deliveryMethod, deliveryStatus }` (wrong method, a draft, a canceled or counter sale), `422 ORDER_BALANCE_DUE { openDebtCents }`, plus the payment codes of `POST /sales/:id/payments` (`PAYMENT_EXCEEDS_DEBT`, `PAYMENT_METHOD_NOT_SUPPORTED`, cash-session codes, …).

**Collecting a balance** (`collect_balance`): `POST /sales/:id/payments` as today. For **confirmed orders** (any `deliveryMethod`, `status: CONFIRMED`) any staff member with `update:Sale` may collect, not only the order's cashier (orders are delivered/collected later by whoever is at the register). Counter sales keep the owner rule, and so do another cashier's order **drafts** and **canceled** orders: those answer `404 SALE_NOT_FOUND` exactly as before (their existence is not revealed).

## 3. `GET /sales/:id` — `order` block

`null` for counter and bot sales. For an order:

```json
{
  "shippingChargeCents": 2000,
  "fulfillmentMode": "DELIVERY",
  "totalCents": 3000,
  "order": {
    "deliveryMethod": "CARRIER",
    "pickupBy": null,
    "shippingAddressId": "…",
    "contact": { "customerEmail": null, "usesStoreEmail": true, "storeEmailConfigured": false },
    "pickupLocation": null,
    "shipping": {
      "quoteId": "…", "quoteExpiresAt": "…", "selectedOptionId": "opt_1",
      "provider": "ENVIOS_PERROS", "carrier": "Estafeta", "service": "Económica", "etaDays": 3,
      "costCents": 15000, "creditCents": 12000, "insuranceCostCents": 2500,
      "insuranceChargedToCustomer": true,
      "computedChargeCents": 3000, "chargeCents": 2000,
      "adjustments": [
        { "kind": "CHARGE", "previousCents": 3000, "newCents": 2000, "reason": "Cliente frecuente", "userId": "…", "userName": "Gerente", "createdAt": "…" }
      ]
    },
    "shipments": [],
    "actions": ["collect_balance"]
  }
}
```

- `shipping`: `null` without a selection (always for STORE_PICKUP). `quoteId` is the **quote record id** (the `shq_…` token is never stored, so it cannot be returned). For the own route, `selectedOptionId: "own_route"`, `provider`/`carrier`/`service`/`etaDays`/`insuranceCostCents` are `null` and cost/credit come from the quote's own-route block. `insuranceChargedToCustomer`: `true` / `false` when insurance was selected, else `null`. `adjustments`: every audited row of the order, oldest first (`kind: "PACKAGE_OVERRIDE"` rows have `null` cents); `userName` is `null` when the user is not (or no longer) a member of this store.
- `shippingAddressId`: the address the order ships to; `null` for STORE_PICKUP.
- `contact` (owner Q3): `customerEmail` (trimmed, `null` when the customer has none), `usesStoreEmail` (`true` when the customer has no email: the label will carry the store email), `storeEmailConfigured` (`ShippingOrigin.contactEmail` is set; when `usesStoreEmail` and not configured, the label purchase will fail with `CONTACT_EMAIL_REQUIRED` in slice 4 — show a warning).
- `pickupLocation`: STORE_PICKUP only, else `null`. It is **the bot's `pickupLocation` object, built by the same service** (`name` = sucursal/branch name, `address` from the shipping origin — or the tenant's free-text address as `formatted` only, `null` when neither —, `hours` = formatted opening hours or `null`, `location` = map pin or `null`):

  ```json
  {
    "name": "Sucursal Centro",
    "address": { "addressLine1": "Av. Juárez 123", "addressLine2": null, "neighborhood": "Centro", "municipality": "Cuauhtémoc", "state": "Ciudad de México", "postalCode": "06000", "formatted": "Av. Juárez 123, Centro, Cuauhtémoc, Ciudad de México, C.P. 06000" },
    "hours": { "timeZone": "America/Mexico_City", "days": [ { "day": "MONDAY", "label": "Lunes", "closed": false, "ranges": [ { "open": "09:00", "close": "18:00" } ] } ], "summary": "Lunes a sábado: 09:00–18:00. Domingo: cerrado." },
    "location": null
  }
  ```

  (`branchName` → `name`, `openingHours` → `hours`.)
- `actions`, computed from the state **and** your permissions (`update:Sale`; without it, `[]`):
  - `handover`: STORE_PICKUP, CONFIRMED, `deliveryStatus: PENDING`.
  - `collect_balance`: CONFIRMED order with open debt > 0.

## 4. `GET /sales` — filters and row `order`

New query parameters (repeatable or comma-separated, like the others):

| Query | Values |
|---|---|
| `deliveryMethod` | `CARRIER`, `OWN_ROUTE`, `STORE_PICKUP`, `ANY` (= every order) |
| `pickupOverdue` | `true` → STORE_PICKUP, `deliveryStatus: PENDING`, `pickupBy` before **today in the business timezone** (`PROMOTIONS_BUSINESS_TIMEZONE`, default America/Mexico_City; the same cut-off as `overdue`) |
| `shipmentStatus` | slice 3 accepts **only `NONE`** (= every CARRIER order: no shipment exists yet). `PURCHASING`, `PURCHASE_UNKNOWN`, `ACTIVE`, `DELIVERED`, `CANCELLED` arrive with slice 4 and are `400` until then |
| `deliveryStatus` | existing; combines with the above |

They are page filters (they narrow `data`, `pagination` and `filterSummary`, not `summary` / `counts`). Unknown values → `400`.

Each row gains `order` (`null` for counter/bot sales):

```json
{ "order": { "deliveryMethod": "STORE_PICKUP", "pickupBy": "2026-12-10", "openDebtCents": 400, "shipment": null, "actions": ["handover", "collect_balance"] } }
```

## 5. Draft reads restore order mode

- **New `GET /sales/drafts/:id`** (`read:Sale`): one draft, same shape as the `GET /sales/drafts` rows. Only the draft's owner (or a holder of `update:ShippingCharge`) can read it; anything else (another user's draft, a confirmed sale, another tenant) is `404 SALE_NOT_FOUND`. `GET /sales/:id` still answers only confirmed/canceled sales.
- `GET /sales/drafts`, `GET /sales/drafts/:id` **and every draft mutation response** (add item, customer, …) now carry:
  - `merchandiseTotalCents`: the preview total of the lines (what `totalCents` was before).
  - `shippingChargeCents`: the draft's shipping charge (0 for a counter draft).
  - `totalCents = merchandiseTotalCents + shippingChargeCents`: what the charge will collect (identical to `PUT /sales/:id/shipping-selection` and to the confirmed total). **A counter draft's `totalCents` is unchanged** (shipping 0).
  - `order`: the same block as §3 (with `actions: []`), `null` without a delivery method. Use it to restore order mode after a reload: method, `pickupBy`, `shippingAddressId`, the current selection (`quoteId`, `quoteExpiresAt`, `selectedOptionId`, `insuranceChargedToCustomer`, `computedChargeCents`, `chargeCents`), `contact`, `pickupLocation`.
- **Re-quote rule:** decide whether to re-quote by comparing the **lines (product, variant, quantity, net price), the address, the declared value and the package override** — never by `totalCents`, which now includes the shipping charge and moves when the charge changes.

## 6. `PUT /sales/:id/fulfillment` is idempotent; re-quoting refreshes the address

Same method + same resolved `shippingAddressId` (sent or defaulted) **with the same address fields** + same `pickupBy` → no write: the selection, its quote and any manager adjustment are kept (no reset audit row), and the response is the current state with `shipping` filled with the kept selection (same object as §3 `order.shipping`). Any real change (method, address, pickupBy) behaves as before: the selection is cleared, an adjusted charge is logged as reset, and `shipping: null`. **A corrected customer address counts as a change**: same `shippingAddressId` but its fields (e.g. the colonia) were edited on the customer → the draft's copy is refreshed, the selection is cleared and `sale.shipping-address.set` is emitted.

**Colonia correction (L13 flow).** The draft keeps a copy of the customer address; the charge re-reads the live customer address. `POST /sales/:id/shipping-quotes` now **refreshes that copy from the customer address (`shippingAddressId`) before quoting**, so after correcting the `CustomerAddress` (e.g. the colonia) you only need to **re-quote and select again** — no need to re-send `PUT /sales/:id/fulfillment`. The quote, its `destination` and the charge then use the corrected address (no more `409 SHIPPING_QUOTE_STALE { changed: ["DESTINATION"] }` loop). The response shape is unchanged; re-read the draft (`GET /sales/drafts/:id`) if you show the address from the draft copy. New quote errors when the order has no usable address: `422 SHIPPING_ADDRESS_REQUIRED` (the draft lost its address, e.g. the customer address was deleted → send `PUT /sales/:id/fulfillment` again) and `404 CUSTOMER_ADDRESS_NOT_FOUND` (the address no longer belongs to the draft's customer); nothing is quoted or written in either case.

## 7. Own routes

`GET /delivery-routes/eligible-sales` lists legacy deliveries (no `deliveryMethod`) and `OWN_ROUTE` orders only: `CARRIER` orders (the carrier delivers them) and `STORE_PICKUP` orders (the customer collects them) are never offered for a route.

The same rule applies when a sale id is sent directly: `POST /delivery-routes` (create) and `POST /delivery-routes/:id/stops` (add stop) reject a `CARRIER` or `STORE_PICKUP` sale with `422 DELIVERY_ROUTE_STOP_SALE_NOT_ELIGIBLE`, `details: { reason: "DELIVERY_METHOD_NOT_OWN_ROUTE", saleId, deliveryMethod }`, and nothing is saved. `OWN_ROUTE` orders and legacy sales (no `deliveryMethod`) are accepted exactly as before; a sale that fails the existing status/address rule keeps `details.reason: "INELIGIBLE_SALE"`.

## 8. Errors added in this slice

| Route | HTTP | `code` | `details` |
|---|---|---|---|
| `POST /sales/drafts/:id/charge` (order) | 422 | `DELIVERY_FLAG_CONFLICT` | — |
| 〃 | 422 | `CUSTOMER_REQUIRED_FOR_ORDER` | — |
| 〃 | 422 | `SHIPPING_SELECTION_REQUIRED` | — |
| 〃 | 409 | `SHIPPING_QUOTE_EXPIRED` | `{ expiredAt }` |
| 〃 | 409 | `SHIPPING_QUOTE_STALE` | `{ changed: ["LINES" \| "DESTINATION" \| "PACKAGE"] }` |
| 〃 | 422 | `TOTAL_OUT_OF_RANGE` | — (merchandise + shipping above 2,147,483,647 cents) |
| `POST /sales/:id/shipping-quotes` | 422 | `SHIPPING_ADDRESS_REQUIRED` | — (the order has no shipping address) |
| 〃 | 404 | `CUSTOMER_ADDRESS_NOT_FOUND` | — (the address is not the draft customer's any more) |
| `POST /sales/:id/handover` | 400 | `IDEMPOTENCY_KEY_REQUIRED` | — |
| 〃 | 404 | `SALE_NOT_FOUND` | — |
| 〃 | 422 | `HANDOVER_NOT_ALLOWED` | `{ deliveryMethod, deliveryStatus }` |
| 〃 | 422 | `ORDER_BALANCE_DUE` | `{ openDebtCents }` |
| 〃 | 409 | `IDEMPOTENCY_KEY_CONFLICT` / `IDEMPOTENCY_KEY_IN_FLIGHT` | — |
| 〃 | — | payment codes of `POST /sales/:id/payments` | — |
| `GET /sales/drafts/:id` | 404 | `SALE_NOT_FOUND` | — |
| `POST /delivery-routes`, `POST /delivery-routes/:id/stops` | 422 | `DELIVERY_ROUTE_STOP_SALE_NOT_ELIGIBLE` (existing code, new reason) | `{ reason: "DELIVERY_METHOD_NOT_OWN_ROUTE", saleId, deliveryMethod }` |
| `GET /sales` | 400 | validation (`deliveryMethod`, `shipmentStatus` other than `NONE`, `pickupOverdue`) | — |

Removed: `422 ORDER_CHARGE_NOT_AVAILABLE` (slice 2's temporary code).
