# 35 — POS orders («Pasar a pedido»), slice 2: fulfillment, quote, selection, charge adjustment

Contract: `docs/proposals/pos-orders-shipping-contract.md` v1 (§1, §2, §10.5, §10.6, §10.8, §11.1, §11.3, §11.6). Previous slice: [34-pos-orders-slice1-providers.md](34-pos-orders-slice1-providers.md). Everything is additive: `PUT/DELETE /sales/drafts/:id/shipping-address` and the bot routes keep their exact behaviour; `POST /sales/drafts/:id/charge` is unchanged for drafts without a delivery method (below).

**Superseded by slice 3 ([36-pos-orders-slice3-charge.md](36-pos-orders-slice3-charge.md)): `422 ORDER_CHARGE_NOT_AVAILABLE` is gone.** `POST /sales/drafts/:id/charge` on a draft with a `deliveryMethod` now charges the order (`totalCents = merchandiseTotalCents + shippingChargeCents`, selection/quote checks, partial payment allowed). Drafts without a delivery method and the legacy `delivery: true` flag charge exactly as before. Also from slice 3: `PUT /sales/:id/fulfillment` is a no-op when nothing changes (same method, resolved address and `pickupBy`: the selection and adjustment are kept), and draft reads carry `merchandiseTotalCents`, `shippingChargeCents`, `totalCents` (merchandise + shipping) and the `order` block.

All routes work on a **draft** of the caller's tenant (`404 SALE_NOT_FOUND` for another tenant, and for an `:id` that is not a UUID).

**Draft owner rule.** `PUT/DELETE /sales/:id/fulfillment`, `POST /sales/:id/shipping-quotes` and `PUT /sales/:id/shipping-selection` follow the `/sales/drafts/*` editors: only the user who owns the draft may call them (`403 SALE_UPDATE_FORBIDDEN` otherwise), **unless** the caller holds `update:ShippingCharge` (the manager), who can edit any draft of the tenant. `PUT /sales/:id/shipping-charge` is manager-only (`update:ShippingCharge`) and has no owner check. Order of checks: `404` → `409 SALE_NOT_DRAFT` → `403 SALE_UPDATE_FORBIDDEN`.

## 1. Flow

1. Customer assigned (`PUT /sales/drafts/:id/customer`).
2. `PUT /sales/:id/fulfillment {method}`; for `CARRIER`/`OWN_ROUTE` the address defaults to the draft's current address, else the customer's default (their oldest) address.
3. `POST /sales/:id/shipping-quotes` → all options + own route block. Preselect `recommended`.
4. `PUT /sales/:id/shipping-selection {quoteId, optionId | ownRoute:true, insurance?}`.
5. Optional, manager: `PUT /sales/:id/shipping-charge {chargeCents, reason}`.

Store pickup: step 2 with `STORE_PICKUP` (no address, optional `pickupBy`), no quote.

## 2. `PUT /sales/:id/fulfillment` — `update:Sale`

```json
{ "method": "CARRIER", "shippingAddressId": "uuid (optional)", "pickupBy": "2026-12-10 (STORE_PICKUP only, optional)" }
```

`200`:

```json
{
  "saleId": "…",
  "deliveryMethod": "CARRIER",
  "fulfillmentMode": "DELIVERY",
  "pickupBy": null,
  "shippingAddressId": "…",
  "destination": { "zipCode": "44630", "state": "Jalisco", "municipality": "Guadalajara", "neighborhood": "Providencia 1a Secc" },
  "zoneStatus": "CARRIER_ONLY",
  "allowedMethods": ["CARRIER", "STORE_PICKUP"],
  "shipping": null
}
```

- Zones (owner Q1): FREE and SURCHARGE → `CARRIER`, `OWN_ROUTE`, `STORE_PICKUP`; CARRIER_ONLY, DENIED and no/inactive zone (`PENDING`) → `CARRIER`, `STORE_PICKUP`.
- `STORE_PICKUP`: `fulfillmentMode: "PICKUP"`, `destination: null`, `zoneStatus: null`; the draft address is left untouched (not used).
- Every call that changes something clears the previous selection and charge (re-quote after changing the method). Since slice 3, re-sending the same method, resolved address and `pickupBy` is a no-op that keeps them (handoff 36 §6).
- The chosen address is copied to the draft the same way as `PUT /sales/drafts/:id/shipping-address`, and when it sets or changes the draft address it records the same `sale.shipping-address.set` timeline event.

`DELETE /sales/:id/fulfillment` (`update:Sale`) → `204`: back to a counter sale (method, selection and charge cleared; the address stays).

## 3. `POST /sales/:id/shipping-quotes` — `update:Sale`

```json
{
  "declaredValueCents": 150000,
  "packageOverride": { "lengthCm": 30, "widthCm": 20, "heightCm": 15, "weightGrams": 2500 },
  "packageOverrideReason": "Bulto irregular"
}
```

All optional. `packageOverride` (integers, cm / g) also needs `update:ShippingCharge` and `packageOverrideReason` (3–200 chars); it is audited (owner Q8) with the reason, the user, the override dimensions/weight and the quote it priced.

`201`:

```json
{
  "quoteId": "shq_…",
  "expiresAt": "2026-12-01T19:30:00.000Z",
  "zoneStatus": "SURCHARGE",
  "package": { "source": "BOX", "boxId": "…", "boxName": "Caja mediana", "lengthCm": 40, "widthCm": 30, "heightCm": 30, "weightGrams": 1200 },
  "ownRoute": { "costCents": 9000, "creditCents": 9000, "customerChargeCents": 0 },
  "options": [
    {
      "optionId": "opt_1",
      "provider": "ENVIOS_PERROS",
      "carrier": "Estafeta",
      "service": "Económica",
      "etaDays": 5,
      "costCents": 15000,
      "insuranceCostCents": 2500,
      "creditCents": 15000,
      "customerChargeCents": 0,
      "pickup": { "available": false, "requiredAtPurchase": false, "earliestDate": null, "latestDate": null, "weekdaysOnly": null, "windows": null },
      "recommended": true
    },
    {
      "optionId": "opt_2",
      "provider": "SKYDROPX",
      "carrier": "FedEx",
      "service": "Express",
      "etaDays": 1,
      "costCents": 30000,
      "insuranceCostCents": null,
      "creditCents": 24000,
      "customerChargeCents": 6000,
      "pickup": { "available": true, "requiredAtPurchase": false, "earliestDate": null, "latestDate": null, "weekdaysOnly": null, "windows": null },
      "recommended": false
    }
  ],
  "unavailableProviders": [
    { "provider": "ENVIOS_PERROS", "reason": "NEIGHBORHOOD_NOT_RECOGNIZED", "neighborhood": "Providencia", "suggestions": ["Providencia 1a Secc", "Providencia 2a Secc"] }
  ]
}
```

- `options`: every priced rate of every connected provider (not only the cheapest), sorted by `customerChargeCents`, then `etaDays` (unknown last), then carrier/service/provider name. `recommended` marks the first (owner D1).
- Credit: same engine and config as the bot ($120 per unit priced over $500, from the **POS draft prices**: line net totals with the order discount spread over the lines). Carrier options always get it (never above the cost); the own route gets it only while the credit applies to surcharges (current config: yes).
- `ownRoute`: present for FREE/SURCHARGE zones only (FREE costs 0, SURCHARGE `surchargeCents`), else `null`.
- `customerChargeCents` excludes insurance. `insuranceCostCents` is the price for `declaredValueCents` (Envíos Perros only, when 20–300000 MXN; Skydropx always `null` for now). Without a declared value, or outside 20–300000 MXN, every option has `insuranceCostCents: null`.
- `pickup` (§10.6): Envíos Perros from its documented rules (Estafeta and J&T none; the rate's own `details.pickup` when Envíos Perros sends it; «Económica con Recolección» `requiredAtPurchase: true`; otherwise tomorrow → today + 3 days (never more than 3 days ahead, never after label + 4 days), Mon–Fri, `windows` = the four documented windows `11:00–16:00`, `12:00–17:00`, `13:00–18:00`, `14:00–19:00`, assuming the label is bought today). Skydropx: `available: true`, dates/windows `null` until confirmed in sandbox. *(EP audit 2026-12-02: was today + 4 days and a single 11:00–19:00 window.)*
- `unavailableProviders[].reason`: `PROVIDER_NOT_CONNECTED`, `PROVIDER_TIMEOUT`, `PROVIDER_ERROR` (EP audit: when the provider sent its own text, e.g. an Envíos Perros `422`, the entry carries `details: { status, message }` with the text verbatim — show it), `NEIGHBORHOOD_NOT_RECOGNIZED` (with `neighborhood` and `suggestions`: offer `GET /shipping/locations` and correct the address, then re-quote), `PRODUCTION_BLOCKED_IN_NON_PRODUCTION` (dev pointing at a production account without the owner flag), `NO_RATES` (the provider answered but gave zero usable options; `details.rejections` lists the rates it refused as `{ service, message }`, texts verbatim from the provider and possibly `null`, deduplicated, at most 10, `[]` when it listed none — show them to the cashier, e.g. Envíos Perros «Tu cuenta no está verificada, verifica tu identidad para seguir enviando.»). A provider with some usable rates lists only those and is not reported, even if it refused others. `suggestions` are deduplicated (the provider may repeat a colonia).

  ```json
  { "provider": "ENVIOS_PERROS", "reason": "NO_RATES", "details": { "rejections": [
    { "service": "PaqueteExpress Económica", "message": "Tu cuenta no está verificada, verifica tu identidad para seguir enviando." },
    { "service": "Estafeta Express", "message": "El peso declarado excede el valor permitido" }
  ] } }
  ```
- `package.source`: `BOX` (smallest standard box that fits) or `OVERRIDE` (`boxId`/`boxName` null).
- Validity: 30 min, capped by the shortest provider validity.
- A new quote resets a manual charge adjustment of the current selection back to the computed charge (logged); the current selection otherwise stays until you select again.

### Re-quote guidance (S3b)

- Debounce **800 ms** and cancel the previous request with an `AbortController`. When the request is aborted the backend aborts every provider call and Skydropx poll (nothing is stored; the server answers `499 QUOTE_ABORTED`, which the aborted client never sees).
- Re-quote **only** when the lines (product, quantity or price), the address, the declared value or the package override change. Selecting an option, toggling insurance or adjusting the charge needs no re-quote.
- A quote can take several seconds: Skydropx polls until its quotation is complete and Envíos Perros takes ~7–8 s to rate (live 2026-12-02). Each provider is bounded by `POS_SHIPPING_PROVIDER_TIMEOUT_MS` (default 30 s; production may use 35 s), so the **worst-case quote latency is now up to ~30 s** when a provider is slow (it then comes back as `PROVIDER_TIMEOUT` in `unavailableProviders`). Keep the spinner for the whole request (no client-side timeout shorter than the backend bound) and keep aborting the in-flight request on every edit (address, package, declared value): the abort still cancels every provider call at once.

## 4. `PUT /sales/:id/shipping-selection` — `update:Sale`

```json
{ "quoteId": "shq_…", "optionId": "opt_1", "insurance": { "enabled": true, "chargeToCustomer": true } }
```

or `{ "quoteId": "shq_…", "ownRoute": true }`. Selecting a carrier option sets `deliveryMethod: CARRIER`; the own route sets `OWN_ROUTE` (the cashier can switch from the quote view without calling fulfillment again).

`200`:

```json
{
  "saleId": "…",
  "quoteId": "shq_…",
  "deliveryMethod": "CARRIER",
  "selectedOptionId": "opt_1",
  "insurance": { "enabled": true, "chargeToCustomer": true, "costCents": 2500 },
  "merchandiseTotalCents": 120000,
  "shippingChargeComputedCents": 2500,
  "shippingChargeCents": 2500,
  "totalCents": 122500
}
```

- Insurance (owner Q5): `chargeToCustomer: true` adds `insuranceCostCents` to the charge; `false` records it as internal cost only. `insurance: null` or `enabled: false` → no insurance.
- The quote is re-verified against the draft: lines, address, package (box catalog / packaging data) → `409 SHIPPING_QUOTE_STALE` with `changed`.

## 5. `PUT /sales/:id/shipping-charge` — `update:ShippingCharge`

```json
{ "chargeCents": 1000, "reason": "Cliente frecuente" }
```

`200`: same shape as §4 plus `adjustment: { previousCents, newCents, computedCents, reason, userId }`. Whole cents ≥ 0, no upper bound (owner Q4); `reason` 3–200 chars (trimmed). Every adjustment is appended to an audit table; a new quote or selection resets it to the computed charge (also logged). Needs a current selection and re-verifies its quote (expired / stale → `409`).

## 6. `GET /shipping/insurance/commodities?q=perro` — `read:Shipment`

```json
{ "commodities": [ { "id": 1669, "description": "Alimento para perro", "category": "ALIMENTOS" } ], "source": "ENVIOS_PERROS" }
```

Envíos Perros catalog (its labels need the exact `id` + `description`; used at label purchase, slice 4). `q` matches description or category, accent/case-insensitive; at most 100 rows; cached 1 h on the server. `503 INSURANCE_COMMODITIES_UNAVAILABLE { details: { provider: "ENVIOS_PERROS", reason } }` with `reason` `PROVIDER_NOT_CONNECTED`, `PRODUCTION_BLOCKED_IN_NON_PRODUCTION`, `PROVIDER_TIMEOUT`, `PROVIDER_AUTH_FAILED` or `PROVIDER_ERROR`.

## 7. Errors

Body: `{ statusCode, error, code, message, details? }` (`error` = `code`). Malformed bodies (wrong types, unknown keys, bad `method`, bad `pickupBy` format) are the standard `400` validation error.

| Route | HTTP | `code` | `details` |
|---|---|---|---|
| all | 404 | `SALE_NOT_FOUND` | — (also a non-UUID `:id`) |
| all | 409 | `SALE_NOT_DRAFT` | `{ status }` |
| all | 403 | permission guard: body `error: "INSUFFICIENT_PERMISSIONS"` (missing `update:Sale`, or `update:ShippingCharge` on the charge route) | — |
| fulfillment / quote / selection | 403 | `SALE_UPDATE_FORBIDDEN` | — (another user's draft, caller without `update:ShippingCharge`) |
| fulfillment | 422 | `CUSTOMER_REQUIRED_FOR_ORDER` | — |
| 〃 | 422 | `SHIPPING_ADDRESS_REQUIRED` | — |
| 〃 | 404 | `CUSTOMER_ADDRESS_NOT_FOUND` | — |
| 〃 | 422 | `DELIVERY_METHOD_NOT_ALLOWED` | `{ method, zoneStatus }` |
| quote | 422 | `FULFILLMENT_REQUIRED` | — (no method or `STORE_PICKUP`; also on selection) |
| 〃 | 403 | `FORBIDDEN` | — (`packageOverride` without `update:ShippingCharge`; a service check, so the body has `code: "FORBIDDEN"`, unlike the guard's `INSUFFICIENT_PERMISSIONS`) |
| 〃 | 422 | `ADJUSTMENT_REASON_REQUIRED` | `{ minLength: 3, maxLength: 200 }` (`packageOverrideReason`) |
| 〃 | 422 | `SALE_HAS_NO_ITEMS` | — (not in the contract: empty draft) |
| 〃 | 422 | `SHIPPING_ADDRESS_INCOMPLETE` | `{ missing: ["zipCode","state","municipality","neighborhood"] }` |
| 〃 | 422 | `PACKAGING_DATA_MISSING` | `{ items: [ { productId, variantId, name, missing: ["weight","length","width","height"] } ] }` |
| 〃 | 422 | `NO_SHIPPING_BOX_FITS` | `{ package: { weightGrams, volumeCm3, maxItemCm } }` |
| 〃 | 422 | `SHIPPING_ORIGIN_NOT_CONFIGURED` | — |
| 〃 | 503 | `SHIPPING_QUOTE_UNAVAILABLE` | `{ unavailableProviders: [...] }` |
| selection / charge | 404 | `SHIPPING_QUOTE_NOT_FOUND` | — (also a quote of another sale) |
| 〃 | 409 | `SHIPPING_QUOTE_EXPIRED` | `{ expiredAt }` |
| 〃 | 409 | `SHIPPING_QUOTE_STALE` | `{ changed: ["LINES" \| "DESTINATION" \| "PACKAGE"] }` |
| selection | 422 | `SHIPPING_OPTION_NOT_FOUND` | — (also `ownRoute: true` when the quote has no own route) |
| 〃 | 422 | `DECLARED_VALUE_REQUIRED` | — (insurance on a quote without `declaredValueCents`) |
| 〃 | 422 | `INSURANCE_NOT_AVAILABLE` | `{ provider }` |
| charge | 422 | `SHIPPING_CHARGE_INVALID` | `{ min: 0 }` |
| 〃 | 422 | `ADJUSTMENT_REASON_REQUIRED` | `{ minLength: 3, maxLength: 200 }` |
| 〃 | 422 | `SHIPPING_SELECTION_REQUIRED` | — |

| ~~`POST /sales/drafts/:id/charge`~~ | ~~422~~ | ~~`ORDER_CHARGE_NOT_AVAILABLE`~~ | **Removed in slice 3** (see handoff 36): order drafts are charged as orders |

Three different `403`s: the permission guard (`error: "INSUFFICIENT_PERMISSIONS"`, no `code`), `SALE_UPDATE_FORBIDDEN` (draft owner rule) and `FORBIDDEN` (package override). Tell them apart by `code` / `error`.

`DELIVERY_ZONE_DENIED` is never returned: a DENIED zone gets carrier options (owner Q1).

## 8. Provider data still to confirm

**Envíos Perros compliance audit (2026-12-02, docs + live staging):** the backend now always sends `holdAtLocation: false` (the documented default `true` means «ocurre only»; every option is home delivery), 5-digit postal codes (a 4-digit code gets its leading zero), and the package weight as `max(1, kg)` with 2 decimals rounded up (staging answered `422 «El campo peso del paquete debe ser de al menos 1.»` at 0.8 kg). Envíos Perros charges the larger of the real and the volumetric weight (L×W×H / 5000), so a light but large box is priced by volume; the box choice is unchanged. An unverified Envíos Perros account may refuse heavier parcels (Estafeta «El peso declarado excede el valor permitido» at 30×20×15 cm / 1.3 kg = 1.8 kg volumetric, while 20×20×10 cm / 1 kg was available): that arrives as `NO_RATES` rejections.

Neither provider has been called live from this backend for quotes (built from the public docs, tested with fakes). To confirm in Skydropx sandbox / Envíos Perros staging: Envíos Perros `shippingTotal` vs `total`, `insuranceTotal`, `deliveryCommitment` text → `etaDays` (largest number in the text); Skydropx per-rate insurance price (none today → `null`) and pickup availability/windows per carrier.
