# 41 — Shipping support («apoyo de envío») in the POS

Contract: `docs/proposals/shipping-support-policy.md` v1 (§5, §11.1 Q6 / Q8). Slice 2 of the contract (§11.2). Builds on `40-shipping-support-policy-config.md` (policy, rule types, engine) and `35-pos-orders-slice2-quote.md` (quote, selection, charge routes).

Everything here is **additive**: every existing key keeps its name, type and meaning. The chatbot quote response does **not** change in this slice.

## 1. `support` block

Shape used by every quote option, the own-route block and `order.shipping`:

```json
{
  "policyVersion": 3,
  "breakdown": [
    {
      "type": "PER_PIECE",
      "amountCents": 24000,
      "applies": true,
      "rule": {
        "amountCents": 12000,
        "minUnitPriceCents": 50000,
        "qualifyingUnits": 2
      }
    },
    {
      "type": "FREE_FROM_TOTAL",
      "amountCents": 0,
      "applies": true,
      "rule": { "minOrderTotalCents": 150000 }
    }
  ],
  "winningRule": "PER_PIECE",
  "cappedBy": null,
  "freeShippingRemainingCents": 30000
}
```

- `policyVersion`: the support policy version that priced this option (a published version only applies to new quotes; an existing quote keeps its snapshot).
- `breakdown`: every rule of that version in policy order with what it gives **before** MAX and caps. `applies: false` when the policy does not cover this delivery (carrier with `appliesTo.carrier: false`, own-route surcharge with `appliesTo.ownRouteSurcharge: false`); then `amountCents` is informative and `creditCents` is 0.
- `breakdown[].rule` (additive, L16): the parameters of that rule **in the policy version that priced the option** (not the active one), stored with the quote. Use them for «Por qué este apoyo» instead of the current policy:

  | `type`            | `rule`                                                                                                                                                                        |
  | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `PER_PIECE`       | `{ "amountCents", "minUnitPriceCents", "qualifyingUnits" }` — `qualifyingUnits` = Σ quantity of the lines whose net unit price (after discounts) is **> `minUnitPriceCents`** |
  | `FREE_FROM_TOTAL` | `{ "minOrderTotalCents" }` → «Envío gratis desde $1,500»                                                                                                                      |
  | `PERCENT_OF_COST` | `{ "percent" }` → «50 % del envío»                                                                                                                                            |
  | `FIXED_PER_ORDER` | `{ "amountCents" }` → «$100 por pedido»                                                                                                                                       |
  | `NONE`            | `null`                                                                                                                                                                        |

  `rule` is `null` on a quote stored before this change (or a `NONE` row): fall back to the type alone («Envío gratis por monto mínimo») and never print a `$0.00` threshold. Example: «2 piezas mayores a $500 × $120 = $240». Present also when `applies: false`. The chatbot never receives it.

- `winningRule`: the rule that won the MAX (first on ties); `null` when the applied support (`creditCents`) is 0.
- `cappedBy`: `null` | `"COST"` (support limited to the shipping cost) | `"MAX_PER_ORDER"` (limited by the policy's cap).
- `freeShippingRemainingCents` (owner Q8 upsell): merchandise still missing to reach an unmet `FREE_FROM_TOTAL` rule (the smallest if there are several); `null` otherwise — also when support does not apply or the shipment costs 0 (FREE zone). Suggested text: «Le faltan $300 para envío gratis».
- The money is still in the option's `creditCents` (support applied) and `customerChargeCents` (= `costCents − creditCents`); `support` explains it («Apoyo $120 × 2 piezas», «Tope: costo del envío»).
- The block is `null` only for a quote stored before the support policy existed (re-quote to get it).

## 2. `POST /sales/:id/shipping-quotes`

Each item of `options[]` and the `ownRoute` block (when not `null`) gain `support`:

```json
{
  "ownRoute": {
    "costCents": 9000,
    "creditCents": 9000,
    "customerChargeCents": 0,
    "support": {
      "policyVersion": 1,
      "breakdown": [
        {
          "type": "PER_PIECE",
          "amountCents": 24000,
          "applies": true,
          "rule": {
            "amountCents": 12000,
            "minUnitPriceCents": 50000,
            "qualifyingUnits": 2
          }
        }
      ],
      "winningRule": "PER_PIECE",
      "cappedBy": "COST",
      "freeShippingRemainingCents": null
    }
  },
  "options": [
    {
      "optionId": "opt_1",
      "provider": "ENVIOS_PERROS",
      "carrier": "Estafeta",
      "service": "Económica",
      "etaDays": 3,
      "costCents": 15000,
      "insuranceCostCents": 2500,
      "creditCents": 15000,
      "customerChargeCents": 0,
      "pickup": { "…": "unchanged" },
      "recommended": true,
      "support": {
        "policyVersion": 1,
        "breakdown": [
          {
            "type": "PER_PIECE",
            "amountCents": 24000,
            "applies": true,
            "rule": {
              "amountCents": 12000,
              "minUnitPriceCents": 50000,
              "qualifyingUnits": 2
            }
          }
        ],
        "winningRule": "PER_PIECE",
        "cappedBy": "COST",
        "freeShippingRemainingCents": null
      }
    }
  ]
}
```

Each option has its own block (the cost differs per option, so caps and amounts may differ). Insurance is never covered by the policy support.

## 3. Draft and detail reads: `order.shipping`

`GET /sales/drafts`, `GET /sales/drafts/:id`, `GET /sales/:id` and the kept selection of `PUT /sales/:id/fulfillment` — `order.shipping` gains:

| Key                          | Type                      | Meaning                                                                                                                       |
| ---------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `support`                    | `support` block \| `null` | The **selected** option's snapshot (own route: the own-route snapshot). `null` without a selection or for a pre-policy quote. |
| `freeShippingRemainingCents` | integer \| `null`         | Same value as `support.freeShippingRemainingCents`; `null` when not applicable.                                               |

## 4. `PUT /sales/:id/shipping-charge` — presets (owner / frontend Q6)

Same route, permission (`update:ShippingCharge`, manager), draft-only rule and audit as today. The body is now **either**:

```json
{ "chargeCents": 1000, "reason": "Cliente frecuente" }
```

(unchanged) **or**:

```json
{ "preset": "PERCENT", "value": 50, "reason": "Apoyo del 50 %" }
```

Owner decision «B: solo sobre el envío»: presets apply to the **shipping only**; the insurance the customer pays is kept on top.

- `cost` = the selected option's provider `costCents` (shipping only, **without** insurance). Own route: the own-route `costCents` (the zone surcharge; FREE zone 0).
- `insurance` = the option's `insuranceCostCents` when the insurance is charged to the customer (`insurance.chargeToCustomer: true`), else `0` (no insurance, or absorbed by the store; always `0` on own route).

| `preset`  | `value`                                      | New `shippingChargeCents`                                        |
| --------- | -------------------------------------------- | ---------------------------------------------------------------- |
| `FREE`    | absent / `null`                              | `insurance` («Envío gratis»; `0` without charged insurance)      |
| `PERCENT` | integer 1–100 (% the store absorbs)          | `round(cost × (100 − value) / 100) + insurance` (half rounds up) |
| `AMOUNT`  | integer cents 0–100,000,000 (support amount) | `max(0, cost − value) + insurance`                               |
| `DEFAULT` | absent / `null`                              | `computedChargeCents` (back to the policy support)               |

Example: FedEx `costCents` 30000, no insurance, `computedChargeCents` 6000 → `PERCENT 50` → 15000; `AMOUNT 10000` → 20000; `FREE` → 0; `DEFAULT` → 6000.

Example with insurance charged to the customer: Estafeta `costCents` 15000, `insuranceCostCents` 2500 → `PERCENT 50` → 7500 + 2500 = 10000; `AMOUNT 20000` → 0 + 2500 = 2500; `FREE` → 2500 (the customer still pays the insurance). Suggested text: «Envío gratis · seguro $25 a cargo del cliente».

- `reason` 3–200 chars (trimmed) as today.
- `200`: same shape as before; `adjustment` additionally carries `preset` and `value` (`null` for FREE / DEFAULT) when a preset was sent: `adjustment: { previousCents, newCents, computedCents, reason, userId, userName, createdAt, preset, value }`. A `chargeCents` request answers `adjustment: { previousCents, newCents, computedCents, reason, userId, userName, createdAt }`.
  - `userName` / `createdAt` (additive): same source and format as the draft `order.shipping.adjustments[]` row — `userName` is the actor's name as a member of the tenant (`null` if the user is not a member), `createdAt` is the ISO timestamp of the persisted audit row (identical to that row's `createdAt` in `order.shipping.adjustments[]`). The order summary can render «{userName} · {hora}» straight from the `PUT` answer without re-reading the draft.
  - The same two fields are added to the `adjustment` of the confirmed-order carrier re-selection answer (`PUT /sales/:id/shipping-selection`, `adjustment.kind: "OPTION_CHANGE"`). The `unchanged: true` and clearing-`DEFAULT` answers still have no `adjustment` key.
- Audit: a `CHARGE` row as today with `details: { preset, value }`.
- **No-op** (additive): when the resulting charge equals the current `shippingChargeCents` (preset **or** `chargeCents` mode, e.g. `DEFAULT` while already on the computed charge, or `FREE` twice), the answer is still `200` with the usual body plus `unchanged: true` and **no** `adjustment` key; nothing is written (no audit row, the sale is not updated). Validation (body, `reason`, selection, draft-only, stale quote) still runs first. Every other `200` carries `unchanged: false`. Suggested text: «El cargo ya era $60.00; sin cambios».
- **`DEFAULT` always clears an active adjustment** (S7, exception to the no-op): when the draft has an active manager adjustment, `DEFAULT` clears it **even if its amount already equals `computedChargeCents`** (e.g. the manager saved `chargeCents: 6000` and the policy gives 6000). Answer: `200` with the usual body, `unchanged: false`, **no** `adjustment` key; one audit `CHARGE` row is written with `previousCents` = `newCents` = the charge, `computedCents`, the `reason` and `details: { preset: "DEFAULT", value: null }` (that row marks the reset). The sale is not updated (the charge does not move). Only `DEFAULT` does this: an equal `chargeCents` save, or another preset resolving to the same amount, stays the no-op above (`unchanged: true`, not rejected). Without an active adjustment `DEFAULT` on the computed charge is the plain no-op.
  - «Active adjustment» = the charge differs from `computedChargeCents`, **or** the newest `CHARGE` row in `shipping.adjustments` is a manager adjustment (not a system reset and not a `DEFAULT` preset) whose `newCents` is the current charge and whose `computedCents` is the current computed charge. After the clearing `DEFAULT`, the order is no longer adjusted (a second `DEFAULT` answers `unchanged: true`). Note: `shipping.adjustments` items do not carry `details` / `computedCents`, so the UI cannot tell a `DEFAULT` row from a manual one there; after a `DEFAULT` answer with `unchanged: false` and no `adjustment`, show the order as not adjusted. System reset rows are identified server-side by a structured marker, not by their reason text: a manager `reason` that happens to read `Reset: new quote` is still a manager adjustment. The UI should not infer «reset» from the reason text either.
- «Volver al predeterminado» can be `DEFAULT` (audited) or re-selecting the option (resets the adjustment, as today).
- A new quote or selection still resets any adjustment (preset or not) to the computed charge. This includes an active manager adjustment whose amount already equals the computed charge: a system `CHARGE` row is written (`previousCents` = `newCents` = the charge; reason `Reset: new quote` / `Reset: new selection`) and the charge does not move. After that, `DEFAULT` is the plain no-op (`unchanged: true`, no audit row).

### 4.1 Errors

**`400 SHIPPING_CHARGE_PRESET_INVALID`** — `{ statusCode: 400, error: "SHIPPING_CHARGE_PRESET_INVALID", code: "SHIPPING_CHARGE_PRESET_INVALID", message, details: { field, rule } }`. Nothing is written.

| `field`  | `rule`         | When                                                                   |
| -------- | -------------- | ---------------------------------------------------------------------- |
| `body`   | `REQUIRED`     | neither `chargeCents` nor `preset` (`preset: null` counts as absent)   |
| `body`   | `EXCLUSIVE`    | both `chargeCents` (even `null`) and `preset`                          |
| `preset` | `REQUIRED`     | `preset` is not a string                                               |
| `preset` | `OUT_OF_RANGE` | not one of `FREE`, `PERCENT`, `AMOUNT`, `DEFAULT` (case-sensitive)     |
| `value`  | `REQUIRED`     | missing, `null` or not a number for `PERCENT` / `AMOUNT` (e.g. `"50"`) |
| `value`  | `NEGATIVE`     | negative                                                               |
| `value`  | `OUT_OF_RANGE` | not an integer; `PERCENT` outside 1–100; `AMOUNT` above 100,000,000    |
| `value`  | `NOT_ALLOWED`  | a non-null `value` with `FREE` / `DEFAULT`                             |

Order of checks: `403` without `update:ShippingCharge` (route guard) → `404 SALE_NOT_FOUND` → `409 SALE_NOT_DRAFT {status}` → `400 SHIPPING_CHARGE_PRESET_INVALID` / `422 SHIPPING_CHARGE_INVALID {min}` (`chargeCents` only, unchanged) → `422 ADJUSTMENT_REASON_REQUIRED` → `422 SHIPPING_SELECTION_REQUIRED` → `404 SHIPPING_QUOTE_NOT_FOUND` → `409 SHIPPING_QUOTE_EXPIRED` → `409 SHIPPING_QUOTE_STALE {changed}`. Unknown body keys are still the standard `400` of the validation pipe. Presets, like `chargeCents`, apply to drafts only.
