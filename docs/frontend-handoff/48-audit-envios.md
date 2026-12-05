# 48 — Audit fixes: envíos y rutas de entrega (U1)

Source: `odd/tasks/audit-fixes-backend.md` (U1), audit findings `odd/audit-input/findings/envios.md`, decisions D24 and D25 (owner, 2026-12-05: «Todas tus recomendaciones.»), and the frontend addendum for U1 (2026-12-05).

**Status:** built on branch `feat/audit-fixes-backend`. **Not committed, not pushed, not deployed.** No migration is needed. Every rule here is gated by permissions, never by role name.

Code: `src/delivery-routes/**`, `src/sales/orders/pos-order-shipping.service.ts`, `src/shipping/pos-quotes/**`.

## 1. ENVIOS-01: a driver can only see and use their own routes

Before this fix, the guard's instance resolver always returned `null`. The guard then let every request through, so any driver could open or check in another driver's route. Two checks now cover every route-scoped endpoint:

1. `PermissionsGuard` checks the `:id` instance again.
2. The service checks the instance again before it writes anything.

| Caller | Rule |
| --- | --- |
| Driver-only: has `read`/`update:DeliveryRoute` but not `create`/`delete` | Only routes where `driverUserId` is the caller. |
| Route manager: has `create` or `delete:DeliveryRoute` | Every route in the sucursal. |

Endpoints covered: `GET /delivery-routes/:id`, `PATCH /:id`, `DELETE /:id`, `POST /:id/start`, `/:id/cancel`, `/:id/stops`, `/:id/stops/:stopId/check-in`, `/:id/stops/:stopId/skip` (new), `/:id/stops/:stopId/payments` (new), `PUT /:id/stops/reorder` and `POST /:routeId/stops/:stopId/transfer` (both routes).

**Route management requires the route-manager permission (D-4, verifier fix).** Adding a stop, reordering, `PATCH` (notes or driver reassignment), start, cancel, delete and transfer all need `create:DeliveryRoute`, and this applies **even on the caller's own route**. This is the same permission-based check the CASL factory uses to tell route managers apart; it never looks at the role name. A driver-only caller keeps only these actions on their own routes:

- read (`GET /delivery-routes`, `GET /:id`)
- check-in
- skip (§4)
- stop payments (§3.2)

Drivers do not start routes in the current UI: the manager creates and starts the route, and the driver menu only offers «Ver historial» and «Actualizar ruta». So `start` counts as management too. Hide every management action for users without `create:DeliveryRoute`.

**Denied → `403`** `{ "code": "INSUFFICIENT_PERMISSIONS" }`. Nothing is written: no route, stop, sale or outbox change. A missing route is still `404`. `GET /delivery-routes` (the list) already filtered drivers to their own routes and has not changed.

Frontend: treat `403` on `/pos/rutas-de-entrega/:id` as «Esta ruta no es tuya» or «no encontrada». Do not retry.

## 2. ENVIOS-06: timeline actors

`timeline[].actor` is now the user who **performed** the event, and only when that user is stored. The schema does not store per-action actors yet, so **every event has `actor: null`** for now. The backend no longer fills in the assigned driver, which was wrong whenever a manager started or cancelled a route or checked in a stop.

- Show «—» or nothing when `actor` is `null`. Do not fall back to `route.driver`.
- Real actors need new columns. They are listed in §8. Once those columns exist, `actor` is filled in with no change to the wire shape.

## 3. D24 / ENVIOS-05: the driver sees the balance and phone, and can collect

### 3.1 New fields on each stop

These fields appear in `GET /delivery-routes`, `GET /:id` and every route response:

```jsonc
{
  "id": "…stop…",
  "saleId": "…",
  "saleFolio": "A-202612-000024",
  "status": "PENDING",
  "checkedInAt": null,
  "completedAt": null,
  "skippedReason": null,              // NEW (D25), see §4
  "customer": {
    "id": "…",
    "name": "Audit Cliente Envios 2",
    "email": null,
    "phone": "55 **** 5678"           // NEW
  },
  "shippingAddress": { /* unchanged */ },
  "balance": {                        // NEW, null if the sale is not readable
    "totalCents": 26400,
    "paidCents": 10000,
    "debtCents": 16400                // open balance to collect (0 = nothing due, 0 if the sale was cancelled)
  }
}
```

**About `customer.phone`:** it uses the same staff serializer as the inbox and search (`toStaffPhone`).

- With `read:CustomerPhone`: the full E.164 number, e.g. `"+525512345678"`. Use it for a `tel:` link.
- Without that permission: a masked number, e.g. `"55 **** 5678"`. Show it as is and hide the call button.
- No phone on file: `null`.

**Choice (to confirm):** the driver permission (`update:DeliveryRoute`) does **not** unmask the phone by itself. To let drivers call customers, the owner or the seed has to give the driver role `read:CustomerPhone`. That is a permission grant, not a code change.

### 3.2 `POST /delivery-routes/:id/stops/:stopId/payments` (new)

The driver collects a stop's balance at the door. The endpoint needs `update:DeliveryRoute` plus the ownership check from §1.

```
POST /delivery-routes/:id/stops/:stopId/payments
Idempotency-Key: <uuid>            (required → 400 IDEMPOTENCY_KEY_REQUIRED)
Content-Type: application/json
```

The body is the same as `POST /sales/:id/payments`: `{ method, amountCents, reference?, paymentMethodId?, cashSessionId? }` or `{ payments: [...], cashSessionId? }`. The tenders are `cash | card_credit | card_debit | transfer`.

`200`:

```json
{
  "routeId": "…",
  "stopId": "…",
  "saleId": "…",
  "paidCents": 26400,
  "debtCents": 0,
  "totalCents": 26400,
  "paymentStatus": "PAID",
  "paymentIds": ["…"]
}
```

- The route row is held with a `FOR SHARE` lock while the backend checks ownership and the stop, then records the payment, all in one transaction (D-5). A reassignment, cancel or skip cannot land between the check and the payment; it waits until the payment commits.
- The payment goes through the same collection core as the POS. It is recorded with **`SalePayment.userId` = the logged-in driver**, which records who collected it. It shows up in the sale's payment history like any other payment.
- Replaying the same `Idempotency-Key` with the same body returns the same answer, and no second payment is made.
- If the caller sends `cashSessionId`, it must be the caller's own open register (the same rules as `/sales/:id/payments`).
- Errors:
  - `403 INSUFFICIENT_PERMISSIONS`: not the caller's route.
  - `404`: the route does not exist.
  - `422 DELIVERY_ROUTE_INVALID_TRANSITION` with `details.reason`: `PAYMENT_ROUTE_NOT_ACTIVE` (route is DRAFT or CANCELLED; collecting works on ACTIVE and COMPLETED routes), `UNKNOWN_STOP_ID`, or `STOP_SKIPPED`.
  - Every other error comes from `/sales/:id/payments`, for example `SALE_FULLY_PAID` and `PAYMENT_AMOUNT_INVALID`.
- Known limit: an old sale with no `deliveryMethod` (pre-orders seed data) keeps the cashier-owner rule and answers `404 SALE_NOT_FOUND` to anyone else.

Suggested UI: show «Por cobrar $164.00» on the stop. Then «Cobrar» → the tender sheet → this endpoint → «Marcar entregada».

## 4. D25 / ENVIOS-17: mark a stop as not delivered, with a reason

### `POST /delivery-routes/:id/stops/:stopId/skip` (new)

The endpoint needs `update:DeliveryRoute` plus the ownership check from §1.

```json
{ "reason": "Cliente ausente" }
```

- `reason` is required, 3–500 characters after trimming. Every invalid reason answers `400`:
  - Missing, or not a string: rejected by body validation, with `SKIP_REASON_REQUIRED` in the validation messages.
  - Longer than 500 characters: rejected by body validation, with `SKIP_REASON_TOO_LONG` in the validation messages.
  - Blank, or shorter than 3 characters after trimming: `{ "code": "SKIP_REASON_REQUIRED" }`.
- `200` returns the full route response, the same shape as `GET /:id`. The stop now has:
  - `status: "SKIPPED"`
  - `skippedReason: "Cliente ausente"`
  - `completedAt`: the time the stop was resolved, delivered or skipped.
  - `checkedInAt: null`
- The sale is **not** marked delivered. It stays `PENDING`, and it is released from the route right away, so it can be added to another route.
- No notification is sent: no next-stop email and no thank-you message.
- If this was the last open stop, the route moves to `COMPLETED`, the same as a final check-in.
- Errors: `403` (not the caller's route), `404`, and `422 DELIVERY_ROUTE_INVALID_TRANSITION` with `details.reason`:
  - `SKIP_NOT_ACTIVE`: the route is not ACTIVE.
  - `STOP_INVALID_TRANSITION`: the stop is already delivered or skipped.
  - `UNKNOWN_STOP_ID`
- The route progress counter «Omitidas» counts the stops with `status === "SKIPPED"`.

### Timeline event

```json
{ "type": "STOP_SKIPPED", "at": "2026-12-05T16:00:00.000Z", "stopId": "…", "sortOrder": 0, "reason": "Cliente ausente", "actor": null }
```

## 5. ENVIOS-27: `occupiedRoute` names the route and the driver

In `GET /delivery-routes/eligible-sales`, `availability.occupiedRoute` is still `null` when the caller cannot read that route. When the caller can read it, it now looks like this:

```json
{ "id": "…", "status": "DRAFT", "createdAt": "2026-12-05T15:00:00.000Z", "driver": { "id": "…", "name": "Audit Repartidor Envios" } }
```

Routes have no name field. The UI already names them by creation day («Ruta del 5 dic»), so build «Reservada en Ruta del 5 dic · Audit Repartidor Envios» from these fields. The row's `debtCents` already gives the balance.

## 6. ENVIOS-02 / ENVIOS-18: the own route does not wait for packages or carriers

`POST /sales/:id/shipping-quotes`

**New body flag `ownRouteOnly?: boolean`** (ENVIOS-18). When it is `true`:

- Only the own route is priced, from the zone charge (`FREE` → 0, `SURCHARGE` → the fixed surcharge).
- The backend skips the packaging, does not check the shipping origin and calls no provider. It answers right away.
- If the zone has no own route (CARRIER_ONLY, DENIED or no zone): `422 DELIVERY_METHOD_NOT_ALLOWED` `{ method: "OWN_ROUTE", zoneStatus }`.

Use it when the user picks «Reparto propio».

**Packaging data missing** (ENVIOS-02). Without the flag, if the zone has an own route and the products have no weight or dimensions (or no box fits), the quote **no longer fails**. It prices the own route and reports why the carriers were skipped. If the zone has no own route, the old `422 PACKAGING_DATA_MISSING` / `NO_SHIPPING_BOX_FITS` still applies.

New response fields:

```jsonc
{
  "quoteId": "shq_…",
  "zoneStatus": "FREE",
  "ownRoute": { "costCents": 0, "customerChargeCents": 0, /* … */ },
  "options": [],                       // no carrier rates on this quote
  "unavailableProviders": [],
  "package": { "source": "NONE", "boxId": null, "boxName": null, "lengthCm": 0, "widthCm": 0, "heightCm": 0, "weightGrams": 0 },
  "carrierBlocked": {                  // NEW: null when carriers were quoted, or skipped with ownRouteOnly
    "code": "PACKAGING_DATA_MISSING",  // or "NO_SHIPPING_BOX_FITS"
    "details": { "items": [ { "productId": "…", "variantId": null, "name": "…", "missing": ["weight","length","width","height"] } ] }
  }
}
```

- `package.source` has a new value, `"NONE"`: no parcel was built. Show «Sin paquete (reparto propio)» rather than the dimensions.
- `PUT /sales/:id/shipping-selection` with `{ quoteId, ownRoute: true }` works with these quotes exactly as before.
- With `carrierBlocked` set, keep «Reparto propio» selectable. Show the carrier error, and «Cambiar paquete» if the user has `update:ShippingCharge`, only for paquetería.

## 7. ENVIOS-16: the pickup error now carries the provider's reason

`POST /shipments/:id/pickup` → `502 PROVIDER_ERROR`. `details.message` now carries Skydropx's own text when Skydropx sends one, for example «La paquetería no ofrece recolección». The same applies to a failed coverage lookup. Show `details.message` when it is not null. Other contracts are unchanged.

ENVIOS-28: we checked our side. An insured Envíos Perros purchase sends the declared value as `package.contentValue` (in pesos) together with the insurance block. «VAL. DECLARADO $0.00» and the time on the printed guía are drawn by Envíos Perros / PaqueteExpress. The backend has nothing to change; this needs a question to the provider.

## 8. Schema items (not done tonight; another unit owns prisma)

To fill in `timeline[].actor` (ENVIOS-06), add these columns. All are nullable, with an FK to `users` and `onDelete: SetNull`:

- `DeliveryRoute.createdByUserId`, `startedByUserId`, `completedByUserId`, `cancelledByUserId`
- `DeliveryRouteStop.checkedInByUserId`, `skippedByUserId`
- Optional: `DeliveryRouteStop.skippedAt DateTime?`. Today a skip stores its time in `completedAt`.

The timeline builder already accepts these actors (`actors` and the per-stop `checkedInBy` / `skippedBy`), so wiring them in is additive.

## 9. Not in this unit

- 409 when creating a delivery zone whose zip code already exists (addendum item 6, ENVIOS-04). The code lives in `src/delivery-zones`, which is outside U1's allowed files. Not done.
