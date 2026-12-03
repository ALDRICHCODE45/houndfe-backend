# Bot shipping quotes: `review`, `support`, `freeShippingRemainingCents` and the `SHIPPING_CHARGE` decision

From: backend, shipping-support-policy T4 (slice 4) and T5 (slice 5, §6–§7). Contract `docs/proposals/shipping-support-policy.md` §9.2, §10, §11.1 Q4/Q8. Route details: `docs/shipping-quotes.md` §2.

Minimum chatbot builds (contract §9.3 step 2):

- `review` and `support`: chatbot main **6212304** or later. Older builds reject them even as `null`.
- The `SHIPPING_CHARGE` review variant and decision cycle (§6–§7): need the chatbot phase 2 (not in 6212304). The limits stay empty (owner Q4), so the backend never escalates until the owner sets them; set them only after the chatbot ships phase 2.
- `freeShippingRemainingCents`: chatbot main **6655db7** or later. 6212304 rejects a quote carrying it next to `support: null`, so the backend must not reach an environment whose bot is older than 6655db7 while a `FREE_FROM_TOTAL` rule can leave a remainder.

## 1. What changes on `POST /chatbot-api/shipping/quotes`

Every response (FREE, SURCHARGE, CARRIER_ONLY, PENDING, DENIED) now carries two more keys. They are **always present**:

| Key                          | Type                                                                                                               | When                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `review`                     | `{ type: "SHIPPING_CHARGE", reasonCode: "ORDER_OVER_LIMIT" \| "SUPPORT_OVER_LIMIT" } \| null`                      | Non-null only in the review variant (§6). `null` in every other response, PENDING / DENIED included.     |
| `support`                    | `{ policy: "PER_UNIT" \| "FREE_OVER_TOTAL" \| "PERCENT_OF_SHIPPING" \| "FIXED_PER_ORDER", label: string } \| null` | Non-null only when `creditCents > 0`. `null` in PENDING / DENIED, FREE zones and quotes with no support. |
| `freeShippingRemainingCents` | integer > 0                                                                                                        | **Optional**: present only per §3, otherwise the key is **omitted** (never `null`, never `0`).           |

Nothing else changes: the money fields, `option`, `eta`, `quoteId`, `expiresAt`, error codes and checkout verification keep their meaning. The stored quote and the checkout (`shippingQuote.quoteId`) are unaffected.

## 2. `support`

`policy` is the winning rule of the sucursal's active support policy (the largest support wins; rules never add up), mapped 1:1:

| Policy rule type  | `support.policy`      |
| ----------------- | --------------------- |
| `PER_PIECE`       | `PER_UNIT`            |
| `FREE_FROM_TOTAL` | `FREE_OVER_TOTAL`     |
| `PERCENT_OF_COST` | `PERCENT_OF_SHIPPING` |
| `FIXED_PER_ORDER` | `FIXED_PER_ORDER`     |

`label` is short Spanish text for the customer; show it verbatim. Labels never contain `*` or `_` (WhatsApp formatting) and put no space before `%` (WhatsApp would break the line there). Pesos as `$1,500` (thousands with `,`; centavos only when not whole, `$50.50`):

| Winning rule                                  | `label`                                              |
| --------------------------------------------- | ---------------------------------------------------- |
| `PER_PIECE` $120, unit price above $500       | `Apoyo de envío de $120 por pieza mayor a $500`      |
| `FREE_FROM_TOTAL` from $1,500                 | `Envío gratis por compra desde $1,500`               |
| `PERCENT_OF_COST` 50                          | `50% de descuento en el envío`                       |
| `FIXED_PER_ORDER` $50                         | `Apoyo de envío de $50`                              |
| any rule cut by the per-order cap (e.g. $100) | `Apoyo de envío de $100` (the amount actually given) |

- `FREE_FROM_TOTAL` applies when the merchandise total is **equal to or above** the threshold, hence «desde».
- When the support is cut only by the shipping cost (it covers the whole shipping), the label is the rule text.
- `support` is `null` when `creditCents` is `0`: no rule met, policy «Sin apoyo», the delivery type is out of the policy scope, FREE zone, or a per-order cap of $0.

## 3. `freeShippingRemainingCents` (upsell, owner Q8)

Present **only when all** hold:

1. the active policy has a `FREE_FROM_TOTAL` rule and the merchandise net total is below its threshold;
2. the shipment is paid and in the policy scope (not a FREE zone, not PENDING / DENIED, `appliesTo` covers carrier or own-route surcharge as applicable);
3. the value (`threshold − merchandise net total`) is an integer > 0;
4. `support` is `null` or `support.policy === "FREE_OVER_TOTAL"`.

Rule 4 is the backend's reading of «only when the winning/available policy is FREE_OVER_TOTAL»: the bot discards a quote carrying the key next to any other `support.policy`, so when another rule already gives support (e.g. `FIXED_PER_ORDER` $50) the key is **omitted** even if the free-shipping threshold is near. A met `FREE_FROM_TOTAL` has no remainder, so in practice the key appears only with `support: null`. **To confirm by the chatbot.**

The amount uses the bot repricing of the cart (customer price list, tiers, promotions), the same total the checkout charges. With a per-order cap set, reaching the threshold may still leave a charge (the cap limits the support); the label of that quote then says the amount.

## 4. Examples

SURCHARGE, `PER_PIECE` $120 / $500, two units of $600:

```json
{
  "quoteId": "shq_…",
  "expiresAt": "…",
  "zoneStatus": "SURCHARGE",
  "option": null,
  "eta": { "days": 2, "reason": null },
  "costCents": 30000,
  "creditCents": 24000,
  "customerChargeCents": 6000,
  "currency": "MXN",
  "review": null,
  "support": {
    "policy": "PER_UNIT",
    "label": "Apoyo de envío de $120 por pieza mayor a $500"
  }
}
```

SURCHARGE $90, only `FREE_FROM_TOTAL` $1,500, cart $1,200:

```json
{
  "quoteId": "shq_…",
  "expiresAt": "…",
  "zoneStatus": "SURCHARGE",
  "option": null,
  "eta": { "days": 2, "reason": null },
  "costCents": 9000,
  "creditCents": 0,
  "customerChargeCents": 9000,
  "currency": "MXN",
  "review": null,
  "support": null,
  "freeShippingRemainingCents": 30000
}
```

PENDING (DENIED identical with `"zoneStatus": "DENIED"`):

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

## 5. Code and tests

- `src/shipping/support/domain/bot-support.ts` (`botSupportFields`, labels and rule 4), unit spec `bot-support.spec.ts`.
- `src/chatbot-api/application/shipping-quote.service.ts` (response).
- Exact sorted key lists per variant: `src/chatbot-api/presentation/shipping-quotes.controller.integration.spec.ts` («exact bot keys per variant»).
- T5: `src/shipping/support/domain/shipping-charge-review.ts` (limits, pins, approved charge, window), `src/human-decisions/` (`shipping-charge-intake.request.ts`, `prisma-shipping-charge.repository.ts`, `dto/bot-shipping-charge.response.ts`, staff `shipping-charge-decisions.controller.ts`); integration `src/human-decisions/presentation/shipping-charge-cycle.integration.spec.ts`.

## 6. Escalation: the review variant (T5, contract §10.3)

When the sucursal's active support policy has `botEscalation` limits and the quote crosses one, `POST /chatbot-api/shipping/quotes` answers (HTTP 201, like every quote):

```json
{
  "quoteId": null,
  "expiresAt": null,
  "zoneStatus": "CARRIER_ONLY",
  "option": null,
  "eta": { "days": null, "reason": null },
  "costCents": 0,
  "creditCents": 0,
  "customerChargeCents": 0,
  "currency": "MXN",
  "review": { "type": "SHIPPING_CHARGE", "reasonCode": "ORDER_OVER_LIMIT" },
  "support": null
}
```

- `reasonCode`: `ORDER_OVER_LIMIT` when the merchandise total (bot repricing, the same total the checkout charges) is **above** `orderTotalAboveCents`; otherwise `SUPPORT_OVER_LIMIT` when the computed support is **above** `supportAboveCents`. The order limit is checked first.
- `zoneStatus` is kept (`FREE` | `SURCHARGE` | `CARRIER_ONLY`); `option` is `null` also in CARRIER_ONLY; nothing is stored; `freeShippingRemainingCents` is never present.
- PENDING / DENIED never carry a review (zone first). A null limit never escalates; both are null today (owner Q4).
- **Approved pins**: while an APPROVED decision for the same pins is inside its `applyBefore`, the same request returns a **fresh signed quote** at the approved customer charge (`review: null`, `support: null`) instead of escalating. Pins = `phoneCountryCode` + `phone`, the lines (order ignored, ids case-insensitive), the destination (the same `shippingAddressId` **and** that saved address's postal code, state, municipality and neighborhood as they are when quoting — editing the address voids the approval; or the same loose place compared like the checkout binding: accents, case and spaces ignored) and the merchandise total (equal to the decision's `expectedTotalCents`). Any change → normal rules (it may escalate again). After `applyBefore` the approval is void.
- On the fresh quote the cost may differ (CARRIER_ONLY is re-quoted). While it is **≤ the approved cost** the customer charge stays the approved one, capped by the cost, and the store absorbs the rest (`creditCents = costCents − customerChargeCents`, never more than the approved support). When it is **above the approved cost** the approval is not reused: normal rules apply, so the quote answers the review variant again (when a limit is crossed) and the intake accepts a **new** decision for the same pins (`201`).
- A shipment that costs 0 (FREE zone) never escalates: no review variant, and the intake answers `422 SHIPPING_CHARGE_REVIEW_NOT_REQUIRED`.

## 7. The `SHIPPING_CHARGE` decision (T5, contract §10.1, §10.2, §10.4; inbox wrapper T5b)

Same routes, scopes, envelope and conventions as `DELIVERY_ZONE`. Since T5b (chatbot decision of 2026-12-03, task log L21) it is a **wrapped subtype of the unified human-requests inbox, exactly like `DELIVERY_ZONE`**: the bot creates it through `POST /chatbot-api/requests` (§7.0), staff resolve it from the inbox, and the answer also reaches the feed (§7.4). The bot still polls `GET /chatbot-api/human-decisions/:id` (§7.2) with the `legacy.id` of the create answer.

### 7.0 Create through the inbox — `POST /chatbot-api/requests` (`requests:create`) — preferred

The same call as a `DELIVERY_ZONE` (docs/chatbot-handoff/chatbot-requests-bot-contract.md, `POST /chatbot-api/requests`): the common envelope with `subtype: "SHIPPING_CHARGE"` and `detail` = **exactly the body of §7.1** (including its own `sourceRequestId`, which must equal the envelope's and the `X-Idempotency-Key`, and `type: "SHIPPING_CHARGE"`), validated by the same parser. A `customer` in the envelope must be the same number as the detail's phone (else `400`). `summary` defaults to «Revisión de cobro de envío».

```json
{
  "sourceRequestId": "5d0c4c3e-8a43-4d52-9f6a-2c1b7e9a1f10",
  "subtype": "SHIPPING_CHARGE",
  "customer": { "phoneCountryCode": "52", "phone": "5512345678" },
  "triggerWaMessageId": "wamid.…",
  "detail": {
    "sourceRequestId": "5d0c4c3e-8a43-4d52-9f6a-2c1b7e9a1f10",
    "type": "SHIPPING_CHARGE",
    "phoneCountryCode": "52",
    "phone": "5512345678",
    "conversationRef": "wa:5215512345678",
    "lastCustomerMessageAt": "2026-12-03T17:30:00.000Z",
    "items": [{ "productId": "uuid", "quantity": 2 }],
    "destination": {
      "zipCode": "64000",
      "state": "Nuevo León",
      "municipality": "Monterrey",
      "neighborhood": "Centro"
    },
    "expectedTotalCents": 120000
  }
}
```

The review row and its inbox request are created in **one transaction** (a rejected request leaves neither). Answer:

| Answer                                                                                                | When                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `201 {id, folio, status: "NEW", outcome: "CREATED", mergedIntoId: null, businessHours: null, legacy}` | created; `legacy` = the §7.2 body (poll `legacy.id`)                                                                                                                                                                                                                                                |
| `200 … outcome: "REPLAYED"`                                                                           | same key, same body                                                                                                                                                                                                                                                                                 |
| `200 … outcome: "MERGED", mergedIntoId: <request id>, legacy`                                         | another PENDING review has the same phone and pins (contract §10.2 «200 with the existing one»): nothing new is created, the answer is **that review's request** and `legacy` is **that review** (poll its id). Stored by key: a retry answers the same, another body is `409 IDEMPOTENCY_CONFLICT` |
| `200 {id: null, folio: null, status: "RESOLVED", outcome: "CREATED", legacy}`                         | rare: that existing review's request was already cancelled by the customer while the review stays PENDING; there is no request to merge into, poll `legacy.id`                                                                                                                                      |

Errors use the **request envelope** `{statusCode, code, message, ...details}` (same field set as every `POST /chatbot-api/requests` error):

- the wrapper's own, identical to `DELIVERY_ZONE`: `400 VALIDATION_ERROR` (envelope, detail or a key mismatch), `409 IDEMPOTENCY_CONFLICT`, `409 CUSTOMER_OPEN_LIMIT {limit, open}`, `429 CUSTOMER_RATE_LIMITED {limit}` + `Retry-After`, `409 VERSION_CONFLICT`, `429 RATE_LIMITED`, `401` / `403 INSUFFICIENT_SCOPE` / `403 FORBIDDEN`;
- the T5 codes of §7.1 with the **same HTTP status and details**, under `code`: `422 SHIPPING_CHARGE_REVIEW_NOT_REQUIRED`, `422 EXPECTED_TOTAL_MISMATCH {currentTotalCents}`, `422 DELIVERY_ZONE_DENIED`, `404 PRODUCT_NOT_FOUND`, `404 VARIANT_NOT_FOUND`, `404 SHIPPING_ADDRESS_NOT_FOUND`, `409 CUSTOMER_PHONE_AMBIGUOUS`, `422 SHIPPING_ADDRESS_INCOMPLETE`, `422 SHIPPING_ORIGIN_NOT_CONFIGURED`, `422 PACKAGING_DATA_MISSING`, `422 NO_SHIPPING_BOX_FITS`, `503 SHIPPING_QUOTE_UNAVAILABLE`. Example: `{"statusCode":422,"code":"EXPECTED_TOTAL_MISMATCH","message":"The merchandise total changed","currentTotalCents":118000}`.

Cancel: `POST /chatbot-api/requests/:id/cancel` closes only the request, like every wrapped decision; the review stays PENDING and the staff may still resolve it (then drop your tracking of `legacy.id` and ignore its later outcome).

### 7.1 Create — `POST /chatbot-api/human-decisions` (`human-decisions:create`) — still accepted

Unchanged; since T5b the review it creates is also wrapped in an inbox request (without the bot envelope's customer/summary), so staff see it in the inbox either way.

`X-Idempotency-Key` must equal `sourceRequestId` (raw bytes). Body, exactly these keys:

```json
{
  "sourceRequestId": "uuid",
  "type": "SHIPPING_CHARGE",
  "phoneCountryCode": "52",
  "phone": "5512345678",
  "conversationRef": "wa:…",
  "lastCustomerMessageAt": "2026-12-03T17:30:00.000Z",
  "items": [
    { "productId": "uuid", "variantId": "uuid|null (optional)", "quantity": 2 }
  ],
  "destination": {
    "zipCode": "64000",
    "state": "Nuevo León",
    "municipality": "Monterrey",
    "neighborhood": "Centro"
  },
  "expectedTotalCents": 120000
}
```

`destination` is `{shippingAddressId}` **or** the four place fields, as in the quote request. `items` as in the quote (one line per product/variant). `expectedTotalCents` = the merchandise total the bot saw (not the shipping).

| Answer                                            | When                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `201` + decision (PENDING)                        | created                                                                                                                                                                                                                                                                                 |
| `200` + the same decision                         | same `sourceRequestId` and same body                                                                                                                                                                                                                                                    |
| `200` + **the existing** decision                 | another PENDING decision has the same phone and pins (no 409)                                                                                                                                                                                                                           |
| `409 IDEMPOTENCY_CONFLICT`                        | same `sourceRequestId`, different body                                                                                                                                                                                                                                                  |
| `400 VALIDATION_ERROR`                            | body or header invalid (also a repeated product/variant line or a mixed destination)                                                                                                                                                                                                    |
| `422 SHIPPING_CHARGE_REVIEW_NOT_REQUIRED`         | the pins no longer cross a limit, a reusable approval for them is live (cost ≤ approved cost), the shipment costs 0 (FREE) or the zone is PENDING — quote normally                                                                                                                      |
| `422 EXPECTED_TOTAL_MISMATCH {currentTotalCents}` | the cart total changed                                                                                                                                                                                                                                                                  |
| `422 DELIVERY_ZONE_DENIED`                        | the zone is DENIED                                                                                                                                                                                                                                                                      |
| quote codes, same meaning                         | `404 PRODUCT_NOT_FOUND`, `404 VARIANT_NOT_FOUND`, `404 SHIPPING_ADDRESS_NOT_FOUND`, `409 CUSTOMER_PHONE_AMBIGUOUS`, `422 SHIPPING_ADDRESS_INCOMPLETE`, `422 SHIPPING_ORIGIN_NOT_CONFIGURED`, `422 PACKAGING_DATA_MISSING`, `422 NO_SHIPPING_BOX_FITS`, `503 SHIPPING_QUOTE_UNAVAILABLE` |

Errors use the **shipping envelope** of the quote route: `{statusCode, error, message, ...details}` (e.g. `{"statusCode":422,"error":"EXPECTED_TOTAL_MISMATCH","message":"…","currentTotalCents":118000}`). Auth errors before the body is read (401/403/429) keep the human-decision envelope.

### 7.2 Read — `GET /chatbot-api/human-decisions/:id` (`human-decisions:read`)

`Cache-Control: no-store`. Phone, conversation reference, reviewer and credentials never appear. The create answers the same body.

```json
{
  "id": "uuid",
  "sourceRequestId": "uuid",
  "type": "SHIPPING_CHARGE",
  "status": "PENDING",
  "version": 1,
  "createdAt": "…",
  "decisionId": "uuid (= id)",
  "snapshot": {
    "branchName": "Sucursal Centro",
    "reasonCode": "ORDER_OVER_LIMIT",
    "expectedTotalCents": 120000,
    "items": [{ "productId": "uuid", "variantId": null, "quantity": 2 }],
    "destination": {
      "zipCode": "64000",
      "state": "Nuevo León",
      "municipality": "Monterrey",
      "neighborhood": "Centro"
    }
  },
  "resolution": null,
  "applyBefore": null
}
```

RESOLVED (`version: 2`, `applyBefore = resolvedAt + 24 h`):

```json
{
  "source": "REVIEW",
  "outcome": "APPROVED",
  "resolvedAt": "…",
  "zoneStatus": "CARRIER_ONLY",
  "quoteId": "shq_…",
  "expiresAt": "…",
  "costCents": 30000,
  "creditCents": 25000,
  "customerChargeCents": 5000,
  "currency": "MXN",
  "option": { "carrier": "Alpha", "service": "standard", "etaDays": 4 },
  "eta": { "days": 4, "reason": null },
  "support": null
}
```

```json
{ "source": "REVIEW", "outcome": "REJECTED", "resolvedAt": "…" }
```

- APPROVED: `quoteId` is a real bot quote bound to the phone and pins; use it at checkout like any quote (`shippingQuote.quoteId`). `option` is `null` in FREE / SURCHARGE and present in CARRIER_ONLY. `support` is `null` (a person decided the amount, no policy label applies). The quote may expire before `applyBefore` (carrier rate validity): re-quote with the same pins (§6) to get a fresh one.
- REJECTED: money and quote keys are **omitted**. Offer store pickup or a human.

### 7.3 ACK — `POST /chatbot-api/human-decisions/:id/application-outcome` (`human-decisions:ack`)

Identical to `DELIVERY_ZONE`: `expectedResolutionVersion: 2`, `attemptId`, outcome `PROVIDER_ACCEPTED` | `PROVIDER_ACCEPTED_LATE` | `DELIVERY_UNKNOWN` | `STALE` (+ evidence), window `[resolvedAt, resolvedAt + 24 h)`, one terminal outcome per decision, exact replay 200, another attempt `409 OUTCOME_ALREADY_RECORDED`, changed evidence `409 IDEMPOTENCY_CONFLICT`. `STALE` covers a changed cart that could not resume.

### 7.4 Inbox and feed (T5b)

Staff resolve the review from the unified inbox (`APPROVE_SHIPPING_CHARGE` with the approved amount / `REJECT_SHIPPING_CHARGE`) or from the T5 screen (`/shipping-charge-decisions`, frontend handoff 42). Both run the **same** resolve: §7.2 then reads `RESOLVED`, `version: 2`, the same `resolution` and `applyBefore = resolvedAt + 24 h`, whichever screen was used.

Each resolution also writes one feed item, like every wrapped decision (`request.answered`, `kind: "DECISION"`):

```json
{
  "kind": "DECISION",
  "subtype": "SHIPPING_CHARGE",
  "action": "APPROVE_SHIPPING_CHARGE",
  "legacyId": "<review id>",
  "text": "Revisamos el envío de su pedido: el cargo de envío es de $90.00 MXN.",
  "prefix": null,
  "customerChargeCents": 9000
}
```

```json
{
  "kind": "DECISION",
  "subtype": "SHIPPING_CHARGE",
  "action": "REJECT_SHIPPING_CHARGE",
  "legacyId": "<review id>",
  "text": "Revisamos el envío de su pedido y por ahora no podemos ajustar el cargo de envío.",
  "prefix": null
}
```

`customerChargeCents` is present only on an approval (`0` = free shipping; the text then never shows `$0.00`). The quote itself (`quoteId`, option, ETA) is **not** in the item: read it from §7.2. As agreed (L21), the bot treats §7.2 as the source of truth; a parser that does not handle this subtype/action closes the delivery as `STALE` without messaging the customer, which is fine.
