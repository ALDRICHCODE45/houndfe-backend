# Shipping quotes (shipping-zones / T3)

This covers specs **S5–S9** (the Skydropx adapter, task T6, is §6.1) of `odd/tasks/shipping-zones.md`. Design: `docs/shipping-and-delivery-zones-proposal.md` §4, §5, §9–§11. It builds on zones (`docs/delivery-zones.md`) and packaging (`docs/shipping-packaging.md`).

The bot asks for a quote, and the backend answers with a persisted quote that expires. Checkouts and sales accept it as `shipping: { quoteId }` (§7, task T7: `docs/chatbot-checkout-shipping.md`).

## 1. Endpoint

`POST /chatbot-api/shipping/quotes`

- **Auth:** a service credential (`Authorization: Bearer svc_…`), the same as other chatbot routes.
- **Scope:** new `shipping:quote`. Credentials need this scope granted.
- **Audit:** every call is written to the bot audit log as action `shipping.quote`, resource type `shipping_quote`.
- **Idempotency:** none. Every successful call creates a new quote.

Request:

```json
{
  "phoneCountryCode": "52",
  "phone": "5512345678",
  "items": [
    { "productId": "6f1c…", "quantity": 2 },
    { "productId": "8a2f…", "variantId": "a91e…", "quantity": 1 }
  ],
  "destination": {
    "zipCode": "64000",
    "state": "Nuevo León",
    "municipality": "Monterrey",
    "neighborhood": "Centro"
  }
}
```

Or with a saved address of that customer:

```json
{ "phoneCountryCode": "52", "phone": "5512345678", "items": [ … ], "destination": { "shippingAddressId": "c41b…" } }
```

| Key                         | Rule                                                                                                                                            |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `phoneCountryCode`, `phone` | Required. Digits only: 1–10 and 1–20 (as in `pricing/evaluate-cart`).                                                                           |
| `items`                     | 1–100 lines. `productId` and `variantId` are UUIDs. `quantity` is an integer from 1 to 10000. Each product/variant may appear in only one line. |
| `destination`               | Exactly one of: `shippingAddressId`, or all four of `zipCode` (5 digits), `state`, `municipality`, `neighborhood` (1–120 characters each).      |

The bot never sends prices, and unknown keys are rejected with `400`.

## 2. Response (`201`)

```json
{
  "quoteId": "shq_Q2x9…43 chars…",
  "expiresAt": "2026-11-05T18:30:00.000Z",
  "zoneStatus": "CARRIER_ONLY",
  "option": {
    "carrier": "Skydropx/Estafeta",
    "service": "standard",
    "etaDays": 3
  },
  "eta": { "days": 3, "reason": null },
  "costCents": 15000,
  "creditCents": 12000,
  "customerChargeCents": 3000,
  "currency": "MXN",
  "review": null,
  "support": {
    "policy": "PER_UNIT",
    "label": "Apoyo de envío de $120 por pieza mayor a $500"
  }
}
```

**Support fields (shipping-support-policy / T4, contract §9.2, §10.3, §11.1 Q8).** `review` and `support` are **always present** in every variant, PENDING and DENIED included: `review` is `null` (the `SHIPPING_CHARGE` review variant comes with T5); `support` is `{ policy, label }` from the winning rule when `creditCents > 0`, else `null`. `freeShippingRemainingCents` (integer > 0) is the only optional key: present only while a `FREE_FROM_TOTAL` rule is not met on a paid, in-scope shipment **and** `support` is `null` or `FREE_OVER_TOTAL`; otherwise omitted. Exact shapes, labels and the rule: `docs/chatbot-handoff/shipping-support-fields.md`.

| `zoneStatus`   | `quoteId` / `expiresAt` | `option`             | Cost                          | `eta.days`                           |
| -------------- | ----------------------- | -------------------- | ----------------------------- | ------------------------------------ |
| `FREE`         | set                     | `null`               | `0`                           | the zone's days                      |
| `SURCHARGE`    | set                     | `null`               | the zone's `surchargeCents`   | the zone's days                      |
| `CARRIER_ONLY` | set                     | the cheapest carrier | carrier total, taxes included | the carrier's ETA                    |
| `DENIED`       | `null`                  | `null`               | all `0`                       | `null` (the bot offers store pickup) |
| `PENDING`      | `null`                  | `null`               | all `0`                       | `null`                               |

Examples:

FREE:

```json
{
  "quoteId": "shq_…",
  "expiresAt": "…",
  "zoneStatus": "FREE",
  "option": null,
  "eta": { "days": 1, "reason": null },
  "costCents": 0,
  "creditCents": 0,
  "customerChargeCents": 0,
  "currency": "MXN",
  "review": null,
  "support": null
}
```

SURCHARGE with one unit above $500:

```json
{
  "quoteId": "shq_…",
  "expiresAt": "…",
  "zoneStatus": "SURCHARGE",
  "option": null,
  "eta": { "days": 2, "reason": null },
  "costCents": 30000,
  "creditCents": 12000,
  "customerChargeCents": 18000,
  "currency": "MXN",
  "review": null,
  "support": {
    "policy": "PER_UNIT",
    "label": "Apoyo de envío de $120 por pieza mayor a $500"
  }
}
```

PENDING (and DENIED, with `"zoneStatus": "DENIED"`):

```json
{
  "quoteId": null,
  "expiresAt": null,
  "zoneStatus": "PENDING",
  "option": null,
  "eta": { "days": null, "reason": null },
  "costCents": 0,
  "creditCents": 0,
  "customerChargeCents": 0,
  "currency": "MXN",
  "review": null,
  "support": null
}
```

How the zone status is decided:

- **PENDING:** the postal code has no zone, or its zone is inactive. The quote does **not** open a DELIVERY_ZONE validation. The bot opens it through `POST /chatbot-api/human-decisions` with `type: "DELIVERY_ZONE"` (`docs/delivery-zones.md` §4.1), because only the bot has the conversation reference and the last customer message time that the intake requires. When the outcome arrives, the bot requotes.
- **DENIED / PENDING:** nothing is repriced, packed, sent to a carrier or stored. Products and the destination are still validated first, so a bad request is a `4xx`.
- **FREE / SURCHARGE:** no packaging data, box or origin is needed, and no carrier is called.

## 3. Rules

### 3.1 Repricing (S7 input)

The cart is repriced with `ChatbotApiService.evaluateCart`, the same bot pricing that sales use. That covers the customer's price list (looked up by phone), tiers and bot-eligible promotions. A phone with no customer is priced as a new customer (PUBLICO list).

### 3.2 Carrier (S6)

Only `CARRIER_ONLY` zones use carriers:

1. One package is built with `buildOrderPackage` (T2).
2. The sucursal shipping origin is read.
3. **Every configured carrier** is asked in parallel. Each call has a timeout (`SHIPPING_CARRIER_TIMEOUT_MS`), and a carrier still running at the timeout is aborted.
4. The cheapest usable `totalCents` wins. Ties go to the shorter ETA (an unknown ETA loses), then to the carrier name, then the service, so the result does not depend on which carrier answers first.

A rate is ignored when:

- `totalCents` is negative or not an integer;
- `etaDays` is negative or not an integer;
- `validUntil` has already passed.

A carrier that fails, times out or returns nothing is skipped. If no carrier is configured or none returns a usable rate, the quote fails with `SHIPPING_QUOTE_UNAVAILABLE`.

**Configured carriers** (`SHIPPING_CARRIERS`, `buildShippingCarriers`): Skydropx when `SKYDROPX_CLIENT_ID` + `SKYDROPX_CLIENT_SECRET` exist (§6.1), **Envíos Perros when `ENVIOS_PERROS_API_TOKEN` exists** (§6.5, pos-orders-shipping T6, owner Q7: «se usa la que sea más barata, punto»), and the dev fake by its explicit rule. The bot keeps the single cheapest of all of them; its response shape is unchanged, only the `option.carrier` / `service` values may now come from Envíos Perros (`EnviosPerros/<paquetería>`).

The carrier port (`src/shipping/quotes/domain/shipping-carrier.port.ts`) is shaped for Skydropx:

- `quote(request, signal)` may take several round trips (create a quotation, poll until it is complete) and must stop when `signal` aborts.
- Each option carries `rateId` (to buy the label later) and `validUntil` (Skydropx: 24 h).

### 3.3 Credit (S7) — the shipping support policy

Since shipping-support-policy / T1 the credit («apoyo de envío») is **policy-driven**: each sucursal has one active, versioned, immutable policy (`shipping_support_policies`, contract `docs/proposals/shipping-support-policy.md`; settings routes and shapes in `docs/frontend-handoff/40-shipping-support-policy-config.md`). The bot quote and the POS quote both call the same pure engine, `computeShippingSupport` (`src/shipping/support/domain/shipping-support.ts`), with the active policy:

- Rule types: `PER_PIECE` (`amountCents` per unit whose net unit price is **strictly** above `minUnitPriceCents` — the former rule), `FREE_FROM_TOTAL` (the whole cost when the merchandise net total ≥ `minOrderTotalCents`), `PERCENT_OF_COST` (`round(cost × percent / 100)`), `FIXED_PER_ORDER`, `NONE`.
- A line's net unit price = repriced line total (`finalPriceCents`, including promotions and the order discount share) ÷ quantity; the engine compares `lineTotal > threshold × quantity` in integers, exactly as before. The merchandise total is the sum of the repriced line totals.
- Several rules → the **largest** wins (`combine: MAX`, owner Q1). Then capped by the cost, then by `maxPerOrderCents` when set.
- Scope: `appliesTo.carrier` (CARRIER_ONLY) and `appliesTo.ownRouteSurcharge` (SURCHARGE). A FREE zone always stays at 0.
- `creditCents` in the response is the support **applied**; `customerChargeCents = costCents − creditCents`, never below 0. Since T4 the bot response also says which rule gave it (`support`, `freeShippingRemainingCents`, §2; contract §9.2, §10.3).
- **Version 1** of each sucursal is seeded lazily on its first read (quote or settings screen) from the former env rule — `SHIPPING_CREDIT_PER_UNIT_CENTS` / `SHIPPING_CREDIT_UNIT_PRICE_THRESHOLD_CENTS` as `PER_PIECE`, carrier always and own-route surcharge per `SHIPPING_CREDIT_APPLIES_TO_SURCHARGE`, no cap, no bot escalation, note «Migrado de la regla fija» — with `INSERT … ON CONFLICT DO NOTHING` (idempotent, race-free; the partial unique index allows one active version per sucursal). With version 1 every quote gives the same `creditCents` / `customerChargeCents` as the former fixed engine (differential test `src/shipping/support/domain/shipping-support-parity.spec.ts`; `computeShippingCredit` survives only as that test's reference).

### 3.3.1 Support report (shipping-support-policy / T3)

`GET /shipping/support-policy/report?from=&to=&groupBy=day|channel|rule` (`read:ShippingSupport`; frontend shapes in `docs/frontend-handoff/40-shipping-support-policy-config.md` §8) reads the support actually granted from the stored quote snapshots. One parameterized, tenant-scoped SQL statement (`src/shipping/support/application/shipping-support-report.service.ts`), grouping in the pure domain (`src/shipping/support/domain/support-report.ts`).

- Range: local `YYYY-MM-DD` dates in `America/Mexico_City` (the analytics sales reports' timezone), half-open `[from, to)`, ≤ 366 days, by `sales.confirmedAt`.
- Orders: `CONFIRMED` sales (cancelled and drafts excluded) with `shippingQuoteRecordId` and a priced cost > 0 (pickups, counter sales and FREE deliveries have nothing to support).
- Money of the option that priced the charge: bot → the `shipping_quotes` row columns; POS → the `options` element whose `optionId` = `sales.selectedShippingOptionId`, or the `ownRoute` block for `own_route`. **The POS row columns (`costCents`, `creditCents`, `supportPolicyVersion`, `supportBreakdown`) are only the headline option and are never used.** After an L18 option change on a confirmed order the report follows the currently selected option.
- `manualAdjustmentCents` = `shippingChargeComputedCents − shippingChargeCents` when a `CHARGE` row exists in `sale_shipping_charge_adjustments` and the two differ (else 0; can be negative); `chargedCents` = option `customerChargeCents − manualAdjustmentCents` (insurance excluded), so `chargedCents = costCents − supportCents − manualAdjustmentCents`.
- Rule groups: the snapshot `winningRule`; `NO_SUPPORT` (snapshot present, support 0); `LEGACY` (no snapshot: priced before migration `20261203100000_shipping_support_policies`); `MANUAL_ADJUSTMENT` overlays the adjusted orders (also counted in their rule group; never summed into the totals).

### 3.4 ETA (S9)

The base is the zone's days (FREE/SURCHARGE) or the carrier's `etaDays` (CARRIER_ONLY).

If any line lacks sellable stock now, the quote returns `eta: { days: null, reason: "STOCK_PENDING" }`. The bot then uses RESTOCK (`restockDays`) and tells the customer `restockDays + base`. `option.etaDays` still shows the carrier's own days.

Sellable stock follows the chatbot catalog/sale rule:

| Line                                              | Sellable quantity                                                                                     |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Product without stock control (`useStock: false`) | Never lacks stock.                                                                                    |
| Variant                                           | The variant's quantity.                                                                               |
| Product without variants                          | Product quantity − units in expired lots (`sumExpiredLotQuantity`, business timezone), never below 0. |

A line lacks stock when it asks for more than that quantity.

### 3.5 Expiry and quote id (S8)

- `expiresAt` = `min(now + SHIPPING_QUOTE_TTL_MINUTES (30), carrier validUntil)`.
- For a carrier quote, `now` (also the stored `createdAt`) is the instant the rate was chosen, and only rates valid **after** that instant are eligible. A rate that would make `expiresAt ≤ createdAt` is skipped like any unusable rate: the next cheapest wins, or `503 SHIPPING_QUOTE_UNAVAILABLE` when none is left. It never reaches the table CHECK as a `500`.
- `quoteId` is `shq_` followed by 32 random bytes in base64url (43 characters). Only its SHA-256 is stored, so the id cannot be guessed or recovered from the database. "Signed" means the server holds the binding: the id is a bearer reference to a server-side record, not a token the client can decode.

## 4. Stored quote

Table `shipping_quotes`, migration `20261106040000_shipping_quotes`. It is tenant-scoped and listed in `TENANT_SCOPED_MODELS`. Rows are insert-only.

| Column                                                        | Content                                                                                                                              |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `tokenHash`                                                   | SHA-256 of `quoteId` (unique).                                                                                                       |
| `customerId`                                                  | The customer matched by phone, or `null` for a new customer.                                                                         |
| `phoneCountryCode`, `phone`                                   | The binding identity. Never returned.                                                                                                |
| `lines`                                                       | `[{ productId, variantId, quantity, finalPriceCents }]`, sorted.                                                                     |
| `destination`                                                 | `{ source: ADDRESS\|INPUT, shippingAddressId, zipCode, state, municipality, neighborhood }`.                                         |
| `zoneType`, `zone`                                            | A zone snapshot `{ zoneId, zipCode, type, surchargeCents, etaDays }` plus the chosen carrier `option` (with `validUntil`).           |
| `carrier`, `service`, `carrierRateId`                         | The chosen carrier rate (CARRIER_ONLY only).                                                                                         |
| `box`                                                         | `{ box, contentWeightG, totalWeightG }` (CARRIER_ONLY only).                                                                         |
| `etaDays`, `etaReason`                                        | The `eta` returned.                                                                                                                  |
| `costCents`, `creditCents`, `customerChargeCents`, `currency` | The money. CHECK: `customerChargeCents = costCents − creditCents`, credit ≤ cost, `currency = 'MXN'`.                                |
| `supportPolicyId`, `supportPolicyVersion`, `supportBreakdown` | shipping-support-policy / T1: the support policy that priced `creditCents` and `{ breakdown: [{type, amountCents, applies}], winningRule, cappedBy, freeShippingRemainingCents }` (POS rows: the headline option; every stored POS option and the own-route block repeat the three keys). `null` on rows written before migration `20261203100000_shipping_support_policies`. |
| `expiresAt`, `createdAt`                                      |                                                                                                                                      |
| `source`                                                      | `BOT` (every row of this route; default for pre-existing rows) or `POS` (§6.4). The bot repository reads and writes `BOT` rows only. |

Migration `20261201200000_pos_orders_quote_selection` (pos-orders-shipping / T2) made `phoneCountryCode`, `phone` and `zoneType` nullable for POS rows and added `source`, `saleId`, `options`, `ownRoute`, `declaredValueCents`, `package`. CHECK `shipping_quotes_source_binding_chk` keeps BOT rows exactly as before: phone, country code and zone type required, no `saleId`. The original shape CHECK (`shipping_quotes_shape_chk`) now applies to BOT rows only; its content is unchanged.

## 5. Errors

Every error uses the envelope `{ "statusCode", "error", "message", …details }`. Messages never include phones or addresses. An unexpected failure is a fixed `500 SHIPPING_QUOTE_FAILED`.

| Status        | `error`                                  | When                                                                                |
| ------------- | ---------------------------------------- | ----------------------------------------------------------------------------------- |
| `400`         | validation (`ValidationPipe`)            | Bad body, unknown keys, missing phone.                                              |
| `400`         | `INVALID_SHIPPING_DESTINATION`           | Not exactly one of `shippingAddressId` / the four fields.                           |
| `400`         | `DUPLICATE_CART_LINE`                    | The same product/variant in two lines.                                              |
| `401` / `403` | —                                        | Bad credential or missing `shipping:quote`.                                         |
| `404`         | `PRODUCT_NOT_FOUND`, `VARIANT_NOT_FOUND` | Unknown, foreign, or a variant of another product.                                  |
| `404`         | `SHIPPING_ADDRESS_NOT_FOUND`             | The address is not a saved address of the customer with that phone.                 |
| `409`         | `CUSTOMER_PHONE_AMBIGUOUS`               | More than one customer has the phone.                                               |
| `409`         | `PRICE_OUT_OF_DATE`                      | A product has no catalog price (from repricing).                                    |
| `422`         | `SHIPPING_ADDRESS_INCOMPLETE`            | The saved address has no 5-digit postal code.                                       |
| `422`         | `PACKAGING_DATA_MISSING`                 | `missing: [{ productId, variantId }]` (CARRIER_ONLY).                               |
| `422`         | `NO_SHIPPING_BOX_FITS`                   | `contentWeightG`, `boxesConsidered` (CARRIER_ONLY).                                 |
| `422`         | `SHIPPING_ORIGIN_NOT_CONFIGURED`         | The sucursal has no shipping origin (CARRIER_ONLY). Checked after packaging.        |
| `503`         | `SHIPPING_QUOTE_UNAVAILABLE`             | `carriersAsked`: no carrier configured, or none answered usably. The bot can retry. |

## 6. Configuration (environment, all optional)

An absent key takes its default. A present but malformed or out-of-range value fails boot (`src/shared/config/env.validation.ts`); it never falls back silently. Flags accept `true`/`false`/`1`/`0`.

| Variable                                     | Default | Meaning                                                                                                                                                 |
| -------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHIPPING_QUOTE_TTL_MINUTES`                 | `30`    | Quote lifetime (1–1440).                                                                                                                                |
| `SHIPPING_CARRIER_TIMEOUT_MS`                | `15000` | Per-carrier timeout of the bot engine (100–120000). The POS quote uses `POS_SHIPPING_PROVIDER_TIMEOUT_MS` instead (§6.3).                               |
| `SHIPPING_CREDIT_PER_UNIT_CENTS`             | `12000` | **Seed of version 1 only** (§3.3): `PER_PIECE` amount per qualifying unit.                                                                              |
| `SHIPPING_CREDIT_UNIT_PRICE_THRESHOLD_CENTS` | `50000` | **Seed of version 1 only**: a unit qualifies when its net price is strictly above this.                                                                 |
| `SHIPPING_CREDIT_APPLIES_TO_SURCHARGE`       | `true`  | **Seed of version 1 only**: `appliesTo.ownRouteSurcharge` of version 1 (owner Q2: configurable, seeded as today).                                       |
| `SHIPPING_FAKE_CARRIER_ENABLED`              | `false` | Registers the fake carrier `Fake/standard`: $99 for the first kg, $20 per extra started kg, 3 days, valid 24 h. **Ignored when `NODE_ENV=production`.** |

The credit is the per-sucursal shipping support policy (§3.3). The `SHIPPING_CREDIT_*` values are read only to seed a sucursal's version 1 on its first read; once a sucursal has a policy they are ignored (changing them later affects only sucursales that never read their policy). They will be removed in a later change.

With no carrier configured (no Skydropx credentials and the fake carrier off), a CARRIER_ONLY zone answers `503 SHIPPING_QUOTE_UNAVAILABLE`.

### 6.1 Skydropx (task T6)

Skydropx API Pro is the first real carrier. Code: `src/shipping/quotes/infrastructure/skydropx/`.

**Environment.** Every key is optional and validated at boot (`src/shared/config/env.validation.ts`). The names are listed in `.env.example`; values go only in the deployment's `.env`.

| Variable                      | Default                        | Meaning                                                                                              |
| ----------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `SKYDROPX_CLIENT_ID`          | —                              | OAuth client id.                                                                                     |
| `SKYDROPX_CLIENT_SECRET`      | —                              | OAuth client secret.                                                                                 |
| `SKYDROPX_BASE_URL`           | `https://api-pro.skydropx.com` | API host. It must be `https`.                                                                        |
| `SKYDROPX_REQUEST_TIMEOUT_MS` | `5000`                         | Limit for every HTTP call: token, quotation, each poll and the `401` retry (500–60000).              |
| `SKYDROPX_POLL_INTERVAL_MS`   | `1000`                         | Wait between polls (500–10000).                                                                      |
| `SKYDROPX_QUOTE_DEADLINE_MS`  | `12000`                        | Limit for one whole quote (1000–120000). The adapter caps it at `SHIPPING_CARRIER_TIMEOUT_MS − 500`. |

- **Registration.** Skydropx is registered only when **both** the client id and the client secret are set. It is registered in every environment, production included. Without them, nothing calls Skydropx.
- **Startup log.** At startup the backend logs `Skydropx carrier registered (<base URL>)`. Credentials and tokens are never logged.
- **Sandbox vs production.** Each environment has its own credentials:
  - **Production:** credentials from `https://pro.skydropx.com/merchant_stores/applications` (Conexiones > API). The API host is the default.
  - **Sandbox:** credentials from `https://sb-pro.skydropx.com/merchant_stores/applications`. Set `SKYDROPX_BASE_URL=https://sb-pro.skydropx.com`. The public docs name only the production API host, so confirm the sandbox API host with the first sandbox call (§6.2).

**Behavior**

1. **Token.** `POST /api/v1/oauth/token` with an `application/x-www-form-urlencoded` body: `client_id`, `client_secret`, `grant_type=client_credentials` (as in the chatbot reference; not yet confirmed against a live Skydropx answer).
   - The token lasts 2 h (`expires_in`). It is reused until 5 minutes before it expires.
   - Requests that arrive at the same time share one token refresh. A failed refresh is not cached.
   - A call answered `401` drops that token, gets a new one and is retried **once**.
2. **Rate limit.** Skydropx allows 2 requests per second. Every call, the token call included, starts at least 500 ms after the previous one. The limit holds within one backend process.
3. **Quotation.** `POST /api/v1/quotations` with:
   - `address_from`: the sucursal shipping origin (T2);
   - `address_to`: the destination;
   - one parcel: the T2 order package.

   Both addresses are country `MX` and need the postal code, state (`area_level1`), municipality (`area_level2`) and colony (`area_level3`). If any is missing, the quote fails without calling Skydropx. Parcel sizes go up to whole centimetres, and the weight is sent in kilograms (gram precision); Skydropx needs at least 1 cm and 1 kg.

4. **Polling.** The adapter calls `GET /api/v1/quotations/:id` every `SKYDROPX_POLL_INTERVAL_MS` until `is_completed` is `true`. Rates from a quotation that is not complete are never used.
5. **Deadline.** If the quotation is not complete within `SKYDROPX_QUOTE_DEADLINE_MS`, Skydropx fails for this quote. Each HTTP call gets the smaller of `SKYDROPX_REQUEST_TIMEOUT_MS` and what is left of that deadline, measured after the rate-limit wait; the `401` retry gets what is left after the token refresh. A call with nothing left is not sent. The token call is shared by concurrent quotes, so it keeps `SKYDROPX_REQUEST_TIMEOUT_MS` alone. The engine then uses the other carriers (§3.2), or answers `503 SHIPPING_QUOTE_UNAVAILABLE` when there are none. With the defaults, a quote ends within 12 s, before the engine's 15 s timeout. If you lower `SHIPPING_CARRIER_TIMEOUT_MS`, the deadline follows it.
6. **Rates.** A rate is used only when all of these hold:
   - `success` is `true`;
   - `error_messages` is empty;
   - `total` is a positive plain decimal (a `0` total is not a price, so it is skipped even though the chatbot reference accepts `≥ 0`);
   - and, depending on `status`:
     - **`status` present:** it is `approved`, `price_found_internal`, `price_found_external` or `coverage_checked`, and the currency, when sent, is MXN;
     - **`status` absent or `null`:** the chatbot reference checks hold instead: `currency_code` is exactly `MXN`; `provider_display_name` and `provider_service_name` are non-empty after trimming and at most 128 characters; `days` is a whole number ≥ 0; `total` is a canonical decimal (no padding or leading zeros, at most 2 decimals).

   Which of the two shapes Skydropx really sends is still to be confirmed in the sandbox (§6.2).

   Each usable rate becomes:

   | Option field | Value                                                |
   | ------------ | ---------------------------------------------------- |
   | `carrier`    | `Skydropx/<provider display name>`                   |
   | `service`    | The provider's service name                          |
   | `totalCents` | `total` (shipping + IVA + service fee)               |
   | `etaDays`    | `days`, or `null` when missing or not a whole number |
   | `rateId`     | The rate `id`                                        |
   | `validUntil` | The quotation request time + 24 h                    |

   `total` is converted to cents from its digits, never through float arithmetic. A third decimal rounds half up. Protection (`total_value_with_protection`) is not included.

7. **Errors.** Error messages hold only the method, path and HTTP status. They never contain response bodies, which can echo addresses back. A Skydropx `429` or `5xx` makes Skydropx fail for this quote; there is no retry inside the engine timeout.

Not included yet: buying the label with `rateId`, pickups, tracking, per-tenant Skydropx accounts, and limiting the quote to selected carriers (`requested_carriers`).

### 6.2 First live quote (operator)

1. Put `SKYDROPX_CLIENT_ID` and `SKYDROPX_CLIENT_SECRET` in the backend `.env`. For the sandbox, also set `SKYDROPX_BASE_URL=https://sb-pro.skydropx.com`.
2. Start the backend. Check that the startup log says `Skydropx carrier registered`.
3. Prepare the sucursal:
   - a shipping origin with postal code, state, municipality and colony;
   - a standard box;
   - packaging data on the products to quote;
   - a `CARRIER_ONLY` zone for the destination postal code.
4. Call `POST /chatbot-api/shipping/quotes` (§1) with a credential that has `shipping:quote`. A `201` with `zoneStatus: "CARRIER_ONLY"` and `option.carrier` starting with `Skydropx/` means the integration works.
5. A `503 SHIPPING_QUOTE_UNAVAILABLE` means no usable rate came back. The backend log gives the reason as `Skydropx quote failed: …` with the HTTP status or the deadline.

### 6.3 POS order providers (pos-orders-shipping / T1)

Provider status and Sepomex locations for POS orders (contract `docs/proposals/pos-orders-shipping-contract.md` §6.1, §10.1, §10.2, §11.2). Code: `src/shipping/providers/`. Credentials live only in the deployment environment (owner D4); the API only says whether each provider is connected.

| Variable                              | Default                                                           | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ENVIOS_PERROS_API_TOKEN`             | —                                                                 | Envíos Perros v3 Bearer token (Integraciones › «Conexión vía API REST»). Each environment (staging / production) has its own token. Without it Envíos Perros is `not_configured`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ENVIOS_PERROS_BASE_URL`              | `https://app.enviosperros.com/api`                                | API root **without** `/v3` (the client appends `/v3/...`; a trailing `/v3` is dropped). Staging: `https://staging-app.enviosperros.com/api`. It must be `https`; otherwise Envíos Perros stays `not_configured` and a warning is logged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ENVIOS_PERROS_LABEL_TIMEOUT_MS`      | `60000`                                                           | Upper bound (ms) of each **money-moving** Envíos Perros call only: label purchase `POST /v3/labels`, cancel `DELETE /v3/labels` and pickup `POST /v3/labels/{tn}/pickup`. Integer 5000–180000; an invalid / out-of-range value falls back to `60000` with a warning (only the key is logged, never the token). Reads (locations, balance, tracking, label / policy download, commodities) keep the fixed 10 s; rates use `ENVIOS_PERROS_QUOTE_TIMEOUT_MS`. Why: live incident 2026-12-02 (Log L37) — `POST /v3/labels` quotes, charges and generates with the carrier in one call; the old 10 s bound cut the first staging purchase into `PURCHASE_UNKNOWN` while Envíos Perros created and charged the label. The purchase / cancel / pickup paths (`src/sales/orders/shipments/**`) add no overall deadline of their own, and `src/main.ts` sets no HTTP server timeout, so this value is the effective bound of the request.                                                                                                                                                                                                                                                                                                             |
| `ENVIOS_PERROS_QUOTE_TIMEOUT_MS`      | `25000`                                                           | Upper bound (ms) of each Envíos Perros `POST /v3/rates` call (POS quote, pre-purchase re-quote and the bot carrier). Integer 5000–60000; an invalid / out-of-range value falls back to `25000` with a warning (only the key is logged). Other reads (locations, balance, tracking, label / policy download, commodities) keep the fixed 10 s. Why: live 2026-12-02 (Log L41) — on the verified staging account `POST /v3/rates` takes ~7.0–7.6 s and sometimes crossed the 10 s bound, so the POS listed `ENVIOS_PERROS` as `PROVIDER_TIMEOUT` (`/v3/locations` takes ~300 ms). In the bot the engine bound `SHIPPING_CARRIER_TIMEOUT_MS` (§6, default 15 s) still cuts and aborts the call first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `POS_SHIPPING_PROVIDER_TIMEOUT_MS`    | `30000`                                                           | Per-provider bound (ms) of the POS quote fan-out (`POST /sales/:id/shipping/quote`, §6.4) and of the re-quote before a label purchase. Integer 5000–90000; an invalid / out-of-range value falls back to `30000` with a warning (only the key is logged). The bot engine does **not** use it (it keeps `SHIPPING_CARRIER_TIMEOUT_MS`). A provider still running at the bound is aborted and listed as `PROVIDER_TIMEOUT`; a client abort (S3b) still cancels every provider call at once. Keep it above `ENVIOS_PERROS_QUOTE_TIMEOUT_MS` and above the effective Skydropx deadline (`min(SKYDROPX_QUOTE_DEADLINE_MS, SHIPPING_CARRIER_TIMEOUT_MS − 500)`), otherwise the POS cuts those providers before their own bound. Worst-case POS quote latency is this value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SKYDROPX_WEBHOOK_SECRET`             | —                                                                 | HMAC secret of the Skydropx tracking webhook `POST /webhooks/skydropx` (T5, setup below). Sets `webhookConfigured: true` in the provider status. Without it the route answers `404` (disabled) and tracking is poll-only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SKYDROPX_WEBHOOK_HEADER`             | `Authorization`                                                   | Header that carries the webhook signature. Skydropx lets the owner rename it in the panel (3–25 characters, no spaces); set the same name here. An invalid value falls back to `Authorization`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SHIPPING_ALLOW_PRODUCTION_READS`     | —                                                                 | Production read guard (contract §11.6). Only the exact value `true` enables it. In a process whose `NODE_ENV` is not `production`, a provider whose base URL is not its staging host is never called for reads (balance, locations, quotes and, since T5, tracking: poller and refresh) unless this is `true`. Set it in dev only when the owner authorizes reading from the production accounts. Never needed in production.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SKYDROPX_LABEL_HOSTS`                | `skydropx.com, *.skydropx.com, *.amazonaws.com, *.cloudfront.net` | Allowlist for downloading the Skydropx `label_url` (T4 verify D1). Comma-separated exact hostnames or `*.suffix` patterns (subdomains only); entries with a scheme, spaces, a bare `*` or a single-label suffix (`*.com`) are ignored, and an unset / all-invalid value uses the default. **Assumption to confirm on the first sandbox purchase:** Skydropx serves labels from its own domain or AWS S3 / CloudFront; set the real host here if it differs (a refused host is logged as `SafeDownloadError:HOST_NOT_ALLOWED`). Every download (`safeDownloadPdf`, `src/shipping/pos-quotes/infrastructure/safe-download-pdf.ts`) also requires `https:` on the default port without credentials, refuses hosts that resolve to loopback / private / CGNAT / link-local (cloud metadata) / ULA / multicast / reserved addresses (IPv4 and IPv6, v4-mapped and NAT64 included), uses `redirect: manual` re-validating each target (max 3), caps the body at 10 MB (`Content-Length` and streamed bytes), bounds the whole download to 15 s and checks the `%PDF` header. Residual risk: DNS is resolved for the check and again by `fetch` (no lookup hook without undici), so a DNS rebinding between both is limited to allowlisted domains. |
| `SHIPPING_ALLOW_PRODUCTION_PURCHASES` | —                                                                 | Purchase guard (contract §11.6, slice 4 / T4). Only the exact value `true` enables it. In a process whose `NODE_ENV` is not `production`, a provider whose base URL is not its staging/sandbox host is never asked to **spend money** (label purchase now; pickup requests and insurance/protection when slice 6 adds them) unless this is `true`: `POST /sales/:id/shipments` answers `403 PRODUCTION_PURCHASE_BLOCKED { provider, environment }` before any shipment row is written and before any provider call. Independent of `SHIPPING_ALLOW_PRODUCTION_READS` (the read flag never authorizes a purchase). Set it in dev only with the owner's explicit authorization. Never needed in production.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

- **Production read guard (contract §11.6).** A call is allowed when the provider environment is `staging`, or `NODE_ENV=production`, or `SHIPPING_ALLOW_PRODUCTION_READS=true`; `production`, `custom` and unknown environments count as production. When it blocks, `GET /shipping/providers` still says `status: "connected"` with the derived `environment`, adds the top-level warning `PRODUCTION_PROVIDER_IN_NON_PRODUCTION` (once), and with `withBalance=true` skips the provider: `balance: null`, `balanceError: "PRODUCTION_BLOCKED_IN_NON_PRODUCTION"`. `GET /shipping/locations` answers `503 LOCATIONS_UNAVAILABLE` with `details: { reason: "PRODUCTION_BLOCKED_IN_NON_PRODUCTION" }` without calling Envíos Perros. Use the sandbox / staging hosts in dev (Skydropx `https://sb-pro.skydropx.com`, Envíos Perros `https://staging-app.enviosperros.com/api`, each with its own credentials).
- **Purchase guard (contract §11.6, T4).** Same rule with `SHIPPING_ALLOW_PRODUCTION_PURCHASES`. It lives inside each provider adapter's money-spending method (`src/shipping/pos-quotes/domain/purchase-guard.ts`, called first in `purchase()`; a blocked call makes zero HTTP requests, the Skydropx OAuth token call included), so services, jobs and reconcile cannot bypass it; the purchase service also asks the adapter before writing anything. The refusal is logged with provider and environment only. Read by `buildShippingLabelProviders` (`src/shipping/pos-quotes/shipping-pos-quotes.module.ts`).
- These keys are read by `src/shipping/providers/`, `src/shipping/pos-quotes/` and `skydropx.config.ts`; they are **not yet** in the boot schema (`src/shared/config/env.validation.ts`), so a malformed value does not fail boot: a non-https base URL leaves the provider not configured.
- Every Envíos Perros read call is bounded by 10 s, `POST /v3/rates` by `ENVIOS_PERROS_QUOTE_TIMEOUT_MS` (default 25 s) and every money-moving call (label, cancel, pickup) by `ENVIOS_PERROS_LABEL_TIMEOUT_MS` (default 60 s); every call sends `Authorization: Bearer`, `Accept` and `Content-Type: application/json`, and its errors never carry the token or a response body.
- **Envíos Perros is a bot carrier since T6 (owner Q7).** See §6.5.
- Since T2 the production read guard also covers the POS quote (§6.4) and the insurable goods catalog.

**`GET /shipping/providers[?withBalance=true]`** (`read:Shipment`, `Cache-Control: no-store`) reads configuration only. `status` is `connected` when the credentials are present (they are not probed); `environment` is `production` / `staging` for the documented hosts (`app.` / `staging-app.enviosperros.com`; `api-pro.` or `pro.` / `sb-pro.skydropx.com`), `custom` for any other host, `null` when not configured. With `withBalance=true` each connected provider is asked for its balance, 5 s at most: Envíos Perros `GET /v3/balance` (pesos → cents, MXN; the CLABE is never returned) and Skydropx `GET /api/v1/finance/credits`. A failure gives `balance: null` and `balanceError` `PROVIDER_TIMEOUT`, `PROVIDER_AUTH_FAILED` or `PROVIDER_ERROR`. `warnings` holds `ORIGIN_CONTACT_EMAIL_MISSING` while the tenant shipping origin has no `contactEmail`, and `PRODUCTION_PROVIDER_IN_NON_PRODUCTION` when the production read guard blocks a connected provider (see above; its balance then is `balanceError: "PRODUCTION_BLOCKED_IN_NON_PRODUCTION"`).

**`GET /shipping/locations?zipCode=44630`** (`read:Shipment`) answers `{ zipCode, state, municipality, neighborhoods, source: "ENVIOS_PERROS" }` from Envíos Perros `GET /v3/locations?zipCode=` (only rows of the exact zip code; `city` is read as the municipality). An unknown zip code is `200` with `neighborhoods: []` (an Envíos Perros `404`/`422` for a valid 5-digit code is treated as «no match»). Errors: `400 ZIP_CODE_INVALID` (not exactly 5 digits), `503 LOCATIONS_UNAVAILABLE` (Envíos Perros not connected or failing; blocked by the production read guard with `details: { reason: "PRODUCTION_BLOCKED_IN_NON_PRODUCTION" }`). Body: `{ statusCode, error, code, message }` (+ `details` only for the guard).

**Tracking (T5, contract §5; frontend handoff `docs/frontend-handoff/38-pos-orders-slice5-tracking.md`).** One ingestion service (`src/sales/orders/shipments/tracking/`) is fed by three sources: the poller (both providers, each trackable shipment about every 2 h, ticks every 3 min, claimed compare-and-set through `shipments.lastTrackedAt` so replicas and restarts never pull twice; Skydropx spaced 1 s per shipment on top of the shared 2 req/s client limiter, Envíos Perros 200 ms ≈ 300/min under its 500/min; disabled while no provider is connected or every connected one is blocked by the read guard), `POST /shipments/:id/tracking/refresh` (`read:Shipment`, 1 per minute per shipment) and the Skydropx webhook. Envíos Perros has no webhooks: it is poll + refresh only.

**Skydropx asynchronous labels (S5, Log L45).** Skydropx generates the label **after** `POST /api/v1/shipments` answers, sometimes for 5+ minutes, and charges at creation (sandbox 2026-12-02: `workflow_status: in_progress`, `payment_status: paid`, `error_detail: null`, package `tracking_number: null`, `tracking_status: in_creation`, `label_url: null`; credits 1000.00 → 915.75). The adapter (`src/shipping/pos-quotes/infrastructure/skydropx-label-provider.ts`, table in the code) classifies every `GET /api/v1/shipments/{id}`:

| Shipment state                                                                                                                                                         | Kind          | Result                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| tracking number **and** `label_url` (no failure signal)                                                                                                                | ready         | `PURCHASED`                                                                                                                                                                    |
| no tracking + (`workflow_status` failed / error / cancelled / canceled, or `payment_status` refunded / failed / cancelled / canceled, or `error_detail` with any text) | failed        | `FAILED` (nothing bought)                                                                                                                                                      |
| `workflow_status` pending / in_progress / processing / created + `payment_status: paid` + no error; or tracking without `label_url`                                    | label pending | bought (charged), not ready: stays `PURCHASE_UNKNOWN` with `providerRef.labelPending: true` + `providerWorkflowStatus`, `pendingReason: "LABEL_PENDING"` in the shipment views |
| anything else (e.g. `success` without tracking, unpaid, failure signal **with** a tracking number)                                                                     | unknown       | `PURCHASE_UNKNOWN`, a person reconciles                                                                                                                                        |

OpenAPI (`sb-pro.skydropx.com/es-MX/api-docs.json`, read 2026-12-02) documents `workflow_status` and `payment_status` as free strings with no enum (examples `pending`, `success`, `completed`; `paid`), `error_detail` as «Detalles del error cuando el envío falla» and `tracking_number` / `label_url` as nullable; `in_progress` / `in_creation` are only known from the sandbox, the failure values are assumptions kept from T4. The stored status stays `PURCHASE_UNKNOWN` because the `shipments_tracking_chk` CHECK requires a tracking number once `PURCHASED`. A label-pending purchase answers `202`, blocks any new purchase (`409 SHIPMENT_ALREADY_ACTIVE`), replays with its key, and is never `FAILED`.

**Automatic resolver.** A step of the same tracking tick (no extra `@Interval`; the tick moved from 10 to 3 min, the per-shipment tracking cadence stays 2 h): Skydropx shipments in `PURCHASE_UNKNOWN` (or `PURCHASING` older than the 10-min lease) with a provider shipment id, created in the last 7 days, not looked at for 2 min, oldest look first; each is claimed compare-and-set on `shipments.lastTrackedAt` (replicas never ask twice) and resolved in its own tenant by `PosShipmentService.resolvePendingLabel` (`GET /api/v1/shipments/{id}`, never buys): ready → `PURCHASED` like a `provider_found` reconcile (tracking number, real cost from `total`, label PDF through the safe download into private storage, idempotency slot `SUCCEEDED`, SYSTEM event «Guía generada por Skydropx», `reconciliation.userId: null`); failed → `FAILED` (`provider_absent`, provider text in `failure.message`, slot `FAILED`, SYSTEM event); still pending / unknown / lookup error → left as is (only the claim timestamp and the markers change). Only when the Skydropx production READ guard allows it (`SHIPPING_ALLOW_PRODUCTION_READS`). Envíos Perros has no lookup endpoint: never touched (manual reconcile). Older than 7 days → only manual reconcile. `POST /shipments/:id/reconcile {}` uses the same classification: ready → `PURCHASED`; still generating → `409 SHIPMENT_LABEL_PENDING { providerShipmentId, workflowStatus }` (nothing changes).

**Skydropx webhook — setup by the owner (once per environment).**

1. Choose a long random secret (e.g. `openssl rand -hex 32`) and set it as `SKYDROPX_WEBHOOK_SECRET` on the backend; restart. `GET /shipping/providers` then shows `webhookConfigured: true` for Skydropx.
2. In the Skydropx panel of the **same** account as `SKYDROPX_CLIENT_ID` (sandbox `sb-pro` for dev, production for prod): **Conexiones → Webhooks → crear**. If webhooks are not available in the account, ask hola@skydropx.com to enable them.
3. URL: `https://<public backend host>/webhooks/skydropx` (HTTPS, reachable from the internet, no JWT).
4. Authentication: **HMAC** (not «Bearer token»), with the secret of step 1. Header name: leave `Authorization` (or set the same name in `SKYDROPX_WEBHOOK_HEADER`). Skydropx documents the signature as `Authorization: HMAC <hex>` = HMAC-SHA512 of the raw body, lower-case hex.
5. Events to subscribe: the **Envíos** (shipment tracking) events — `created`, `picked_up`, `in_transit`, `last_mile`, `delivery_attempt`, `delivered`, `delivered_to_branch`, `exception`, `in_return`, `canceled`, `error`. Orders, quotations, rates, extra charges and pickups are not used (they are answered `200` and ignored).
6. Check: the next movement of a sandbox label appears in `GET /shipments/:id` with `source: "WEBHOOK"`. A `401` in the Skydropx delivery log means the secret or header name differ.

Behaviour: secret missing → `404`; missing / bad signature → `401 { statusCode, message: "Unauthorized" }` (nothing else revealed); signed but not JSON → `400`; body over 256 KB → `413`; unknown shipment or non-shipment event → `200 { received: true }`, ignored; the tenant is never read from the payload (the shipment is resolved by the Skydropx shipment id or tracking number and its own tenant is used); duplicates are dropped by the event dedupe (Skydropx retries twice at 5 min). The raw-body parser applies only to that exact route (`installSkydropxWebhookBodyParser` in `main.ts`). **To confirm on the first real delivery:** the header value shape (`HMAC <hex>`; a bare hex is also accepted) and that package events carry no timestamp (the backend uses the reception time).

**Shipping origin.** `PUT /tenants/:tenantId/shipping-origin` also accepts, all optional, `contactName` (≤ 120), `contactEmail` (email), `rfc` (12–13 uppercase letters/digits, `Ñ` and `&`), `defaultSatProductCode` (8 digits), `defaultSatUnitCode` (1–3 uppercase letters/digits) and `defaultSkydropxPackageType` (1–10 uppercase letters/digits). Texts are trimmed; omitted keeps the stored value, `null` or blank clears it. `GET` returns them (`null` until set).

### 6.4 POS quote vs bot quote (pos-orders-shipping / T2)

The POS quotes a draft sale with `POST /sales/:id/shipping-quotes` (contract §2, frontend handoff `docs/frontend-handoff/35-pos-orders-slice2-quote.md`). It shares the zone table, the packaging rule, the support engine (`computeShippingSupport` with the sucursal's active support policy, §3.3) and the TTL with this route, and differs in:

|                       | Bot (`POST /chatbot-api/shipping/quotes`)                                  | POS (`POST /sales/:id/shipping-quotes`)                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Binding               | phone + lines + destination                                                | the draft sale + lines (product, variant, quantity **and net price**) + destination + declared value + package                                                                                                                                                                                                                                                                                                                        |
| Prices for the credit | bot repricing (`evaluateCart`)                                             | the POS draft prices (line net totals, order discount spread over the lines)                                                                                                                                                                                                                                                                                                                                                          |
| Carriers              | `SHIPPING_CARRIERS` (`ShippingCarrier` port), cheapest only                | `SHIPPING_LABEL_PROVIDERS` (`ShippingLabelProvider.quoteAll`): every priced rate of Skydropx and Envíos Perros, sorted by customer charge → ETA → name, cheapest `recommended`                                                                                                                                                                                                                                                        |
| Zones                 | FREE/SURCHARGE own delivery, CARRIER_ONLY carrier, DENIED/PENDING no quote | carrier quoted in every zone (owner Q1); own route block only for FREE/SURCHARGE; DENIED/PENDING never fail the quote                                                                                                                                                                                                                                                                                                                 |
| Failures              | one carrier failing is skipped; none left → `SHIPPING_QUOTE_UNAVAILABLE`   | each provider failing is listed in `unavailableProviders` (`PROVIDER_NOT_CONNECTED`, `PROVIDER_TIMEOUT`, `PROVIDER_ERROR`, `NEIGHBORHOOD_NOT_RECOGNIZED` + `suggestions`, `NO_RATES` + `details.rejections` (zero usable options; the refused rates `{service, message}` verbatim, deduplicated, ≤ 10, `[]` when none listed), `PRODUCTION_BLOCKED_IN_NON_PRODUCTION`); no option and no own route → `503 SHIPPING_QUOTE_UNAVAILABLE` |
| Production read guard | not applied (Skydropx bot carrier as before)                               | applied per provider (§6.3)                                                                                                                                                                                                                                                                                                                                                                                                           |
| Client abort          | —                                                                          | a client disconnect aborts every provider call and Skydropx poll (response `close` before the response ended)                                                                                                                                                                                                                                                                                                                         |
| Stored row            | `source: BOT`, phone                                                       | `source: POS`, `saleId` (tenant-consistent FK, cascade with the sale), `options` (every option with its provider reference: Skydropx `rateId` + `quotationId`, Envíos Perros `courier` + `service` + matched Sepomex `neighborhood`), `ownRoute`, `declaredValueCents`, `package`; the money columns hold the recommended option (or the own route)                                                                                   |
| Use                   | checkout verifies and fixes the charge                                     | `PUT /sales/:id/shipping-selection` re-verifies (`404 SHIPPING_QUOTE_NOT_FOUND`, `409 SHIPPING_QUOTE_EXPIRED`, `409 SHIPPING_QUOTE_STALE {changed}`) and writes `sales.shippingQuoteRecordId` + the chosen option; the sale CHECKs of `20261106060100` hold unchanged                                                                                                                                                                 |

Envíos Perros rates come from `POST /v3/rates` (`package.contentValue` in pesos within 20–300000 asks for `insuranceTotal`); the destination colonia is matched against `GET /v3/locations` accent- and case-insensitively.

**Envíos Perros compliance notes (audit 2026-12-02 against the v3 docs and live staging):**

- `holdAtLocation: false` is always sent on rates and labels (the documented default `true` quotes / buys only «entrega ocurre» services; staging treated omitted as `false`, but the schema binds). Options are home delivery only; `details.deliveryAtOffice` is not used.
- Postal codes always 5 digits: a 4-digit code gets its leading zero (docs: `4460` → `04460`) for rates, locations and labels.
- Package weight = `max(1, kg)` with 2 decimals rounded up (live: `0.8` → `422 «El campo peso del paquete debe ser de al menos 1.»`). The provider charges max(real, L×W×H / 5000) — volumetric weight; the box builder is unchanged, the quoted price is already the provider's. An unverified account may refuse heavier parcels per carrier (Estafeta «El peso declarado excede el valor permitido» at 30×20×15 cm / 1.3 kg ≈ 1.8 kg volumetric, while 20×20×10 / 1 kg was available) → `NO_RATES` rejections.
- `details.pickup` decides pickup availability when present; absent → all carriers but Estafeta and J&T (docs «Recolecciones»). Pickup windows: 11–16, 12–17, 13–18, 14–19, Mon–Fri, from the day after the label, never more than 3 days ahead and never after label + 4 days; at most 3 requests per label (the backend asks once).
- `extendedZoneCost` / `extendedZoneIncludedInTotal`: informative, never added to the cost; a positive one is recorded on the option reference (`providerRef.extendedZoneCostCents`, `extendedZoneIncludedInTotal`) stored with the quote and the shipment. Not shown to the POS.
- `discountCode` / `applyBestDiscount`: not used (no coupon in v1).
- Rate limit: 500 calls/min per token (`x-ratelimit-limit`, `x-ratelimit-remaining` headers); not read — the tracking poller spaces Envíos Perros calls (≈300/min).
- Error bodies: 422 `{message, errors}` / `{message}`, 403 `{message}` («Tu cuenta tiene una limitación de seguridad.»), 404 / 503 `{message}`, cancel 500 `{error}`. Every non-2xx keeps only the provider text (bounded to 300 characters) as `providerMessage`; a quote refusal with text → `unavailableProviders[]` `PROVIDER_ERROR` with `details: { status, message }`. Tracking `404` («No tracking events found.» / «Tracking number not found.») = zero events; tracking / commodities `503` → `PROVIDER_ERROR` / `INSURANCE_COMMODITIES_UNAVAILABLE`.
- Label field limits (`POST /v3/labels`): see handoff 37 §2 (`CONTACT_PHONE_INVALID`, `LABEL_FIELD_INVALID` before anything is written or bought; truncation of company / name 30, references 25, description 25).
- Cancel: `DELETE /v3/labels { trackingNumbers }`, only within 3 calendar days (pre-checked locally → `409 SHIPMENT_NOT_CANCELLABLE { reason: "CANCEL_WINDOW_EXPIRED", cancellableUntil }`); `cancelations[].daysRemaining` → shipment `refund.daysRemaining`. Download `GET /v3/labels/{tn}/download?documentSize=letter|thermal` (required) → `{document: base64}`; policy `GET /v3/insurance/{tn}/policy`. Skydropx reuses the quotation + polling flow of §6.1 with its own HTTP client (own token cache and 2 req/s limiter) and returns `insuranceCostCents: null`. Code: `src/shipping/pos-quotes/`, `src/sales/orders/`.

### 6.5 Envíos Perros in the bot cheapest (pos-orders-shipping / T6, owner Q7)

With `ENVIOS_PERROS_API_TOKEN` (and an `https` `ENVIOS_PERROS_BASE_URL`, §6.3) Envíos Perros joins `SHIPPING_CARRIERS` after Skydropx (registry name `envios_perros`; code `src/shipping/quotes/infrastructure/envios-perros-shipping-carrier.ts`). Nothing else changes for the bot (`POST /chatbot-api/shipping/quotes`, checkouts, `BotSaleResponse`); chatbot note: `docs/chatbot-handoff/pos-orders-carrier-values.md`.

- One `POST /v3/rates` per quote, with the package of §3.2 (whole cm rounded up, kg with 2 decimals rounded up and at least 1 kg, `type: "Box"`, `holdAtLocation: false`, 5-digit postal codes — §6.4 compliance notes), no `contentValue` (no insurance in the bot charge), bound to the engine timeout / abort. No `GET /v3/locations` call: the bot only prices, so a Sepomex colonia spelling never hides a rate.
- Only `available: true` rates with a courier, a service and an MXN price are options (the same mapping as the POS adapter, §6.4); refused rates (`available: false`, e.g. unverified account, shipment limit, weight) are skipped. None left → the carrier contributes nothing and the others still answer.
- Each usable rate becomes:

  | Option field | Value                                                                                        |
  | ------------ | -------------------------------------------------------------------------------------------- |
  | `carrier`    | `EnviosPerros/<courier>` (e.g. `EnviosPerros/Estafeta`)                                      |
  | `service`    | the Envíos Perros service (e.g. `Económica`, `Express`)                                      |
  | `totalCents` | `details.shippingTotal` (else `total − insuranceTotal`), taxes included                      |
  | `etaDays`    | the largest number in `deliveryCommitment` («2 a 5 días hábiles» → 5), `null` without digits |
  | `rateId`     | `null` (Envíos Perros rates have no id)                                                      |
  | `validUntil` | `null` (rates are not reserved; the quote TTL bounds it)                                     |

- **Production read guard (§11.6).** Unlike the historical Skydropx bot carrier, the Envíos Perros bot carrier applies the read guard: a non-production process with a production base URL makes **zero** calls and is skipped (unless `SHIPPING_ALLOW_PRODUCTION_READS=true`). In production nothing is blocked.
- A failing / slow Envíos Perros is skipped like any carrier (§3.2): the bot quote still answers with Skydropx alone, and `SHIPPING_QUOTE_UNAVAILABLE` only when no carrier has a usable rate.
- Ties (same total) go to the shorter ETA, then the carrier text (`EnviosPerros/…` sorts before `Skydropx/…`), then the service, then the registry name — never the answer order.

### 6.6 Carta Porte selectors (pos-orders-shipping / T4, Log L44)

The POS never asks the cashier to type a SAT code (Skydropx docs: «never ask the user for a code»). Three read routes feed the `cartaPorte` codes of `POST /sales/:id/shipments` and the shipping-origin defaults (§6.3). All need `read:Shipment`. Frontend handoff: `docs/frontend-handoff/37-pos-orders-slice4-labels.md` §10. Code: `src/shipping/pos-quotes/application/carta-porte-catalog.service.ts`, `infrastructure/skydropx-carta-porte-catalog.ts`, `domain/sat-unit-codes.ts`.

| Route                                        | Answer                                                               | Source                                                                                                                                                                                                                                                                      |
| -------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /shipping/carta-porte/product-codes?q=` | `{ items: [{ code, description }], source: "SKYDROPX" }`, at most 30 | Skydropx `GET /api/v1/shipments/consignment_notes`: `q` of exactly 8 digits → `consignment_note=<q>` (exact lookup), anything else → `description=<q>` (`page=1`, `per_page=30`). SAT c_ClaveProdServCP; the same codes are valid for Envíos Perros `satProductCode`.       |
| `GET /shipping/carta-porte/packagings`       | `{ items: [{ code, name }], source: "SKYDROPX" }`, the whole catalog | Skydropx `GET /api/v1/shipments/packagings?page=&per_page=100`, following `meta.next_page` (at most 20 pages). SAT c_TipoEmbalaje (Skydropx `package_type`).                                                                                                                |
| `GET /shipping/carta-porte/unit-codes`       | `{ items: [{ code, name }], source: "SAT" }`                         | Static SAT c_ClaveUnidad list (`H87` Pieza, `XBX` Caja, `XPK` Paquete, `XBG` Bolsa, `XSA` Saco, `XUN` Unidad, `SET` Conjunto, `KT` Kit, `PR` Par, `KGM` Kilogramo, `GRM` Gramo, `LTR` Litro) for Envíos Perros `satUnitCode`. No provider call, available without Skydropx. |

- **Live evidence (sandbox, 2026-12-02).** Both catalogs answer `{ data: [...], meta: { current_page, next_page, prev_page, total_pages, total_count } }`; the filters are `consignment_note` / `description` and `code` / `name` (`search` is ignored). `description=perro` returns `10121800` «Alimento para perros y gatos», `10101502`, `10121801` «Comida seca para perros», `10121802`, …; `packagings?code=4G` → «Caja de cartón». **Assumption:** the largest accepted `per_page` is not documented; 100 is asked and pagination is followed anyway.
- **Client and cache.** The catalogs reuse the POS Skydropx HTTP client (`POS_SKYDROPX_HTTP` in `shipping-pos-quotes.module.ts`: the same token cache and 2 req/s limiter as the label adapter), each request bounded by `SKYDROPX_REQUEST_TIMEOUT_MS`. Per process: product codes cached per query for 24 h (case-insensitive key, bounded LRU of 500 queries), packagings cached 24 h; concurrent identical reads share one call; a failure is never cached.
- **Errors** (shipping envelope `{ statusCode, error, code, message, details? }`): `400 QUERY_TOO_SHORT` (`q` missing or under 2 characters after trimming; Skydropx is not called); `503 CARTA_PORTE_CATALOG_UNAVAILABLE` with `details: { provider: "SKYDROPX", reason }`, `reason` ∈ `PROVIDER_NOT_CONNECTED` (no Skydropx credentials), `PRODUCTION_BLOCKED_IN_NON_PRODUCTION` (production read guard §6.3, zero calls), `PROVIDER_TIMEOUT`, `PROVIDER_AUTH_FAILED`, `PROVIDER_ERROR` (any other provider failure or a malformed answer — never a 500).

## 7. Verification at checkout

`ShippingQuoteVerifier.verify(quoteId, { tenantId, customer: { phoneCountryCode, phone }, lines, destination }, now?)` is exported by `ShippingQuotesModule` (re-exported by `ChatbotApiModule`). The rules are pure (`verifyShippingQuote`) and are checked in this order:

1. **`NOT_FOUND`:** a malformed id, an unknown id, or a quote of another sucursal.
2. **`EXPIRED`:** `now ≥ expiresAt`. It is checked before the binding, so an expired quote is rejected whatever the request says.
3. **`MISMATCH`:** returned with `mismatches` (any of `CUSTOMER`, `LINES`, `DESTINATION`):
   - **customer:** compares the digits of `phoneCountryCode` and `phone`;
   - **lines:** compares the multiset of `(productId, variantId|null, quantity)`, ignoring order;
   - **destination:** compares the `zipCode` exactly, plus `state` / `municipality` / `neighborhood`. Labels are trimmed, whitespace is collapsed, accents are removed and case is ignored; a blank label counts as `null`. A saved address and loose fields bind the same way.
4. **`OK`:** returns `quote: { id, costCents, creditCents, customerChargeCents, currency, expiresAt }`.

### 7.1 Use in checkouts and sales (T7)

`POST /chatbot-api/checkouts` (`sale.shipping`) and `POST /chatbot-api/sales` (`shipping`) take `{ "quoteId": "shq_…" }`. The full contract, with request and response JSON, is in `docs/chatbot-checkout-shipping.md`.

- **What is compared.** The checkout passes:
  - the request phone (`/sales`: the phone of `customerId`);
  - the sale lines;
  - the address it sells to: the saved, created or corrected address, or `shippingAddressId` on `/sales`.
- **Errors:**

| Verifier result | HTTP                                                                                          |
| --------------- | --------------------------------------------------------------------------------------------- |
| `NOT_FOUND`     | `404 SHIPPING_QUOTE_NOT_FOUND`                                                                |
| `EXPIRED`       | `409 SHIPPING_QUOTE_EXPIRED`                                                                  |
| `MISMATCH`      | `409 SHIPPING_QUOTE_MISMATCH`, body `mismatches: ["CUSTOMER" \| "LINES" \| "DESTINATION", …]` |

- **Charge.** The sale is charged `customerChargeCents`. It is added to `totalCents` and to the debt, and the response shows it as `shippingChargeCents` (`0` in a FREE zone).
- **Single use.** The sale stores the quote **row** (`sales.shippingQuoteRecordId`, unique), never the quote id. The row is locked `FOR UPDATE` while the sale is created. A second sale with the same quote gets `409 SHIPPING_QUOTE_ALREADY_USED`. Under that lock the sale also re-checks `now ≥ expiresAt` (`409 SHIPPING_QUOTE_EXPIRED`), for checkouts and `/sales` alike. Quotes stay insert-only.
- **Idempotent replay.** The same `X-Idempotency-Key` with the same body returns the first sale. The quote is not checked again (an expired quote still replays), and it is not used a second time.

The old `{ chargeCents, approvalId, quoteId? }` shape is deprecated but still accepted. Its `quoteId` is not verified.

## 8. Code

| Path                                                                   | What                                                                                                                                                                                                           |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/shipping/quotes/domain/`                                          | Carrier port, `quoteCheapest` / `selectCheapestOption`, credit, ETA, binding/verify/expiry/token, repository port, errors.                                                                                     |
| `src/shipping/quotes/infrastructure/`                                  | Prisma repository, fake carrier, carrier registry.                                                                                                                                                             |
| `src/shipping/quotes/infrastructure/skydropx/`                         | T6: Skydropx HTTP client (token, limiter), quotation + polling carrier, rate mapping, env config.                                                                                                              |
| `src/shipping/quotes/shipping-quotes.module.ts`                        | Module (imports packaging + delivery zones).                                                                                                                                                                   |
| `src/chatbot-api/application/shipping-quote.service.ts`                | Bot quote flow.                                                                                                                                                                                                |
| `src/chatbot-api/presentation/shipping-quotes.controller.ts`           | Route and error mapping.                                                                                                                                                                                       |
| `src/chatbot-api/application/bot-shipping.ts`                          | T7: `shipping` shapes and quote error mapping for checkouts and sales.                                                                                                                                         |
| `src/shipping/pos-quotes/`                                             | pos-orders-shipping T2: `ShippingLabelProvider` port, POS quote rules, provider fan-out, Skydropx / Envíos Perros quote adapters, insurable goods catalog; T4 (Log L44): Carta Porte selector catalogs (§6.6). |
| `src/shipping/quotes/infrastructure/envios-perros-shipping-carrier.ts` | pos-orders-shipping T6 (Q7): Envíos Perros behind the bot `ShippingCarrier` port.                                                                                                                              |
| `src/sales/orders/`                                                    | pos-orders-shipping T2: fulfillment, POS quote, selection and charge adjustment routes on a draft sale.                                                                                                        |
| `src/shipping/support/`                                                | shipping-support-policy T1: support engine, policy validation and `changes` summary (domain), policy service (lazy seed, atomic publish), `/shipping/support-policy` routes; T3: support report (§3.3.1).      |
