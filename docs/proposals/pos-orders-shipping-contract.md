# «Pasar a pedido» (POS orders: carrier shipping, own route, store pickup) — proposal v0

Status: **IMPLEMENTED 2026-12-02** (slices 1–6 on local main 548e3a6c; frontend handoffs 34–39, chatbot note `docs/chatbot-handoff/pos-orders-carrier-values.md`). Contract **v1 2026-12-01**: owner answered Q1–Q8 (relayed by the frontend, §8 and §11); §11 wins over §10, and §10 over §1–§9, where they differ. Proposal only, nothing implemented; implementation needs the owner's go in the backend session. Requested by the frontend (POS session 01a23300-48c5) for the owner. Owner decisions D1–D8, D5b, D8b were relayed by the frontend on 2026-12-01 and are quoted in §0.2. Items marked **[OWNER]** still need the owner; the rest are technical recommendations open to frontend review. Code facts cite `main` 0bf69425. Provider facts come from public docs read on 2026-12-01 (Skydropx PRO `pro.skydropx.com/es-MX/api-docs`, Skydropx help center, Envíos Perros v3 `enviosperros.readme.io`). Neither provider has ever been called live from this backend (no credentials yet), so every provider shape below is **to be confirmed in sandbox/staging** before implementation.

## 0. Context

### 0.1 What exists today (kept unless stated)

| Today | Evidence | In this proposal |
|---|---|---|
| Skydropx PRO (OAuth client_credentials, `api-pro.skydropx.com`), **quote only**: `POST/GET /api/v1/quotations` | `src/shipping/quotes/infrastructure/skydropx/skydropx-shipping-carrier.ts:33,97-137`, `skydropx.config.ts:21-90` | Kept; adapter gains purchase/track/cancel/pickup/insure (§4) |
| Carrier port has only `quote()`; registry injects `SHIPPING_CARRIERS`; engine keeps the cheapest | `src/shipping/quotes/domain/shipping-carrier.port.ts:54-65`, `carrier-quote.engine.ts:19,60,89` | Bot keeps «cheapest» unchanged; POS gets all options (D1) |
| Only quote entry point is the bot: `POST /chatbot-api/shipping/quotes`; binding = phone + lines + destination; token `shq_…`, only its hash stored; TTL 30 min capped by rate validity | `shipping-quotes.controller.ts:83-108`, `src/chatbot-api/application/shipping-quote.service.ts:131`, `src/shipping/quotes/domain/shipping-quote-binding.ts:174-271` | Bot route unchanged; POS quote bound to the draft sale instead of a phone (§2) |
| Credit rule: 12000 cents per unit when the line net price > 50000 × qty; customer pays `cost − min(credit, cost)`; SURCHARGE credit still «POR CONFIRMAR» | `src/shipping/quotes/domain/shipping-credit.ts:11,22-66` | Same engine for POS (D6) |
| Zones FREE / SURCHARGE / CARRIER_ONLY / DENIED gate own delivery vs carrier | `shipping-quote.service.ts:143-195`, `schema.prisma:3627-3674` | Kept; also gates POS methods (§1.2, Q1) |
| One box per order, smallest that fits; `PACKAGING_DATA_MISSING`, `NO_SHIPPING_BOX_FITS`, `SHIPPING_ORIGIN_NOT_CONFIGURED` | `src/shipping/packaging/domain/order-package.ts:113-169` | Kept (single package in v1) |
| Sale shipping columns: `shippingChargeCents`, `shippingQuoteRecordId @unique`, `fulfillmentMode` (DELIVERY/PICKUP), `deliveryStatus` (PENDING/DELIVERED/NOT_APPLICABLE/SHIPPED), `carrierName`, `trackingRef`, `estimatedDeliveryAt` | `schema.prisma:1489-1612`, enums `:179-191` | Kept; new columns are additive (§6) |
| CHECKs: charged shipping needs approval OR quote; approval XOR quote | `prisma/migrations/20261106060100_sales_quote_backed_shipping_charge/migration.sql:4-14` | Kept as is: POS charges are backed by a POS quote record (§2.4) |
| POS charge: `POST /sales/:id/charge`, `Idempotency-Key`, `update:Sale`; partial payment allowed with a customer (PAID/PARTIAL/CREDIT); stock locked and decremented inside the charge tx; **no shipping charge on POS** | `sales.controller.ts:287-301`, `dto/charge-sale.dto.ts`, `sales.service.ts` ~3590-3720 | Same route; a draft with a fulfillment adds its shipping charge to the total (§3) |
| `delivery:true` on charge → `markForDelivery()` (draft + shipping address → PENDING); own routes take PENDING/SHIPPED sales with an address; check-in → DELIVERED | `sale.entity.ts:825-836`, `eligible-sales.service.ts:52`, `prisma-sale.repository.ts:1304-1323` | `delivery:true` kept as legacy alias of OWN_ROUTE without charge (§3.3) |
| Pay-in-store hold only for bot PICKUP sales (`paymentIntent=IN_STORE`, `holdExpiresAt`, sweep → `HOLD_EXPIRED`) | `schema.prisma:140-149,1551-1561`, `src/sales/domain/sale-hold-sweep.ts:59` | Not reused for POS pickup (§3.4) |
| `PATCH /chatbot-api/sales/:saleId/delivery` writes carrier metadata only for ONLINE paid sales → SHIPPED | `chatbot-api.service.ts:882-927` | Unchanged; POS shipments write their own state (§5) |
| Idempotency: `SaleIdempotency` (tenant, operation, key) with IN_FLIGHT/SUCCEEDED/FAILED + request hash | `schema.prisma:1809-1826`, `prisma-sale.repository.ts:243-249,3021` | New operations `shipment_purchase`, `shipment_cancel` (§4.3) |
| Private files in DO Spaces (`putPrivate`), streamed through the backend with permission guards; no signed URLs | `src/receipts/infrastructure/spaces-receipt-storage.adapter.ts:16-40`, `receipt-file.controller.ts:34-63` | Label and policy PDFs stored the same way (§4.4) |
| No inbound webhook exists anywhere | — | First one: Skydropx tracking (§5.2) |
| Legacy `Order`/`OrderItem` models, unused in `src/` | `schema.prisma:1445-1484` | **Not reused**; «pedido» is a Sale (§1.1) |

### 0.2 Owner decisions (relayed 2026-12-01)

- **D1** POS shows **all** rates (Skydropx + Envíos Perros), cheapest preselected, cashier picks. Chatbot keeps the cheapest automatically, **no contract change** (it validates strictly; any new field is coordinated first).
- **D2** Carrier: everything paid (goods + shipping) **before** the label is bought. Own route: may keep a balance collected on delivery, as today.
- **D3** v1 = full cycle: quote, choose, label PDF, tracking, cancel with refund, pickup request. Both providers.
- **D4** Credentials only in server env; the system only shows whether each provider is connected.
- **D5** Methods: carrier and own route (respecting zones). **D5b** Store pickup later is in v1: a POS order that is not shipped, held for the customer, who picks it up another day and pays any balance then.
- **D6** The $120-per-piece-over-$500 credit applies on POS too, same engine; cashier may adjust the shipping charge (frontend proposes: with permission, audited, with a reason).
- **D7** Stock is decremented when the order is created, like a sale.
- **D8** Label: Carta Porte data (SAT product and packaging codes) and format thermal 4x6 or letter. **D8b** Optional insurance per order with declared value.

## 1. Model

### 1.1 «Pedido» = a Sale with a delivery method

No new aggregate. An order is a `Sale` (channel POS) whose new column `deliveryMethod` is not null:

| `deliveryMethod` | `fulfillmentMode` | `deliveryStatus` lifecycle | Address |
|---|---|---|---|
| `CARRIER` | `DELIVERY` | PENDING → SHIPPED (carrier picked it up / in transit) → DELIVERED | required |
| `OWN_ROUTE` | `DELIVERY` | PENDING → DELIVERED (route check-in, as today) | required |
| `STORE_PICKUP` | `PICKUP` | PENDING → DELIVERED (handover at the counter) | none |

- `fulfillmentMode` keeps its two values, so the bot enum is untouched. Today it is null on POS sales; for orders it is set (additive on `GET /sales/:id`, where it is already optional).
- No new `deliveryStatus` value: STORE_PICKUP uses PENDING + `fulfillmentMode=PICKUP`, the same encoding the bot pickup uses today. The POS reads `deliveryMethod` to tell them apart.
- Bot sales keep `deliveryMethod = null` in v1 (no backfill). Its responses never expose it.

### 1.2 Which methods a destination allows

The zone of the destination postal code decides (owner rule «respetando las zonas»):

| Zone | OWN_ROUTE | CARRIER |
|---|---|---|
| FREE | yes, charge 0 | yes **[OWNER Q1]** |
| SURCHARGE | yes, `surchargeCents` − credit (if `appliesToSurcharge`) | yes **[OWNER Q1]** |
| CARRIER_ONLY | no | yes, carrier cost − credit |
| DENIED | no | **[OWNER Q1]** recommendation: yes (the denial was written for own delivery) |
| missing/inactive | no (`ZONE_PENDING`, as the bot) | yes |

STORE_PICKUP needs no zone.

## 2. POS quote

### 2.1 Routes

| Method | Path | Permission | Purpose |
|---|---|---|---|
| GET | `/shipping/providers` | `read:Shipment` | `[{provider:'SKYDROPX'\|'ENVIOS_PERROS', connected, environment:'sandbox'\|'production'\|'custom', capabilities:[...], webhookConfigured, balanceCents:null}]`; `?withBalance=true` asks each provider for its balance (Skydropx credits, Envíos Perros saldo) |
| GET | `/shipping/locations?zipCode=` | `read:Shipment` | Colonias for a CP as the providers spell them (Envíos Perros needs the exact Sepomex text, §2.3) |
| PUT | `/sales/:id/fulfillment` | `update:Sale` | Draft only. `{method:'CARRIER'\|'OWN_ROUTE'\|'STORE_PICKUP', shippingAddressId?, pickupBy?}`. Address defaults to the customer's default address when omitted; a customer is required for every method. Clears any previous selection |
| DELETE | `/sales/:id/fulfillment` | `update:Sale` | Back to a plain counter sale (clears method, selection and adjustment) |
| POST | `/sales/:id/shipping-quotes` | `update:Sale` | Quotes the draft as it is now (§2.2) |
| PUT | `/sales/:id/shipping-selection` | `update:Sale` | `{quoteId, optionId}` → writes the chosen option and the customer charge on the draft |
| PUT | `/sales/:id/shipping-charge` | `update:ShippingCharge` (new) | `{chargeCents, reason}` cashier adjustment (§2.5) |
| GET | `/shipping/insurance/commodities?q=` | `read:Shipment` | Envíos Perros insurable goods catalog (D8b) |

The existing `PUT/DELETE /sales/drafts/:id/shipping-address` keep working; `PUT /sales/:id/fulfillment` reuses the same address validation.

### 2.2 `POST /sales/:id/shipping-quotes`

Request (all optional):

```json
{
  "declaredValueCents": 150000,
  "packageOverride": { "lengthCm": 30, "widthCm": 20, "heightCm": 15, "weightGrams": 2500 }
}
```

- Lines come from the draft items with **POS draft prices** (not the bot `evaluateCart`), so the credit uses what the customer actually pays.
- `packageOverride` bypasses the box builder for odd shapes (`NO_SHIPPING_BOX_FITS`); needs `update:ShippingCharge` **[OWNER Q8]**.
- `declaredValueCents` asks each provider to price insurance (Skydropx `package_protected` + `declared_value`; Envíos Perros `contentValue`, 20–300000 MXN).

Response `201`:

```json
{
  "quoteId": "shq_…",
  "expiresAt": "2026-12-01T19:30:00.000Z",
  "zoneStatus": "CARRIER_ONLY",
  "package": { "boxId": "…", "lengthCm": 30, "widthCm": 20, "heightCm": 15, "weightGrams": 2500, "source": "BOX" },
  "ownRoute": null,
  "options": [
    {
      "optionId": "opt_1",
      "provider": "ENVIOS_PERROS",
      "carrier": "Estafeta",
      "service": "Económica",
      "etaDays": 3,
      "costCents": 15000,
      "insuranceCostCents": 2500,
      "creditCents": 12000,
      "customerChargeCents": 3000,
      "pickup": { "available": true, "requiredAtPurchase": false },
      "recommended": true
    }
  ],
  "unavailableProviders": [ { "provider": "SKYDROPX", "reason": "PROVIDER_NOT_CONNECTED" } ]
}
```

- `ownRoute` is `{costCents, creditCents, customerChargeCents}` when the zone allows OWN_ROUTE, else null. For STORE_PICKUP no quote is needed.
- `options` sorted by `customerChargeCents`, then `etaDays`, then name; `recommended` marks the cheapest (D1 preselection).
- A provider that fails or times out is listed in `unavailableProviders` (`PROVIDER_NOT_CONNECTED`, `PROVIDER_TIMEOUT`, `PROVIDER_ERROR`, `NEIGHBORHOOD_NOT_RECOGNIZED`, `NO_RATES` with `details.rejections: [{service, message}]` when the provider answers but offers no usable rate, `PRODUCTION_BLOCKED_IN_NON_PRODUCTION`) instead of failing the whole quote. All providers failing with no own route → `503 SHIPPING_QUOTE_UNAVAILABLE`.
- `customerChargeCents` excludes insurance; insurance is added at selection when requested (Q5).

Errors: `404 SALE_NOT_FOUND`, `409 SALE_NOT_DRAFT`, `422 FULFILLMENT_REQUIRED`, `422 SHIPPING_ADDRESS_INCOMPLETE` (needs 5-digit CP, state, municipality, colonia), `422 PACKAGING_DATA_MISSING`, `422 NO_SHIPPING_BOX_FITS`, `422 SHIPPING_ORIGIN_NOT_CONFIGURED`, `422 DELIVERY_ZONE_DENIED` (when no carrier is allowed).

### 2.3 Binding and storage

- Same `ShippingQuote` table, gaining `source` (`BOT`\|`POS`), nullable `saleId`, and `options` JSON (every option with its provider reference: Skydropx `rate_id`; Envíos Perros courier + service, since it has no rate id). Phone columns become nullable with a CHECK `source = 'BOT' AND phone IS NOT NULL OR source = 'POS' AND "saleId" IS NOT NULL`. Bot rows are untouched.
- A POS quote is bound to **sale + lines multiset + destination + declared value + package**. Any later draft edit invalidates it: selection and charge re-verify and fail with `409 SHIPPING_QUOTE_STALE` (re-quote).
- Validity: min(30 min TTL, provider rate validity). Skydropx rates last 24 h; Envíos Perros prices are not reserved, so the price is re-checked at purchase (§4.2).
- Envíos Perros colonia: the adapter calls `GET /v3/locations` for the CP and matches the address colonia accent-insensitively; no match → that provider is listed with `NEIGHBORHOOD_NOT_RECOGNIZED` and the POS offers `/shipping/locations` to fix the address. The matched Sepomex text is stored in the option and reused at purchase.

### 2.4 Selection

`PUT /sales/:id/shipping-selection {quoteId, optionId}` (or `{quoteId, ownRoute:true}`) writes on the draft: `shippingQuoteRecordId` (the existing unique FK, so one quote backs one sale and the CHECKs hold unchanged), `selectedOptionId`, `shippingChargeCents = customerChargeCents (+ insurance, Q5)`. Response: the draft totals (`merchandiseTotalCents`, `shippingChargeCents`, `totalCents`).

### 2.5 Charge adjustment (D6)

`PUT /sales/:id/shipping-charge {chargeCents, reason}`:

- Permission `update:ShippingCharge` (new; seed: Manager yes, Cashier no). `reason` 3–200 chars, required.
- `0 ≤ chargeCents`; no upper bound **[OWNER Q4]**.
- Append-only audit table `sale_shipping_charge_adjustments` (saleId, previousCents, newCents, computedCents, reason, userId, createdAt). The sale keeps `shippingChargeComputedCents` (engine value) and `shippingChargeCents` (charged).
- A new quote or selection resets the adjustment (and logs it).

## 3. Creating the order (charge)

### 3.1 Same route

`POST /sales/:id/charge` is unchanged in shape. When the draft has a `deliveryMethod`:

- `totalCents = merchandiseTotalCents + shippingChargeCents` (the bot formula, `sales.service.ts:4620`).
- CARRIER/OWN_ROUTE need a valid selection (`422 SHIPPING_SELECTION_REQUIRED`, `409 SHIPPING_QUOTE_STALE`, `409 SHIPPING_QUOTE_EXPIRED`).
- Stock is locked and decremented as today (D7); folio and receipt as today.
- Result: `CONFIRMED`, `deliveryStatus=PENDING`, `fulfillmentMode` set, payments as today (PAID/PARTIAL/CREDIT).
- Request hash already covers the body; the fulfillment lives on the draft, so a replay is consistent.

### 3.2 Payment rules per method (D2)

| Method | At charge | Before next step |
|---|---|---|
| CARRIER | partial allowed | label purchase requires `openDebtCents = 0` (`422 ORDER_BALANCE_DUE`); later payments via `POST /sales/:id/payments` as today |
| OWN_ROUTE | partial allowed | none (collected on delivery, as today) |
| STORE_PICKUP | partial allowed (anticipo) | handover requires `openDebtCents = 0` (§3.4) |

### 3.3 Legacy `delivery:true`

Kept exactly as today (OWN_ROUTE semantics, no zone check, no charge) so the current POS keeps working; marked deprecated in the handoff. Sending `delivery:true` on a draft that already has a `deliveryMethod` → `422 DELIVERY_FLAG_CONFLICT`.

### 3.4 Store pickup (D5b)

- Not the bot hold: the POS order is already charged (possibly with an anticipo), so an automatic cancellation would have to refund money. v1: `pickupBy` (optional date) is informational; `GET /sales?deliveryMethod=STORE_PICKUP&pickupOverdue=true` lists overdue ones. **[OWNER Q2]**: auto-cancel at expiry or not (recommendation: no in v1).
- `POST /sales/:id/handover` (`update:Sale`, `Idempotency-Key`): optional `payments[]` (same tenders as `POST /sales/:id/payments`) applied in the same transaction, then `DELIVERED`. Balance still due → `422 ORDER_BALANCE_DUE`. Wrong method → `422 HANDOVER_NOT_ALLOWED`. Already delivered → idempotent 200.
- OWN_ROUTE orders keep the route check-in; CARRIER orders become DELIVERED only from tracking (§5).

## 4. Shipments (carrier)

### 4.1 Routes

| Method | Path | Permission | Purpose |
|---|---|---|---|
| POST | `/sales/:id/shipments` | `create:Shipment` | Buy the label; `Idempotency-Key` required |
| GET | `/sales/:id/shipments` | `read:Shipment` | All shipments of the order (cancelled ones included) |
| GET | `/shipments/:id` | `read:Shipment` | Shipment + tracking events |
| GET | `/shipments/:id/label?format=thermal_4x6\|letter` | `read:Shipment` | PDF stream (stored copy; other format fetched on demand when the provider supports it) |
| GET | `/shipments/:id/insurance-policy` | `read:Shipment` | Policy PDF stream (Envíos Perros; Skydropx to be confirmed) |
| POST | `/shipments/:id/pickup` | `create:Shipment` | `{date, windowFrom?, windowTo?}` request carrier pickup |
| POST | `/shipments/:id/tracking/refresh` | `read:Shipment` | Pull tracking now (rate-limited per shipment, 1/min) |
| POST | `/shipments/:id/cancel` | `delete:Shipment` | `{reason}`; `Idempotency-Key` required |
| POST | `/shipments/:id/reconcile` | `manage:Shipment` | Resolve a `PURCHASE_UNKNOWN` (§4.3) |

### 4.2 `POST /sales/:id/shipments`

```json
{
  "labelFormat": "thermal_4x6",
  "cartaPorte": { "satProductCode": "10121800", "satUnitCode": "H87", "packageType": "4G" },
  "insurance": { "declaredValueCents": 150000, "commodityId": 1669, "commodityDescription": "Alimento para perro", "beneficiary": "sender" },
  "pickup": { "date": "2026-12-03" },
  "acceptCostCents": null
}
```

- Uses the order's selected option. Preconditions: `CONFIRMED`, `deliveryMethod=CARRIER`, `openDebtCents=0`, no active shipment (`409 SHIPMENT_ALREADY_ACTIVE`), provider connected.
- Carta Porte: defaults from new tenant shipping settings (`defaultSatProductCode`, `defaultSatUnitCode`, `defaultSkydropxPackageType`) on `ShippingOrigin`; the request may override. Skydropx calls them `consignment_note` + `package_type` (its own packaging catalog); Envíos Perros `satProductCode` + `satUnitCode` (optional there). Codes are never guessed: missing and required by the provider → `422 CARTA_PORTE_REQUIRED`.
- Price check: the adapter re-quotes the selected option first. Real cost above the quoted cost by more than 0 → `409 SHIPPING_COST_CHANGED {quotedCostCents, currentCostCents}`; resend with `acceptCostCents = currentCostCents` to buy anyway **[OWNER Q4 tolerance]**. The customer charge does not change; the real cost is recorded.
- Pickup required at purchase (Envíos Perros PaqueteExpress/TresGuerras «Económica con Recolección») → `pickup` mandatory (`422 PICKUP_REQUIRED_AT_PURCHASE`).
- Insurance: Envíos Perros needs a real RFC of the beneficiary (origin RFC when `sender`) → `ShippingOrigin` gains `rfc`, `contactName`, `contactEmail`. Skydropx needs protection enabled in the account.
- Both parties need name, phone and email. Customer without email → **[OWNER Q3]** recommendation: tenant contact email as fallback.

Response `201`: the shipment (§4.4). `202` with `status: "PURCHASE_UNKNOWN"` when the outcome is uncertain. Errors: `422 ORDER_BALANCE_DUE`, `422 PROVIDER_INSUFFICIENT_BALANCE` (Envíos Perros prepaid saldo; Skydropx credits), `422 PROVIDER_VALIDATION {fields}`, `502 PROVIDER_ERROR`, `503 PROVIDER_NOT_CONNECTED`.

### 4.3 Never buy twice

A label costs money and Envíos Perros documents **no** idempotency key on `POST /v3/labels`. Layers:

1. `SaleIdempotency` operation `shipment_purchase` keyed by the client `Idempotency-Key` (replay returns the stored response; in-flight → `409 IDEMPOTENCY_KEY_IN_FLIGHT`).
2. Partial unique index: one shipment per sale with status not in (`CANCELLED`, `FAILED`).
3. The shipment row is committed as `PURCHASING` **before** the provider call; the provider call runs outside any DB transaction.
4. Definite provider rejection (4xx validation/balance) → `FAILED` (the order may buy again). Timeout, 5xx or network error → `PURCHASE_UNKNOWN`: **never retried automatically**. The partial unique index blocks a new purchase until reconciled.
5. Reconcile: Skydropx `GET /shipments` filtered by our reference/ids; Envíos Perros label listing by date + destination **(to be confirmed: whether it lists labels with a reference field)**. Found → `PURCHASED`; confirmed absent → `FAILED`; unknown → stays and a manager uses `POST /shipments/:id/reconcile {resolution:'purchased', trackingNumber}` or `{resolution:'not_purchased'}` (audited).

### 4.4 Shipment record

New table `shipments`:

| Field | Notes |
|---|---|
| `id`, `tenantId`, `saleId` | FK tenant-consistent (lesson from the open cross-tenant follow-up) |
| `provider` | `SKYDROPX` \| `ENVIOS_PERROS` |
| `providerShipmentId` | Skydropx shipment id; Envíos Perros uses the tracking number |
| `carrier`, `service`, `trackingNumber`, `trackingUrl` | |
| `status` | `PURCHASING`, `PURCHASED`, `PURCHASE_UNKNOWN`, `FAILED`, `PICKUP_REQUESTED`, `IN_TRANSIT`, `OUT_FOR_DELIVERY`, `DELIVERED`, `EXCEPTION`, `RETURNED`, `CANCEL_REQUESTED`, `CANCELLED` |
| `quotedCostCents`, `costCents`, `insuranceCostCents`, `declaredValueCents`, `policyNumber` | real cost recorded at purchase |
| `labelFormat`, `labelStorageKey`, `policyStorageKey` | private Spaces objects, streamed by the backend |
| `cartaPorte` JSON, `package` JSON | as sent |
| `pickupStatus`, `pickupDate`, `pickupRef` | |
| `refundStatus` (`NONE`/`PENDING`/`REFUNDED`/`REJECTED`), `refundedCents` | provider refund to our balance |
| `createdByUserId`, `cancelledByUserId`, `cancelReason`, timestamps | |

`shipment_tracking_events`: `shipmentId`, `occurredAt`, `status` (normalized), `rawStatus`, `description`, `location`, `source` (`WEBHOOK`\|`POLL`), unique `(shipmentId, dedupeHash)`.

Shipment response (also embedded as `activeShipment` in `GET /sales/:id`):

```json
{
  "id": "…", "saleId": "…", "provider": "SKYDROPX", "carrier": "FedEx", "service": "Express",
  "trackingNumber": "1234567890", "trackingUrl": "https://…",
  "status": "IN_TRANSIT", "labelFormat": "thermal_4x6", "labelAvailable": true,
  "costCents": 15800, "insurance": { "declaredValueCents": 150000, "costCents": 2500, "policyAvailable": false },
  "pickup": { "status": "REQUESTED", "date": "2026-12-03" },
  "refund": null,
  "lastEvent": { "status": "IN_TRANSIT", "description": "…", "occurredAt": "…" },
  "createdAt": "…"
}
```

### 4.5 Cancel (D3)

`POST /shipments/:id/cancel {reason}`:

- Allowed while the provider allows it (before pickup/in transit; Skydropx needs cancellations enabled for the account). Provider refund goes to **our provider balance** (Skydropx credits, Envíos Perros saldo); `refundStatus` tracks it.
- The order stays CONFIRMED and PENDING: the cashier can buy a new label (new selection/quote if expired), switch method, or cancel the sale with the existing sale cancel flow.
- Sale cancel with an active shipment → `409 SHIPMENT_ACTIVE` (cancel the label first). Refunding the customer stays in the existing refund flows.

### 4.6 Pickup

`POST /shipments/:id/pickup {date, windowFrom?, windowTo?}`. Envíos Perros rules (docs): from the day after the label, at most 4 days after, Mon–Fri 11:00–19:00 windows, Estafeta has none → `422 PICKUP_NOT_AVAILABLE` / `422 PICKUP_DATE_OUT_OF_RANGE`. Skydropx `POST /pickups` with the shipment and origin address.

## 5. Tracking

### 5.1 Sale status mapping

| Shipment status | Sale `deliveryStatus` |
|---|---|
| PURCHASING … PICKUP_REQUESTED | PENDING |
| IN_TRANSIT, OUT_FOR_DELIVERY, EXCEPTION | SHIPPED (also fills `carrierName`, `trackingRef`, `estimatedDeliveryAt`) |
| DELIVERED | DELIVERED |
| RETURNED, CANCELLED | PENDING |

- `eligible-sales` for own routes **must exclude** `deliveryMethod=CARRIER` (today it takes any PENDING/SHIPPED sale with an address).
- The bot `PATCH …/delivery` stays ONLINE-only; nothing new reaches bot payloads.

### 5.2 Sources

- **Skydropx webhook** `POST /webhooks/skydropx` (public, no JWT): HMAC signature with `SKYDROPX_WEBHOOK_SECRET` over the raw body (`timingSafeEqual`), raw-body parser only on that route (`src/main.ts:69-89`). Unknown shipment → 200 and ignored; events deduplicated. Skydropx retries twice at 5 min and keeps no history, so polling stays as backup. Activation: ask hola@skydropx.com, then create the webhook in their panel.
- **Polling** (both providers, Envíos Perros has no webhooks): `@Interval`/Inngest cron every 2 h for non-terminal shipments, spaced to respect limits (Skydropx 2 req/s shared with quotes; Envíos Perros 500/min). Plus on-demand refresh.

## 6. Data changes (additive)

- `sales`: `deliveryMethod` enum nullable, `pickupBy` date nullable, `selectedShippingOptionId` text nullable, `shippingChargeComputedCents` int nullable.
- `shipping_quotes`: `source`, `saleId` nullable, `options` JSON, phone columns nullable + CHECK (§2.3).
- `shipping_origins`: `rfc`, `contactName`, `contactEmail`, `defaultSatProductCode`, `defaultSatUnitCode`, `defaultSkydropxPackageType` (all nullable; shown in the shipping settings screen).
- New: `shipments`, `shipment_tracking_events`, `sale_shipping_charge_adjustments`.
- Permissions (registry, seeded on boot): `Shipment` read/create/delete/manage, `ShippingCharge` update. Seed: Manager all; Cashier `read`+`create` Shipment.
- Port: `ShippingCarrier.quote()` unchanged (bot engine). New port `ShippingLabelProvider` per provider: `quoteAll`, `purchase`, `findPurchase` (reconcile), `downloadLabel`, `track`, `cancel`, `requestPickup`, `downloadPolicy?`, `balance?`, plus capability flags. Envíos Perros also implements `ShippingCarrier` so the bot's cheapest includes it **[OWNER Q7]**.

### 6.1 Environment

| Variable | Required | Notes |
|---|---|---|
| `SKYDROPX_CLIENT_ID`, `SKYDROPX_CLIENT_SECRET` | yes, both | existing |
| `SKYDROPX_BASE_URL` | no | existing; default `https://api-pro.skydropx.com`; sandbox host copied from the Skydropx «Sandbox» tab |
| `SKYDROPX_WEBHOOK_SECRET` | no | new; without it the webhook route answers 404 and tracking is poll-only |
| `ENVIOS_PERROS_API_TOKEN` | yes for that provider | new |
| `ENVIOS_PERROS_BASE_URL` | no | new; default `https://app.enviosperros.com/api`; staging `https://staging-app.enviosperros.com/api`; no `/v3` suffix |

## 7. Contracts others consume

- **Chatbot**: no change in v1. `POST /chatbot-api/shipping/quotes`, checkouts, `BotSaleResponse`, order history and pickup feed keep their exact shapes. Only possible effect: if Q7 = yes, the bot's cheapest may come from Envíos Perros (`option.carrier` value changes, shape does not). A later slice «¿dónde está mi pedido?» exposes tracking to the bot, coordinated first (bot validates strictly; deploy bot before backend).
- **POS**: all new fields on `GET /sales/:id` / list are additive (`deliveryMethod`, `pickupBy`, `shippingSelection`, `activeShipment`, `shippingChargeAdjustment`). New list filters `deliveryMethod`, `shipmentStatus`, `pickupOverdue`.

## 8. Open questions

| # | For | Question | Recommendation |
|---|---|---|---|
| Q1 | OWNER | Carrier allowed in FREE/SURCHARGE/DENIED zones? | **Owner**: carrier also in FREE and SURCHARGE (cashier sees own route + carrier); DENIED → carrier and store pickup only |
| Q2 | OWNER | Store pickup expiry: auto-cancel or just a list of overdue orders? | **Owner**: no auto-cancel; `pickupBy` informational with overdue filter; a person decides |
| Q3 | OWNER | Customer without email: which email goes on the label? | **Owner**: store email. Source: `ShippingOrigin.contactEmail` (§11.2) |
| Q4 | OWNER | Max adjustment / cost-change tolerance | **Owner**: always warn and confirm a cost increase, no automatic tolerance; the store absorbs the difference. Adjustment: no cap, permission + reason |
| Q5 | OWNER | Insurance: charged to the customer (added to shipping charge) or absorbed? | **Owner**: cashier decides per order (switch «cobrar seguro al cliente»); charged → added to the shipping charge, else recorded as internal cost |
| Q6 | OWNER | Credit on SURCHARGE zones (still «POR CONFIRMAR») | **Owner (provisional)**: same single configurable rule as the bot, currently «both» (SURCHARGE and carrier); re-confirm before production |
| Q7 | OWNER | Bot cheapest includes Envíos Perros? | **Owner**: yes, «se usa la que sea mas barata, punto»; no bot shape change |
| Q8 | OWNER | Who may override package dimensions? | **Owner**: manager only (`update:ShippingCharge`), audited with reason |
| Q9 | FRONTEND | Label format default per tenant or per purchase? | **Resolved**: per purchase (`labelFormat` in the body); the POS remembers the last choice per branch locally; no tenant default in v1 |

## 9. Delivery plan (after approval)

Large feature, ODD-tracked, reviewable slices: (1) schema + permissions + provider config/status + Envíos Perros quote adapter; (2) POS quote/selection/adjustment; (3) order charge + store pickup handover + eligible-sales exclusion; (4) shipment purchase + label storage + idempotency/reconcile; (5) tracking (webhook + polling); (6) cancel, pickup, insurance; (7) frontend handoff. Sandbox/staging credentials are needed from slice 1 to confirm provider shapes; without them adapters are built against the docs and verified with fakes only.

## 10. Frontend review (v0.1, 2026-12-01)

### 10.1 C1 Provider status

`GET /shipping/providers` (`read:Shipment`) never quotes; it reads env and, only with `?withBalance=true`, asks each connected provider for its balance (timeout 5 s, failure → `balance: null` + `balanceError`).

```json
{
  "providers": [
    {
      "provider": "ENVIOS_PERROS",
      "status": "connected",
      "environment": "staging",
      "capabilities": { "quote": true, "label": true, "track": true, "cancel": true, "pickup": true, "insurance": true, "webhooks": false },
      "webhookConfigured": false,
      "balance": { "amountCents": 125000, "currency": "MXN" },
      "balanceError": null
    },
    {
      "provider": "SKYDROPX",
      "status": "not_configured",
      "environment": null,
      "capabilities": { "quote": true, "label": true, "track": true, "cancel": true, "pickup": true, "insurance": true, "webhooks": true },
      "webhookConfigured": false,
      "balance": null,
      "balanceError": null
    }
  ]
}
```

- `status`: `connected` (credentials present) | `not_configured` (missing). v1 does not probe credentials on read; a bad credential shows up as `PROVIDER_AUTH_FAILED` when used.
- `environment`: `staging` | `production` | `custom` (derived from the base URL: Envíos Perros `staging-app.` / `app.`; Skydropx sandbox host / `api-pro.`), `null` when not configured.
- Balance: Envíos Perros balance endpoint; Skydropx credits endpoint **to be confirmed** (if the PRO API has none, `balance: null` without error).

### 10.2 C2 Colonias

`GET /shipping/locations?zipCode=44630` (`read:Shipment`):

```json
{ "zipCode": "44630", "state": "Jalisco", "municipality": "Guadalajara", "neighborhoods": ["Providencia 1a Secc", "Providencia 2a Secc"], "source": "ENVIOS_PERROS" }
```

- Source: Envíos Perros `GET /v3/locations` (the spelling that matters for its labels). Envíos Perros not connected → `503 LOCATIONS_UNAVAILABLE`. Invalid CP → `400 ZIP_CODE_INVALID`; unknown CP → `200` with `neighborhoods: []`.
- Mismatch at quote time: the quote does **not** fail as a whole. Envíos Perros goes to `unavailableProviders` with `{ "provider": "ENVIOS_PERROS", "reason": "NEIGHBORHOOD_NOT_RECOGNIZED", "neighborhood": "Providencia", "suggestions": ["Providencia 1a Secc", "Providencia 2a Secc"] }`; Skydropx still quotes. The POS asks to correct the address (existing address endpoints) and re-quotes. Matching is accent- and case-insensitive with exact text otherwise; no fuzzy auto-pick.

### 10.3 C3 Orders view

Extends `GET /sales` (`read:Sale`), no new endpoint:

| Query | Values |
|---|---|
| `deliveryMethod` | `CARRIER`, `OWN_ROUTE`, `STORE_PICKUP`, `ANY` (= orders only, `deliveryMethod IS NOT NULL`); repeatable |
| `shipmentStatus` | `NONE` (carrier order without an active shipment), `PURCHASING`, `PURCHASE_UNKNOWN`, `ACTIVE` (PURCHASED…OUT_FOR_DELIVERY, EXCEPTION), `DELIVERED`, `CANCELLED` (last shipment cancelled, none active); repeatable |
| `pickupOverdue` | `true` → STORE_PICKUP, PENDING, `pickupBy` < today (tenant timezone) |
| `deliveryStatus` | existing |

New row field `order` (null for non-orders):

```json
{
  "order": {
    "deliveryMethod": "CARRIER",
    "pickupBy": null,
    "openDebtCents": 0,
    "shipment": {
      "id": "…", "status": "IN_TRANSIT", "provider": "SKYDROPX", "carrier": "FedEx",
      "trackingNumber": "1234567890",
      "lastEvent": { "status": "IN_TRANSIT", "description": "…", "occurredAt": "…" }
    },
    "actions": ["reprint_label", "cancel_shipment", "request_pickup", "refresh_tracking"]
  }
}
```

`actions` is computed by the backend from state **and** the caller's permissions (`buy_label`, `reprint_label`, `cancel_shipment`, `request_pickup`, `refresh_tracking`, `reconcile`, `handover`, `collect_balance`), so the POS does not re-implement the rules.

### 10.4 C4 Sale detail

`GET /sales/:id` gains `order` (null for non-orders):

```json
{
  "order": {
    "deliveryMethod": "CARRIER",
    "pickupBy": null,
    "shipping": {
      "quoteId": "…", "quoteExpiresAt": "…", "selectedOptionId": "opt_1",
      "provider": "ENVIOS_PERROS", "carrier": "Estafeta", "service": "Económica", "etaDays": 3,
      "costCents": 15000, "creditCents": 12000, "insuranceCostCents": 2500,
      "computedChargeCents": 5500, "chargeCents": 4000,
      "adjustments": [ { "previousCents": 5500, "newCents": 4000, "reason": "Cliente frecuente", "userId": "…", "userName": "…", "createdAt": "…" } ]
    },
    "shipments": [
      {
        "…": "shipment response of §4.4",
        "labelUrl": "/shipments/…/label",
        "insurancePolicyUrl": null,
        "events": [ { "status": "PURCHASED", "description": "Guía generada", "location": null, "occurredAt": "…", "source": "POLL" } ]
      }
    ],
    "actions": ["buy_label"]
  }
}
```

- URLs are backend-relative and need the JWT (files streamed, as receipts). The POS fetches them as blobs to print.
- `shipments` newest first, events newest first, capped at 50 per shipment (`GET /shipments/:id` returns all).

### 10.5 C5 Error catalog

All errors use the existing envelope `{ statusCode, error, message, code, details? }`; `details` below is the extra machine data.

| Endpoint | HTTP | `code` | `details` |
|---|---|---|---|
| any sale route | 404 | `SALE_NOT_FOUND` | — |
| fulfillment / quote / selection / charge-adjust | 409 | `SALE_NOT_DRAFT` | `{ status }` |
| `PUT /sales/:id/fulfillment` | 422 | `CUSTOMER_REQUIRED_FOR_ORDER` | — |
| 〃 | 422 | `SHIPPING_ADDRESS_REQUIRED` | — (CARRIER/OWN_ROUTE, customer has no default address and none sent) |
| 〃 | 404 | `CUSTOMER_ADDRESS_NOT_FOUND` | — |
| 〃 | 422 | `DELIVERY_METHOD_NOT_ALLOWED` | `{ method, zoneStatus }` |
| `POST /sales/:id/shipping-quotes` | 422 | `FULFILLMENT_REQUIRED` | — |
| 〃 | 422 | `SHIPPING_ADDRESS_INCOMPLETE` | `{ missing: ["zipCode","neighborhood",…] }` |
| 〃 | 422 | `PACKAGING_DATA_MISSING` | `{ items: [ { productId, variantId, name, missing: ["weight","length",…] } ] }` (C8) |
| 〃 | 422 | `NO_SHIPPING_BOX_FITS` | `{ package: { weightGrams, volumeCm3, maxItemCm } }` |
| 〃 | 422 | `SHIPPING_ORIGIN_NOT_CONFIGURED` | — |
| 〃 | 422 | `DELIVERY_ZONE_DENIED` | `{ zipCode }` |
| 〃 | 503 | `SHIPPING_QUOTE_UNAVAILABLE` | `{ unavailableProviders: [...] }` |
| selection / charge | 404 | `SHIPPING_QUOTE_NOT_FOUND` | — |
| 〃 | 409 | `SHIPPING_QUOTE_EXPIRED` | `{ expiredAt }` |
| 〃 | 409 | `SHIPPING_QUOTE_STALE` | `{ changed: ["LINES"\|"DESTINATION"\|"PACKAGE"\|"DECLARED_VALUE"] }` |
| selection | 422 | `SHIPPING_OPTION_NOT_FOUND` | — |
| `PUT /sales/:id/shipping-charge` | 403 | `FORBIDDEN` | — (no `update:ShippingCharge`) |
| 〃 | 422 | `SHIPPING_CHARGE_INVALID` | `{ min: 0 }` |
| 〃 | 422 | `ADJUSTMENT_REASON_REQUIRED` | `{ minLength: 3, maxLength: 200 }` |
| 〃 | 422 | `SHIPPING_SELECTION_REQUIRED` | — |
| `POST /sales/:id/charge` (order) | 422 | `SHIPPING_SELECTION_REQUIRED` | — |
| 〃 | 422 | `DELIVERY_FLAG_CONFLICT` | — |
| 〃 | — | existing charge codes unchanged | — |
| `POST /sales/:id/handover` | 422 | `HANDOVER_NOT_ALLOWED` | `{ deliveryMethod, deliveryStatus }` |
| 〃 | 422 | `ORDER_BALANCE_DUE` | `{ openDebtCents }` |
| 〃 | — | payment codes of `POST /sales/:id/payments` | — |
| `POST /sales/:id/shipments` | 400 | `IDEMPOTENCY_KEY_REQUIRED` | — |
| 〃 | 409 | `IDEMPOTENCY_KEY_CONFLICT` / `IDEMPOTENCY_KEY_IN_FLIGHT` | — |
| 〃 | 422 | `ORDER_NOT_CARRIER` | `{ deliveryMethod }` |
| 〃 | 409 | `SALE_NOT_CONFIRMED` | `{ status }` |
| 〃 | 422 | `ORDER_BALANCE_DUE` | `{ openDebtCents }` |
| 〃 | 409 | `SHIPMENT_ALREADY_ACTIVE` | `{ shipmentId, status }` (includes PURCHASING and PURCHASE_UNKNOWN) |
| 〃 | 409 | `SHIPPING_COST_CHANGED` | `{ quotedCostCents, currentCostCents }` |
| 〃 | 409 | `SHIPPING_OPTION_UNAVAILABLE` | — (service no longer offered; re-quote) |
| 〃 | 422 | `CARTA_PORTE_REQUIRED` | `{ missing: ["satProductCode"\|"packageType"] }` |
| 〃 | 422 | `PICKUP_REQUIRED_AT_PURCHASE` | `{ earliestDate, latestDate, windows }` |
| 〃 | 422 | `INSURANCE_NOT_AVAILABLE` | `{ provider }` |
| 〃 | 422 | `INSURANCE_RFC_REQUIRED` | `{ beneficiary }` |
| 〃 | 422 | `CONTACT_EMAIL_REQUIRED` | `{ party: "sender"\|"recipient" }` (until Q3) |
| 〃 | 422 | `PROVIDER_INSUFFICIENT_BALANCE` | `{ provider, requiredCents?, availableCents? }` |
| 〃 | 422 | `PROVIDER_VALIDATION` | `{ provider, fields: { "destination.name": ["…"] }, message }` (provider text, Spanish from Envíos Perros) |
| 〃 | 502 | `PROVIDER_ERROR` | `{ provider }` (definite failure, nothing bought) |
| 〃 | 503 | `PROVIDER_NOT_CONNECTED` / `PROVIDER_AUTH_FAILED` | `{ provider }` |
| 〃 | 202 | (not an error) `status: "PURCHASE_UNKNOWN"` | body = shipment; POS text suggestion: «No pudimos confirmar si la guía se generó. No la vuelvas a generar: la estamos verificando.» |
| `POST /shipments/:id/pickup` | 422 | `PICKUP_NOT_AVAILABLE` | `{ carrier, service }` |
| 〃 | 422 | `PICKUP_DATE_OUT_OF_RANGE` | `{ earliestDate, latestDate, windows }` |
| 〃 | 409 | `PICKUP_ALREADY_REQUESTED` | `{ pickupDate }` |
| 〃 | 409 | `SHIPMENT_NOT_ACTIVE` | `{ status }` |
| `POST /shipments/:id/cancel` | 409 | `SHIPMENT_NOT_CANCELLABLE` | `{ status, reason: "IN_TRANSIT"\|"PROVIDER_REFUSED"\|"CANCELLATIONS_DISABLED" }` |
| 〃 | 422 | `CANCEL_REASON_REQUIRED` | — |
| `POST /shipments/:id/tracking/refresh` | 429 | `TRACKING_REFRESH_TOO_SOON` | header `Retry-After` |
| `POST /shipments/:id/reconcile` | 409 | `SHIPMENT_NOT_UNKNOWN` | `{ status }` |
| sale cancel (existing route) | 409 | `SHIPMENT_ACTIVE` | `{ shipmentId }` |
| label / policy download | 404 | `LABEL_NOT_AVAILABLE` / `POLICY_NOT_AVAILABLE` | — |
| `GET /shipping/locations` | 400 / 503 | `ZIP_CODE_INVALID` / `LOCATIONS_UNAVAILABLE` | — |

### 10.6 C6 Pickup info per option

Each quote option's `pickup` becomes:

```json
{
  "available": true,
  "requiredAtPurchase": false,
  "earliestDate": "2026-12-02",
  "latestDate": "2026-12-05",
  "weekdaysOnly": true,
  "windows": [ { "from": "11:00", "to": "19:00" } ]
}
```

Envíos Perros from its documented rules (from the day after the label, at most 4 days later, Mon–Fri 11:00–19:00; Estafeta none; PaqueteExpress/TresGuerras «Económica con Recolección» `requiredAtPurchase: true`). Skydropx: `available` from the rate/carrier; dates/windows `null` until confirmed in sandbox. The shipment response repeats the same object under `pickup.rules` (dates recomputed from the label date).

### 10.7 C7 Permissions (exact CASL names)

| Permission | Covers | Default roles |
|---|---|---|
| `read:Shipment` | providers status, locations, commodities, shipment reads, label/policy download, tracking refresh | Manager, Cashier |
| `create:Shipment` | buy label, request pickup | Manager, Cashier |
| `delete:Shipment` | cancel label (CASL has no `cancel` action; the registry uses `create/read/update/delete/manage/validate`) | Manager |
| `manage:Shipment` | reconcile `PURCHASE_UNKNOWN` (implies the others) | Manager |
| `update:ShippingCharge` | adjust shipping charge, package dimension override (Q8) | Manager |

Quote, fulfillment, selection, charge and handover reuse `update:Sale`; the orders list uses `read:Sale`. Admin keeps everything through its existing full grant. Seeded on boot (no migration).

### 10.8 C8 Package

Already in §2.2: the quote returns `package` `{ boxId, boxName, lengthCm, widthCm, heightCm, weightGrams, source: "BOX"\|"OVERRIDE" }` (adds `boxName`), and `PACKAGING_DATA_MISSING` lists every item without data (§10.5) so the POS can say «faltan medidas en X».

## 11. v1 decisions and implementation plan (2026-12-01)

### 11.1 Rules fixed by the owner answers

- **Zones (Q1)**: FREE and SURCHARGE → OWN_ROUTE + CARRIER; CARRIER_ONLY → CARRIER; DENIED → CARRIER (own route not offered); missing/inactive zone → CARRIER (own route `ZONE_PENDING`). STORE_PICKUP always. `DELIVERY_ZONE_DENIED` is therefore only returned for `PUT /sales/:id/fulfillment {method:'OWN_ROUTE'}` in a DENIED zone (as `DELIVERY_METHOD_NOT_ALLOWED {method, zoneStatus}`); the quote never fails for DENIED.
- **Store pickup (Q2)**: as §3.4, no sweep, no auto-cancel.
- **Cost increase (Q4)**: any `currentCostCents > quotedCostCents` → `409 SHIPPING_COST_CHANGED`; resend with `acceptCostCents`. A decrease buys without asking. The customer charge never changes; `shipments.costCents` records the real cost.
- **Credit (Q6)**: POS calls the same `computeShippingCredit` with the same config as the bot (provisional «both»); no POS-specific flag.
- **Bot (Q7)**: Envíos Perros joins `SHIPPING_CARRIERS` once connected; the bot keeps «cheapest», same response shape. Only `option.carrier`/`service` values may differ.
- **Dimensions override (Q8)**: `packageOverride` in the quote needs `update:ShippingCharge` **and** `packageOverrideReason` (3–200 chars); audited in `sale_shipping_charge_adjustments` with `kind: 'PACKAGE_OVERRIDE'` (the table gains `kind`: `CHARGE` \| `PACKAGE_OVERRIDE`, and nullable cents).

### 11.2 Store email (Q3)

- Source: `ShippingOrigin.contactEmail` (new column, one origin per tenant, same record that already holds the origin address and phone). No env var: it is business data editable by a manager.
- Screen: **yes**, the existing shipping origin settings screen (`/tenants/:tenantId/shipping-origin`, `update:ShippingSettings`) gains `contactName`, `contactEmail`, `rfc`, `defaultSatProductCode`, `defaultSatUnitCode`, `defaultSkydropxPackageType` (all optional at save time).
- Use: sender email always; recipient email = customer email, else `contactEmail`. Neither present → `422 CONTACT_EMAIL_REQUIRED {party}` at purchase (and `GET /shipping/providers` adds `warnings: ["ORIGIN_CONTACT_EMAIL_MISSING"]` so settings can show it early).

### 11.3 Insurance charged or absorbed (Q5)

- Quote: `declaredValueCents` (optional) → each option returns `insuranceCostCents` (null when the provider/service cannot insure).
- Selection: `PUT /sales/:id/shipping-selection { quoteId, optionId, insurance: { enabled: true, chargeToCustomer: true } }`. `enabled` requires a quote with `declaredValueCents` (`422 DECLARED_VALUE_REQUIRED`) and an option with `insuranceCostCents` (`422 INSURANCE_NOT_AVAILABLE`).
- `chargeToCustomer: true` → `shippingChargeCents = customerChargeCents + insuranceCostCents`; `false` → insurance is recorded as internal cost only (`shipments.insuranceCostCents`, `order.shipping.insuranceChargedToCustomer: false`).
- Purchase (`POST /sales/:id/shipments`) takes insurance from the selection; its `insurance` body keeps only provider data (`commodityId`, `commodityDescription`, `beneficiary`, Envíos Perros) and cannot change the declared value.
- The charge adjustment (§2.5) applies on top of the final amount.

### 11.4 Slices and delivery order

Each slice is merged to local `main`, deployed to dev :3003 and announced to the frontend with its handoff section. Envíos Perros goes first (it has staging with test balance); Skydropx joins as soon as the owner loads sandbox credentials. Without credentials an adapter is built against the docs and tested with fakes only, and that is stated in the handoff.

| # | Slice | Endpoints the POS can use after it | Depends on |
|---|---|---|---|
| 1 | Schema + permissions + provider config/status + Envíos Perros client (auth, locations, balance) + origin settings fields | `GET /shipping/providers`, `GET /shipping/locations`, origin settings fields (contactEmail, rfc, Carta Porte defaults) | `ENVIOS_PERROS_API_TOKEN` (staging) to verify live |
| 2 | Fulfillment + POS quote (both providers, all options, own route, credit, package, pickup rules) + selection (insurance switch) + charge/dimension adjustments | `PUT/DELETE /sales/:id/fulfillment`, `POST /sales/:id/shipping-quotes`, `PUT /sales/:id/shipping-selection`, `PUT /sales/:id/shipping-charge`, `GET /shipping/insurance/commodities` | 1 |
| 3 | Order charge + store pickup handover + `order` block on detail/list + filters + own-route eligibility excludes CARRIER | `POST /sales/:id/charge` (order), `POST /sales/:id/handover`, `GET /sales` filters, `GET /sales/:id` `order` | 2 |
| 4 | Label purchase (idempotency, PURCHASING/UNKNOWN, reconcile) + label/policy storage and download | `POST /sales/:id/shipments`, `GET /sales/:id/shipments`, `GET /shipments/:id`, label/policy downloads, `POST /shipments/:id/reconcile` | 3; staging balance |
| 5 | Tracking: polling for both + Skydropx HMAC webhook + sale status mapping | `POST /shipments/:id/tracking/refresh`; events in reads | 4; `SKYDROPX_WEBHOOK_SECRET` for the webhook |
| 6 | Cancel with provider refund + pickup request + sale-cancel guard + Envíos Perros in the bot cheapest | `POST /shipments/:id/cancel`, `POST /shipments/:id/pickup` | 4 |
| 7 | Frontend handoff doc (complete) + chatbot note (Q7 values) | — | 1–6 |

The POS can start on slice 1–2 screens (settings badge, colonias, «Pasar a pedido» modal) while 3–6 are built; every slice is additive, so nothing it ships breaks the current POS or the bot.

### 11.5 Still open (not blocking slice 1)

- Skydropx: sandbox host, credits endpoint, pickup windows, policy PDF, label formats, reconcile filter — confirmed with sandbox credentials.
- Envíos Perros: whether labels can be listed by reference/date for reconcile (otherwise manual reconcile only).
- Q6 credit rule: owner to re-confirm before production (configurable, no code change).

### 11.6 Production-money guard (frontend request 2026-12-01, slice 4)

The dev `.env` points Skydropx at the production account (`pro.skydropx.com`, real money). Sandbox is a separate domain and account (`sb-pro.skydropx.com`, own credentials).

- **Money-spending calls** (label purchase, pickup request, insurance/protection, and any future paid call) are refused unless the provider environment is non-production **or** the process runs in production (`NODE_ENV=production`) **or** the explicit flag `SHIPPING_ALLOW_PRODUCTION_PURCHASES=true` is set.
  - Skydropx is non-production only when the base URL host is the sandbox host (`sb-pro.skydropx.com`); Envíos Perros only when it is `staging-app.enviosperros.com`. Any other host (production or custom) counts as production.
  - Refusal: `403 PRODUCTION_PURCHASE_BLOCKED { provider, environment }`, raised **before** the shipment row is written and before any provider call; logged without secrets.
  - Checked in the provider adapter layer (single choke point), not only in controllers, so jobs and reconcile cannot bypass it.
- **Quotes and reads against production from dev** (quote, balance, locations, tracking) are allowed only with `SHIPPING_ALLOW_PRODUCTION_READS=true`; by default a non-production process with a production base URL reports the provider as `status: "connected"`, `environment: "production"`, plus `warnings: ["PRODUCTION_PROVIDER_IN_NON_PRODUCTION"]`, and quote/balance calls to it are skipped (`unavailableProviders` reason `PRODUCTION_BLOCKED_IN_NON_PRODUCTION`, `balanceError: "PRODUCTION_BLOCKED_IN_NON_PRODUCTION"`). The owner authorizes reads explicitly.
- Delivery: the read guard ships with slice 2 (first provider quote from the POS) and is back-ported to the slice-1 balance call; the purchase guard ships with slice 4 and also covers slice 6 (pickup, insurance). Both flags documented in §6.1 and the production checklist.

### 11.7 Re-selection on a confirmed order (owner 2026-12-02)

Owner: «Re-cotizar y elegir otra tarifa sin cambiar el cobro». `POST /sales/:id/shipping-quotes` and `PUT /sales/:id/shipping-selection` also accept a CONFIRMED CARRIER order without an active shipment (`update:Sale` + `create:Shipment`): destination fixed to the charge-time snapshot, `shippingChargeCents`/totals never change, `reason` required, audited as `OPTION_CHANGE`; the purchase cost check compares against the original quoted cost. New codes: `DELIVERY_METHOD_LOCKED`, `INSURANCE_CHARGE_LOCKED`, `SHIPPING_SELECTION_CHANGED`. Label downloads from provider URLs go through an https host allowlist (`SKYDROPX_LABEL_HOSTS`), private-address refusal, manual redirects and a 10 MB cap. Details: handoff 37.

### 11.8 Tracking additions (slice 5)

New codes: `409 SHIPMENT_NOT_TRACKABLE`, `503 TRACKING_UNAVAILABLE {reason}` (e.g. `PRODUCTION_BLOCKED_IN_NON_PRODUCTION`). Webhook `POST /webhooks/skydropx`: HMAC-SHA512 of the raw body, header `Authorization: HMAC <hex>` by default (`SKYDROPX_WEBHOOK_HEADER` to rename), 404 without `SKYDROPX_WEBHOOK_SECRET`; to confirm when the webhook is created in the Skydropx panel. One `lastTrackedAt` serves the 2 h poll lease and the 1/min refresh limit. No new sale delivery events are emitted (none existed to reuse). Details: handoff 38.
