# Bot shipping quotes: `review`, `support`, `freeShippingRemainingCents`

From: backend, shipping-support-policy T4 (slice 4). Contract `docs/proposals/shipping-support-policy.md` §9.2, §10.3, §11.1 Q8. Route details: `docs/shipping-quotes.md` §2.

Precondition met: chatbot main 6212304 accepts these keys (contract §9.3 step 2). The backend must not reach an environment whose bot runs an older build: the old DTO rejects `review` / `support` even as `null`.

## 1. What changes on `POST /chatbot-api/shipping/quotes`

Every response (FREE, SURCHARGE, CARRIER_ONLY, PENDING, DENIED) now carries two more keys. They are **always present**:

| Key                          | Type                                                                                                               | When                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `review`                     | `null`                                                                                                             | Always `null` in this slice. The `SHIPPING_CHARGE` review variant arrives with slice 5 (T5).             |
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

`label` is short Spanish text for the customer; show it verbatim. Pesos as `$1,500` (thousands with `,`; centavos only when not whole, `$50.50`):

| Winning rule                                  | `label`                                              |
| --------------------------------------------- | ---------------------------------------------------- |
| `PER_PIECE` $120, unit price above $500       | `Apoyo de envío de $120 por pieza mayor a $500`      |
| `FREE_FROM_TOTAL` from $1,500                 | `Envío gratis por compra desde $1,500`               |
| `PERCENT_OF_COST` 50                          | `50 % de descuento en el envío`                      |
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
