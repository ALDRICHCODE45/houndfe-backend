# Configurable shipping support («apoyo de envío») — proposal v0

Status: **v1 2026-12-03**: owner answered Q1–Q5, Q8 (§11); §11 > §10 > §9 > §1–§8 where they differ. Proposal only; implementation needs the owner's go in the backend session, proposal only, nothing implemented. Requested by the frontend (POS session 01a23300-48c5) for the owner; the chatbot is asked for its part (§7). Owner decisions D1–D4 relayed 2026-12-03 (§0.2). Items marked **[OWNER]** need the owner; the rest are technical recommendations open to frontend/chatbot review. Code facts cite local `main` 08e83d73.

## 0. Context

### 0.1 What exists today

| Today | Where | In this proposal |
|---|---|---|
| One fixed rule: 12000 cents per unit when a line's net unit price > 50000; applied credit = `min(credit, cost)`; customer pays `cost − credit` | `src/shipping/quotes/domain/shipping-credit.ts` (`computeShippingCredit`), env `SHIPPING_CREDIT_PER_UNIT_CENTS`, `SHIPPING_CREDIT_UNIT_PRICE_THRESHOLD_CENTS`, `SHIPPING_CREDIT_APPLIES_TO_SURCHARGE` (`shipping-quotes.config.ts:60-77`) | Replaced by a stored, versioned policy; the env values seed version 1 |
| Same engine for bot quotes and POS quotes | bot `src/chatbot-api/application/shipping-quote.service.ts`; POS `src/sales/orders/pos-order-shipping.service.ts` | Kept: one engine, one policy |
| «Applies to SURCHARGE» still provisional «both» (old Q6, memory #17519) | env flag | Becomes an explicit policy field (§2) |
| Quotes store `creditCents` and `customerChargeCents` | `shipping_quotes` (bot rows), POS quote options | Plus the policy version used (§4) |
| POS manual adjustment: `PUT /sales/:id/shipping-charge {chargeCents, reason}`, `update:ShippingCharge`, audited | `pos-order-shipping.service.ts`, `sale_shipping_charge_adjustments` | Kept; presets are a frontend concern (§5.2) |
| Bot escalation precedent: `DELIVERY_ZONE` human decision | `docs/chatbot-handoff/chatbot-requests-bot-contract.md` §decisions | New decision type for support out of bounds (§6) |

### 0.2 Owner decisions (relayed 2026-12-03)

- **D1** Configurable default support types: (a) per piece: $X for each piece whose final price > $Y; (b) free shipping from an order total; (c) percentage of the shipping cost; (d) fixed amount per order; plus «no support».
- **D2** The SAME configuration for POS and chatbot (one engine).
- **D3** The chatbot hands the case to a person when it is out of the ordinary, with configurable limits (e.g. order > $X or computed support > $Y) → human decision, like `DELIVERY_ZONE`.
- **D4** Who configures: a NEW permission («nada por rol, todo por permiso»).

## 1. Policy model

One active policy per tenant, versioned and immutable once published (edits create a new version).

```json
{
  "id": "…",
  "version": 3,
  "rules": [
    { "type": "PER_PIECE", "amountCents": 12000, "minUnitPriceCents": 50000 },
    { "type": "FREE_FROM_TOTAL", "minOrderTotalCents": 150000 }
  ],
  "combine": "MAX",
  "appliesTo": { "carrier": true, "ownRouteSurcharge": true },
  "maxPerOrderCents": 50000,
  "botEscalation": { "orderTotalAboveCents": 500000, "supportAboveCents": 30000 },
  "createdByUserId": "…",
  "createdAt": "…",
  "note": "Temporada navideña"
}
```

Rule types (D1):

| `type` | Fields | Support amount |
|---|---|---|
| `NONE` | — | 0 (only valid alone) |
| `PER_PIECE` | `amountCents`, `minUnitPriceCents` | `amountCents × Σ qty of lines with net unit price > minUnitPriceCents` (today's rule) |
| `FREE_FROM_TOTAL` | `minOrderTotalCents` | whole shipping cost when merchandise net total ≥ threshold |
| `PERCENT_OF_COST` | `percent` (1–100) | `round(cost × percent / 100)` |
| `FIXED_PER_ORDER` | `amountCents` | `amountCents` |

Rules:

- **Combination** (recommendation): several rules allowed; `combine: "MAX"` → the customer gets the single largest support (no stacking surprises). `"SUM"` exists only if the owner asks for it **[OWNER Q1]**.
- **Caps** (always): support ≤ shipping cost (customer never gets paid to ship); then ≤ `maxPerOrderCents` when set. Order of evaluation: compute each rule → combine → cap by cost → cap by max.
- **Scope**: `appliesTo.carrier` (paquetería) and `appliesTo.ownRouteSurcharge` (recargo de reparto propio, SURCHARGE zones). FREE zones cost 0 anyway. This replaces `SHIPPING_CREDIT_APPLIES_TO_SURCHARGE` and closes old Q6 **[OWNER Q2: default both on?]**.
- «Net price» = line price after discounts/promotions, as today. Insurance is never covered by support.

## 2. Endpoints

| Method | Path | Permission | Purpose |
|---|---|---|---|
| GET | `/shipping/support-policy` | `read:ShippingSupport` (new) | Active version |
| GET | `/shipping/support-policy/versions?limit=` | `read:ShippingSupport` | History (actor, date, note) |
| PUT | `/shipping/support-policy` | `manage:ShippingSupport` (new, D4) | Publish a new version (body = §1 without id/version/actor); returns it |
| POST | `/shipping/support-policy/preview` | `read:ShippingSupport` | `{lines:[{netUnitPriceCents, quantity}], shippingCostCents, zoneType}` → `{supportCents, breakdown:[{type, amountCents}], cappedBy, wouldEscalateBot}`; for the settings screen «¿cuánto apoyo daría?» |
| GET | `/shipping/support-policy/report?from&to` | `read:ShippingSupport` | Support granted per day/channel: quotes vs charged sales, total support, count (§4.3) **[OWNER Q5: v1 or later?]** |

Validation errors: `400 SUPPORT_POLICY_INVALID {field, rule}` (e.g. `NONE` mixed with other rules, percent out of range, negative amounts, duplicate rule types). Permissions seeded on boot; default grant: Admin via `manage:all` only (the owner assigns them; no role default, per D4).

## 3. Engine

- `computeShippingSupport(policy, {lines, costCents, zoneType, channel})` replaces `computeShippingCredit`; pure, unit-tested per rule, combination and cap.
- Bot quote and POS quote both call it with the active policy (D2). The fixed env rule is no longer read once v1 exists (§8).
- The quote result keeps the same money fields: `creditCents` (support), `customerChargeCents` (= cost − support). Adds `supportPolicyVersion` and `supportBreakdown` internally (§4).

## 4. Snapshots, history, reporting

1. Every quote (bot row and POS option) stores `supportPolicyId` + `supportPolicyVersion` + the breakdown. Changing the policy never alters an existing quote, selection or charged sale: a selected quote keeps its computed amounts until it expires or is re-quoted (POS staleness rules unchanged).
2. Versions are immutable rows (`shipping_support_policies`: tenantId, version unique per tenant, rules JSON, combine, appliesTo, caps, botEscalation, note, createdByUserId, createdAt, active flag). Only one active per tenant (partial unique index).
3. Report: support granted = `creditCents` of charged order/bot sales with shipping (from the quote snapshot), grouped by day and channel (POS / bot); optional comparison with manual adjustments (`sale_shipping_charge_adjustments`).

## 5. POS

### 5.1 Quotes

`POST /sales/:id/shipping-quotes` options keep `creditCents` / `customerChargeCents`; add `support: {policyVersion, breakdown:[{type, amountCents}], cappedBy: null|"COST"|"MAX_PER_ORDER"}` so the cashier sees why («Apoyo $120 × 2 piezas»). Additive.

### 5.2 «Aplicar predeterminado» / presets

- The per-order override already exists: `PUT /sales/:id/shipping-charge {chargeCents, reason}` (`update:ShippingCharge`, audited). Presets («Envío gratis», «Apoyo $100», «50 %») can be computed by the frontend and sent as `chargeCents` + a reason, no backend change required.
- **Decided (Q6)**: `PUT /sales/:id/shipping-charge` also accepts `{preset: "FREE"|"PERCENT"|"AMOUNT"|"DEFAULT", value?, reason}` (exclusive with `chargeCents`): `FREE` → 0; `PERCENT` → the store absorbs `value` % (1–100) of the shipping cost: charge = round(cost × (100 − value) / 100); `AMOUNT` → support of `value` cents (charge = max(0, cost − value)); `DEFAULT` → back to `computedChargeCents`. Same permission, reason and audit (`details.preset`, `details.value`).
- «Volver al predeterminado» = re-select the option (resets the adjustment, as today).

## 6. Chatbot (D3)

### 6.1 Contract

`POST /chatbot-api/shipping/quotes` keeps **exactly** its shape: `creditCents`, `customerChargeCents`, `costCents` already carry the result; no new keys (the bot validates strictly, `.strict()` zod). Policy changes only change values.

### 6.2 Escalation

- When a bot quote crosses `botEscalation` limits (`orderTotalAboveCents` or computed `supportAboveCents`), the backend does not return a quote but a typed answer the bot already knows how to route — proposal: `409 SHIPPING_SUPPORT_REVIEW_REQUIRED {decisionId}` + a human decision `SHIPPING_SUPPORT` created in the chatbot requests inbox (same mechanism as `DELIVERY_ZONE`), payload `{phone, lines, destination, costCents, computedSupportCents, policyVersion}`.
- The human resolves it in the existing decisions UI with an approved support amount (or rejects); the resolution produces a quote the bot can use (`quoteId`, same shape) — exactly how the bot consumes `DELIVERY_ZONE` today **[CHATBOT Q7: confirm the decision payload/resolution shape and whether a new decision type needs a bot release first]**.
- Limits null → no escalation.

## 7. Questions

| # | For | Question | Recommendation |
|---|---|---|---|
| Q1 | OWNER | Several rules at once: largest wins, or add them up? | Largest wins (`MAX`) |
| Q2 | OWNER | Apply support to own-route surcharge too, or only carrier? | Both on (today's provisional «both») |
| Q3 | OWNER | Optional cap per order? Default value? | Yes, empty by default |
| Q4 | OWNER | Bot escalation limits (order total, support amount) starting values | Empty until the owner sets them |
| Q5 | OWNER | Support report in v1? | Yes, simple daily totals |
| Q6 | FRONTEND | Server-side presets on `PUT shipping-charge`, or FE-computed `chargeCents`? | **Resolved (frontend 2026-12-03)**: server-side — `{preset: "FREE"\|"PERCENT"\|"AMOUNT"\|"DEFAULT", value?, reason}`; `DEFAULT` returns to the policy support (`computedChargeCents`); the audit row records the preset |
| Q7 | CHATBOT | `SHIPPING_SUPPORT` decision type and resolution → quote; deploy order | Same as `DELIVERY_ZONE`; bot first if it validates decision types |

## 8. Migration

1. Additive migration: `shipping_support_policies` + snapshot columns on quotes (`supportPolicyId`, `supportPolicyVersion`, `supportBreakdown` JSON).
2. Seed per tenant: version 1 = today's rule from env (`PER_PIECE 12000 / 50000`, `appliesTo` from `SHIPPING_CREDIT_APPLIES_TO_SURCHARGE`, no caps, no escalation), `note: "Migrado de la regla fija"`. Behaviour identical on day one (tests compare old vs new engine on the same inputs).
3. The `SHIPPING_CREDIT_*` env vars become ignored once a policy exists (documented; removed later).
4. Delivery: 1) model + engine + seed + GET/PUT/versions/preview + permissions; 2) POS quote support breakdown (+ presets if Q6); 3) bot escalation (after chatbot agreement); 4) report.

## 9. Chatbot review (v0.1, 2026-12-03) — wins over §6 and Q7

The chatbot answered for its part (session 01a23300-35cc). Adopted:

### 9.1 Escalation cycle (copy of `DELIVERY_ZONE`, replaces the 409 idea of §6.2)

1. **Quote answer** when a limit is crossed: same shape as today's PENDING case (`quoteId: null`, `expiresAt: null`, money fields 0), `zoneStatus` unchanged (zone ≠ charge), plus a new optional key `review: { type: "SHIPPING_CHARGE", reasonCode: "ORDER_OVER_LIMIT" | "SUPPORT_OVER_LIMIT" } | null`.
2. **Decision**: the bot creates it with `POST /chatbot-api/human-decisions` `type: "SHIPPING_CHARGE"`, same keys as `DELIVERY_ZONE` (`sourceRequestId`, `phone`, `conversationRef`, `lastCustomerMessageAt`) plus the quote pins (`items`, `destination` or `shippingAddressId`, `expectedTotalCents`). The approval is bound to that cart and address.
3. **Resolution**: the staff approves (with the support/charge decided) or rejects in the existing decisions UI. On approval the backend **signs the quote itself** and the decision read returns `resolution: { outcome: "APPROVED" | "REJECTED", quoteId, expiresAt, costCents, creditCents, customerChargeCents, option, eta }` (null quote fields on REJECTED). The bot never re-quotes the same pins (no approval loop); if it does re-quote with identical pins while an approval is live, the backend returns that approved quote instead of escalating again.
4. **Resume**: same as zone N4 — within 24 h and with unchanged cart/address/price the bot uses the approved quote; any change voids it. Outside 24 h the bot needs a new Meta template (e.g. `envio_revisado`, Meta approval 1–2 days).
5. **Rejected**: the bot offers store pickup or a human.
6. Warning noted: low limits re-introduce per-quote approvals for many orders → the owner should start with high or empty limits (Q4).

### 9.2 Customer-facing text

Optional new key on the bot quote: `support: { policy: "PER_UNIT" | "FREE_OVER_TOTAL" | "PERCENT_OF_SHIPPING" | "FIXED_PER_ORDER", label: string } | null` — `label` is a short Spanish text built by the backend from the winning rule (e.g. «Envío gratis por compra mayor a $1,500», «Apoyo de $120 por pieza»); the bot shows it verbatim. Optional `freeShippingRemainingCents` (only when a `FREE_FROM_TOTAL` rule exists and is not met) for upsell («le faltan $230 para envío gratis») **[OWNER Q8: want the upsell?]**. Bot policy codes map 1:1 to §1 rule types (`PER_PIECE`→`PER_UNIT`, `FREE_FROM_TOTAL`→`FREE_OVER_TOTAL`, `PERCENT_OF_COST`→`PERCENT_OF_SHIPPING`, `FIXED_PER_ORDER`).

### 9.3 Deploy order (mandatory, strict bot DTOs)

The bot quote DTO (`shipping-quote.dto.ts`, `.strict()`, discriminated by `zoneStatus`), the cart-stored quote (`minimal-shipping.ts`), checkout errors and human-decision types all reject unknown keys/values. Order: (1) close this contract; (2) chatbot deploys accepting `review`, `support`, `freeShippingRemainingCents`, the `SHIPPING_CHARGE` decision type and resolution shape as optional (old stored quotes stay valid); (3) backend starts emitting them; (4) the owner activates limits/new rules. Backend emits none of the new bot keys until the chatbot confirms step 2.

## 10. Bot contract closed (v0.2, 2026-12-03) — wins over §9 where they differ

Agreed with the chatbot (A–F). Same envelope and conventions as the `DELIVERY_ZONE` cycle.

### 10.1 A — `GET /chatbot-api/human-decisions/:id` (`type: "SHIPPING_CHARGE"`)

Envelope identical to `DELIVERY_ZONE`: `{id, sourceRequestId, type, status: "PENDING"|"RESOLVED", version, createdAt, decisionId, snapshot, resolution, applyBefore}`, `Cache-Control: no-store`; phone, conversationRef and credentials are never returned.

- `snapshot`: `{branchName, reasonCode: "ORDER_OVER_LIMIT"|"SUPPORT_OVER_LIMIT", expectedTotalCents, items: [{productId, variantId|null, quantity}], destination: {shippingAddressId} | {zipCode, state, municipality, neighborhood}}` — exactly these keys.
- `resolution` APPROVED: `{source: "REVIEW", outcome: "APPROVED", resolvedAt, zoneStatus: "FREE"|"SURCHARGE"|"CARRIER_ONLY", quoteId, expiresAt, costCents, creditCents, customerChargeCents, currency: "MXN", option: {carrier, service, etaDays}|null, eta: {days, reason}, support: {policy, label}|null}`; `zoneStatus` always present; `option` null in FREE/SURCHARGE, present in CARRIER_ONLY (today's rule).
- `resolution` REJECTED: `{source: "REVIEW", outcome: "REJECTED", resolvedAt}` — money and quote keys **omitted** (not null).
- `applyBefore` = `resolvedAt + 24 h`. **Chosen rule**: the approval lives until `applyBefore`. The quote inside `resolution` may expire earlier (carrier rate validity); within `applyBefore`, `POST /chatbot-api/shipping/quotes` with the **same pins** (phone, items, destination, total) returns a **fresh approved quote** with the approved amounts (same shape as any quote, `review: null`), never a new escalation. After `applyBefore` the approval is void and normal rules apply.

### 10.2 B — `POST /chatbot-api/human-decisions` (`type: "SHIPPING_CHARGE"`)

- Body: the `DELIVERY_ZONE` keys (`sourceRequestId`, `type`, `phoneCountryCode`, `phone`, `conversationRef`, `lastCustomerMessageAt`) + `items` + `destination` (same format as the quote request; no loose zip/state/municipality/neighborhood) + `expectedTotalCents`.
- Idempotency: same `sourceRequestId` → `200` with the same decision. Another `PENDING` decision with the same phone and pins → `200` with **the existing one** (no 409).
- Errors (shipping envelope): `400` validation; `422 SHIPPING_CHARGE_REVIEW_NOT_REQUIRED` (the pins no longer cross a limit — quote normally); `422 EXPECTED_TOTAL_MISMATCH {currentTotalCents}`; the quote endpoint's existing codes for products, customer and destination (`PRODUCT_NOT_FOUND`, `CUSTOMER_PHONE_AMBIGUOUS`, `SHIPPING_ADDRESS_NOT_FOUND`, `DELIVERY_ZONE_DENIED`, `SHIPPING_ORIGIN_NOT_CONFIGURED`, …) with the same meaning.

### 10.3 C — quote variant with `review`

- New variant: `zoneStatus` FREE|SURCHARGE|CARRIER_ONLY, `quoteId: null`, `expiresAt: null`, money fields 0, `option: null` (also in CARRIER_ONLY, like PENDING), `review: {type: "SHIPPING_CHARGE", reasonCode}`, `support: null`.
- Precedence: zone first — PENDING/DENIED never carry a review.
- Presence: **`review` and `support` are always present in every quote response** (null when not applicable), including PENDING/DENIED. `freeShippingRemainingCents` (if approved, Q8) is the only optional key: integer ≥ 0, present only when the winning/available policy is `FREE_OVER_TOTAL` and not met, omitted otherwise.

### 10.4 D — ACK

Same as `DELIVERY_ZONE`: `expectedResolutionVersion`, `attemptId`, outcome `PROVIDER_ACCEPTED` | `PROVIDER_ACCEPTED_LATE` | `DELIVERY_UNKNOWN` | `STALE` (+ evidence), 24 h window; `STALE` covers a changed cart that could not resume.

### 10.5 E, F

`envio_revisado` Meta template is owned by the chatbot. `freeShippingRemainingCents` as in 10.3.

## 11. v1 decisions and plan (2026-12-03)

### 11.1 Owner answers

- **Q1** Largest support wins: `combine` is fixed to `MAX` (the field stays in the model for clarity; `SUM` is not offered).
- **Q2** `appliesTo.ownRouteSurcharge` configurable; seeded v1 = today: carrier **and** own-route surcharge.
- **Q3** `maxPerOrderCents` optional, **empty** at start.
- **Q4** `botEscalation` limits **empty** at start: the bot never escalates until the owner sets amounts.
- **Q5** Report in v1: `GET /shipping/support-policy/report?from&to&groupBy=day|channel|rule` → support granted by period, channel (POS / CHATBOT) and winning rule type, from charged sales' quote snapshots (+ count, total cost, total support, total charged).
- **Q8** Upsell in bot **and** POS: `freeShippingRemainingCents` = `minOrderTotalCents − merchandise net total` when the active policy has a `FREE_FROM_TOTAL` rule not yet met (integer > 0), omitted otherwise. Bot: optional key per §10.3. POS: inside each quote option's `support` block and in the draft `order.shipping` block.
- **Q6** (frontend) server-side presets on `PUT /sales/:id/shipping-charge` (§5.2).

### 11.2 Slices

| # | Slice | Delivers | Depends on |
|---|---|---|---|
| 1 | Model + engine + seed + permissions | `shipping_support_policies` (versioned, one active per tenant), `computeShippingSupport` (all rule types, MAX, caps, scope), seed v1 from env, `read:/manage:ShippingSupport`, `GET`/`PUT`/`versions`/`preview`; bot and POS quotes switch to the engine with **identical results** for the seeded v1 (differential test vs the old `computeShippingCredit`) and store the policy snapshot; no bot response change | — |
| 2 | POS | quote option `support {policyVersion, breakdown, cappedBy, freeShippingRemainingCents?}`, `order.shipping` support info, `PUT shipping-charge` presets (FREE/PERCENT/AMOUNT/DEFAULT) audited | 1 |
| 3 | Report | `GET /shipping/support-policy/report` (period, channel, rule) | 1 |
| 4 | Bot fields | `review` + `support` always present (null), `freeShippingRemainingCents` optional, `support.label` Spanish texts | 1 + **chatbot deploys acceptance first** (§9.3 step 2) |
| 5 | Bot escalation | `SHIPPING_CHARGE` human decision (create, read, resolve in the decisions UI → signed quote), approval window until `applyBefore`, same-pin re-quote returns the approved quote, ACK | 4 |

Slices 1–3 change nothing in the bot contract and can ship right away. Slices 4–5 wait for the chatbot's confirmation of step 2; the owner activates escalation limits only after slice 5 (Q4).

## 12. Frontend design review (2026-12-03) — wins over §2

1. `POST /shipping/support-policy/preview`: `read:ShippingSupport` only; optional body `policy` (draft, PUT shape) previews an unpublished draft, else the active policy.
2. `appliesTo` both false is accepted (= no support); PUT answers `warnings: ["NO_SUPPORT_APPLIES"]`.
3. Canonical «Sin apoyo»: `rules: [{type: "NONE"}]`; `rules: []` → `400 SUPPORT_POLICY_INVALID {field: "rules", rule: "EMPTY"}`.
4. `PUT` requires `expectedVersion`; mismatch → `409 POLICY_VERSION_CONFLICT {currentVersion, current}`.
5. Report (slice 3): `groupBy=rule` adds the groups `MANUAL_ADJUSTMENT` (manager presets / chargeCents; amount = computed charge − charged) and `NO_SUPPORT` (orders with shipping cost and zero support), with order counts.
6. Versions items: `{version, active, publishedAt, actor {id, name}|null, note, rules, appliesTo, maxPerOrderCents, botEscalation, changes: string[]}`; `changes` = short Spanish diff vs the previous version (v1 → «Versión inicial»).
