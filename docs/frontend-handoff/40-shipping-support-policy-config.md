# 40 — Shipping support policy («apoyo de envío»): settings screen

Contract: `docs/proposals/shipping-support-policy.md` v1 (§1, §2, §4, §8, §11.1) plus the frontend design decided on 2026-12-03 (this document is the source of truth for the shapes). Slice 1 of the contract (§11.2): model, engine, seed, permissions and the four routes below.

**Behaviour on day one is identical.** Every sucursal gets **version 1** the first time anything reads its policy (this screen, a POS quote or a bot quote): the former fixed rule `PER_PIECE` $120 per piece whose net price is above $500, applied to carrier **and** own-route surcharge, no cap, no bot escalation, note «Migrado de la regla fija». POS and bot quotes now use the active policy; with version 1 every `creditCents` / `customerChargeCents` is the same as before (differential test). The POS quote response and the bot quote response are **unchanged** in this slice (the POS `support` block comes in slice 2).

## 1. Permissions (owner D4 «nada por rol, todo por permiso»)

| Permission               | Grants                                                     |
| ------------------------ | ---------------------------------------------------------- |
| `read:ShippingSupport`   | `GET` policy / versions / report, `POST` preview           |
| `manage:ShippingSupport` | `PUT` (publish a version); CASL `manage` also implies read |

No role gets them by default: only Admin (`manage:all`). The owner assigns them in the roles screen. Without the permission: `403`.

## 2. `PolicyView`

```json
{
  "id": "3f0c…",
  "version": 3,
  "active": true,
  "publishedAt": "2026-12-03T17:20:00.000Z",
  "actor": { "id": "user-uuid", "name": "Ana López" },
  "note": "Temporada navideña",
  "rules": [
    { "type": "PER_PIECE", "amountCents": 12000, "minUnitPriceCents": 50000 },
    { "type": "FREE_FROM_TOTAL", "minOrderTotalCents": 150000 }
  ],
  "combine": "MAX",
  "appliesTo": { "carrier": true, "ownRouteSurcharge": true },
  "maxPerOrderCents": null,
  "botEscalation": { "orderTotalAboveCents": null, "supportAboveCents": null }
}
```

- `actor` is `null` for the seeded version 1 (no person published it) or when the user no longer exists. `note` may be `null`.
- `rules` items, exactly one of:

| `type`            | Fields                             | Support                                                                                              | Suggested label               |
| ----------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------- |
| `PER_PIECE`       | `amountCents`, `minUnitPriceCents` | `amountCents ×` units whose **net** unit price (after discounts) is **strictly above** the threshold | «$120 por pieza mayor a $500» |
| `FREE_FROM_TOTAL` | `minOrderTotalCents`               | the whole shipping cost when the merchandise net total is **≥** the threshold                        | «Envío gratis desde $1,500»   |
| `PERCENT_OF_COST` | `percent` (1–100)                  | `round(cost × percent / 100)`                                                                        | «50 % del envío»              |
| `FIXED_PER_ORDER` | `amountCents`                      | `amountCents`                                                                                        | «$100 por pedido»             |
| `NONE`            | —                                  | 0 — the canonical «Sin apoyo»; only valid alone                                                      | «Sin apoyo»                   |

- `combine` is always `"MAX"` (owner Q1): with several rules the customer gets the **largest** support, they never add up.
- Caps, in this order: support ≤ shipping cost (never pay the customer to ship), then ≤ `maxPerOrderCents` when set (owner Q3: empty at start).
- `appliesTo.carrier` = paquetería; `appliesTo.ownRouteSurcharge` = recargo de reparto propio (SURCHARGE zones). A FREE zone costs 0 anyway. Insurance is never covered.
- `botEscalation` limits are stored now (owner Q4: empty at start) and only used by the preview (`wouldEscalateBot`); the bot does not escalate until a later slice.
- Amounts are integer cents; max 100,000,000 (= $1,000,000).

## 3. `GET /shipping/support-policy` — `read:ShippingSupport`

`200` → `PolicyView` (the active version). `Cache-Control: no-store`. Never `404`: the first read creates version 1.

## 4. `PUT /shipping/support-policy` — `manage:ShippingSupport`

Publishes a **new** version (versions are immutable; an edit is a new version and the previous one becomes inactive). Body:

```json
{
  "expectedVersion": 3,
  "note": "Temporada navideña",
  "rules": [{ "type": "FIXED_PER_ORDER", "amountCents": 10000 }],
  "appliesTo": { "carrier": true, "ownRouteSurcharge": false },
  "maxPerOrderCents": 50000,
  "botEscalation": { "orderTotalAboveCents": null, "supportAboveCents": null }
}
```

- `expectedVersion` (required): the active `version` the editor started from.
- `note` (optional, ≤ 500 characters, trimmed; blank → `null`), `maxPerOrderCents` (optional, `null` = no cap), `botEscalation` (optional; each limit `null` = none). `combine` may be omitted or sent as `"MAX"`.
- Unknown keys are **ignored** (sending a whole `PolicyView` back is fine: `id`, `version`, `publishedAt`, `actor`, `active` are ignored).

`200` →

```json
{ "policy": { "…": "PolicyView of the new version" }, "warnings": [] }
```

- `warnings: ["NO_SUPPORT_APPLIES"]` when `appliesTo.carrier` and `appliesTo.ownRouteSurcharge` are both `false` — accepted (equivalent to no support), show «Este apoyo no aplica a ningún envío».

### 4.1 Errors

**`400 SUPPORT_POLICY_INVALID`** — `{ statusCode: 400, error: "SUPPORT_POLICY_INVALID", code: "SUPPORT_POLICY_INVALID", message, details: { field, rule } }`. Nothing is published.

`field` is a path: `body`, `expectedVersion`, `rules`, `rules[1].type`, `rules[0].amountCents`, `rules[0].minUnitPriceCents`, `rules[0].minOrderTotalCents`, `rules[0].percent`, `combine`, `appliesTo`, `appliesTo.carrier`, `appliesTo.ownRouteSurcharge`, `maxPerOrderCents`, `botEscalation`, `botEscalation.orderTotalAboveCents`, `botEscalation.supportAboveCents`, `note` (preview adds `lines`, `lines[i].netUnitPriceCents`, `lines[i].quantity`, `shippingCostCents`, `zoneType` and the same policy paths prefixed with `policy.`; versions uses `limit`).

| `rule`           | When                                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `REQUIRED`       | missing, `null` where not allowed, or the wrong JSON type (e.g. `"100"` instead of `100`, `appliesTo.carrier: "yes"`)                                                    |
| `EMPTY`          | `rules: []` — use `[{ "type": "NONE" }]` for «Sin apoyo»                                                                                                                 |
| `NONE_NOT_ALONE` | `NONE` together with another rule                                                                                                                                        |
| `DUPLICATE_TYPE` | the same rule type twice (`field` = the second one)                                                                                                                      |
| `NEGATIVE`       | a negative number                                                                                                                                                        |
| `OUT_OF_RANGE`   | not an integer, above 100,000,000, `percent` outside 1–100, `expectedVersion` < 1, unknown rule `type`, `combine` ≠ `"MAX"`, more than 10 rules, `note` > 500 characters |

**`409 POLICY_VERSION_CONFLICT`** — someone published since the editor loaded: `details: { currentVersion: 4, current: PolicyView }`. Nothing is published. Show «Alguien cambió el apoyo de envío mientras editabas» with `current`, and let the user re-apply on top of it (send `expectedVersion: currentVersion`). Checked inside the publish transaction (serialized per sucursal); two simultaneous saves from the same version → one `200`, the other `409`.

## 5. `GET /shipping/support-policy/versions?limit=` — `read:ShippingSupport`

`limit` 1–100, default 20 (else `400 SUPPORT_POLICY_INVALID { field: "limit", rule: "OUT_OF_RANGE" }`). `Cache-Control: no-store`.

`200` → `{ "items": [ PolicyView & { "changes": string[] } ] }`, newest first (the active one is first).

`changes` is a short Spanish summary against the **previous** version (show it as a list):

- version 1 → `["Versión inicial"]`
- rule added: «Se agregó apoyo por pieza: $120 por pieza mayor a $500», «Se agregó envío gratis desde $1,500», «Se agregó apoyo del 50 % del envío», «Se agregó apoyo fijo de $100 por pedido», «Sin apoyo»
- rule removed: «Se quitó el apoyo por pieza», «Se quitó el envío gratis desde $1,500», «Se quitó el apoyo del 50 % del envío», «Se quitó el apoyo fijo por pedido»
- rule changed: «Apoyo por pieza: $120 → $150», «Precio mínimo por pieza: $500 → $600», «Envío gratis desde: $1,500 → $2,000», «Porcentaje del envío: 50 % → 30 %», «Apoyo fijo por pedido: $100 → $150»
- scope: «Aplica a paquetería: sí → no», «Aplica a recargo de reparto propio: no → sí»
- cap: «Tope por pedido: sin tope → $500»
- bot limits: «Escalar en el bot si el pedido supera: sin límite → $5,000», «Escalar en el bot si el apoyo supera: sin límite → $300»
- only the note changed → `["Sin cambios en las reglas"]`

Money is formatted `$1,500` / `$120.50`. The note is not part of `changes` (show `note` on its own).

## 6. `POST /shipping/support-policy/preview` — `read:ShippingSupport`

«¿Cuánto apoyo daría?». Nothing is stored. Body:

```json
{
  "lines": [{ "netUnitPriceCents": 60000, "quantity": 2 }],
  "shippingCostCents": 30000,
  "zoneType": "CARRIER_ONLY",
  "policy": {
    "rules": [{ "type": "FREE_FROM_TOTAL", "minOrderTotalCents": 150000 }],
    "appliesTo": { "carrier": true, "ownRouteSurcharge": true }
  }
}
```

- `lines` (array, may be empty; ≤ 200): `netUnitPriceCents` ≥ 0 (price after discounts), `quantity` 1–10,000. The merchandise total is `Σ netUnitPriceCents × quantity`.
- `shippingCostCents` ≥ 0; `zoneType`: `CARRIER_ONLY` (paquetería) | `SURCHARGE` (reparto propio con recargo) | `FREE` (reparto propio gratis: cost treated as 0).
- `policy` (optional): an **unsaved draft**, same shape as the `PUT` body without `expectedVersion` / `note` (if sent they are ignored), validated with the same rules (`field` prefixed `policy.`). Without it the **active** policy is used.

`200` (example without `policy`, active version 3 = the §2 rules) →

```json
{
  "supportCents": 24000,
  "customerChargeCents": 6000,
  "winningRule": "PER_PIECE",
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
  "cappedBy": null,
  "freeShippingRemainingCents": 30000,
  "wouldEscalateBot": { "escalate": false, "reasonCode": null },
  "policyVersion": 3
}
```

- `breakdown`: every rule in policy order with what it gives **before** MAX and caps. `applies: false` when the policy does not cover this delivery (e.g. `SURCHARGE` with `ownRouteSurcharge: false`); then `amountCents` is informative and `supportCents` is 0.
- `breakdown[].rule` (additive, L16): the parameters of the rule **of the policy used** (the draft when `policy` is sent, else the active version), so «Por qué este apoyo» never has to guess. Present on every row, including `applies: false`:

| `type`            | `rule`                                                                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PER_PIECE`       | `{ "amountCents", "minUnitPriceCents", "qualifyingUnits" }` — `qualifyingUnits` = Σ quantity of the lines whose net unit price is **> `minUnitPriceCents`** (computed by the server) |
| `FREE_FROM_TOTAL` | `{ "minOrderTotalCents" }`                                                                                                                                                           |
| `PERCENT_OF_COST` | `{ "percent" }`                                                                                                                                                                      |
| `FIXED_PER_ORDER` | `{ "amountCents" }`                                                                                                                                                                  |
| `NONE`            | `null` (no parameters)                                                                                                                                                               |

Example texts: «2 piezas mayores a $500 × $120 = $240», «Envío gratis desde $1,500», «50 % del envío», «$100 por pedido».

- `winningRule`: the rule that won the MAX (first one on ties), `null` when the support is 0.
- `cappedBy`: `null` | `"COST"` | `"MAX_PER_ORDER"` (the cap that set the final amount).
- `freeShippingRemainingCents`: how much merchandise is missing to reach a `FREE_FROM_TOTAL` rule that is not met (owner Q8 upsell), `null` otherwise (also when support does not apply or the shipment costs 0).
- `wouldEscalateBot`: `escalate: true` with `reasonCode` `"ORDER_OVER_LIMIT"` (merchandise total > `orderTotalAboveCents`, checked first) or `"SUPPORT_OVER_LIMIT"` (support > `supportAboveCents`); `{ escalate: false, reasonCode: null }` when the limits are empty or not crossed.
- `policyVersion`: the active version used, `null` when a draft was previewed.
- Errors: `400 SUPPORT_POLICY_INVALID` as §4.1.

## 7. Quotes (no shape change in this slice)

- POS `POST /sales/:id/shipping-quotes` and bot `POST /chatbot-api/shipping/quotes`: same fields as before; `creditCents` is now the support of the active policy and `customerChargeCents = costCents − creditCents`. A published version applies to new quotes only: an existing quote, selection or charged sale keeps its amounts until it expires or is re-quoted.
- Each stored quote records the policy id, version and breakdown (for the support report, slice 3). The POS `support` block (`policyVersion`, `breakdown`, `cappedBy`, `freeShippingRemainingCents`) is slice 2. Since L16 the stored breakdown rows also carry `rule` (same shape as §6) and the POS `support` block exposes it ([41](41-shipping-support-pos.md)); the bot response never does (its `support` stays `{ policy, label }`).

## 8. `GET /shipping/support-policy/report?from=&to=&groupBy=` — `read:ShippingSupport`

Slice 3 (contract §11.1 Q5, §12.5): how much shipping support the sucursal actually granted, by day, channel or rule. Read-only. `Cache-Control: no-store`.

### 8.1 Query

| Param     | Value                                                                                                                |
| --------- | -------------------------------------------------------------------------------------------------------------------- |
| `from`    | `YYYY-MM-DD`, **inclusive**, local date in `America/Mexico_City` (same timezone as the sales analytics)              |
| `to`      | `YYYY-MM-DD`, **exclusive** (half-open `[from, to)`, like `/analytics/*`); one day = `from=2026-12-01&to=2026-12-02` |
| `groupBy` | `day` (default) \| `channel` \| `rule`                                                                               |

A sale belongs to the local date it was **charged** (`confirmedAt`). At most 366 days.

**`400 SUPPORT_REPORT_INVALID`** — same envelope as §4.1, `details: { field, rule }`:

| `field`     | `rule`           | When                                                                                             |
| ----------- | ---------------- | ------------------------------------------------------------------------------------------------ |
| `from`/`to` | `REQUIRED`       | missing or empty                                                                                 |
| `from`/`to` | `INVALID_DATE`   | not an exact real `YYYY-MM-DD` (e.g. `2026-12-1`, `2026-02-30`, a timestamp, the param repeated) |
| `to`        | `NOT_AFTER_FROM` | `to` ≤ `from`                                                                                    |
| `to`        | `OUT_OF_RANGE`   | more than 366 days                                                                               |
| `groupBy`   | `OUT_OF_RANGE`   | not `day`, `channel` or `rule`                                                                   |

### 8.2 Response `200`

```json
{
  "from": "2026-12-01",
  "to": "2026-12-08",
  "groupBy": "rule",
  "timeZone": "America/Mexico_City",
  "groups": [
    {
      "key": "PER_PIECE",
      "orders": 12,
      "costCents": 360000,
      "supportCents": 288000,
      "chargedCents": 72000,
      "manualAdjustmentCents": 0
    },
    {
      "key": "FREE_FROM_TOTAL",
      "orders": 3,
      "costCents": 75000,
      "supportCents": 75000,
      "chargedCents": 0,
      "manualAdjustmentCents": 0
    },
    {
      "key": "PERCENT_OF_COST",
      "orders": 0,
      "costCents": 0,
      "supportCents": 0,
      "chargedCents": 0,
      "manualAdjustmentCents": 0
    },
    {
      "key": "FIXED_PER_ORDER",
      "orders": 0,
      "costCents": 0,
      "supportCents": 0,
      "chargedCents": 0,
      "manualAdjustmentCents": 0
    },
    {
      "key": "NO_SUPPORT",
      "orders": 4,
      "costCents": 32000,
      "supportCents": 0,
      "chargedCents": 30000,
      "manualAdjustmentCents": 2000
    },
    {
      "key": "LEGACY",
      "orders": 1,
      "costCents": 20000,
      "supportCents": 12000,
      "chargedCents": 8000,
      "manualAdjustmentCents": 0
    },
    {
      "key": "MANUAL_ADJUSTMENT",
      "orders": 1,
      "costCents": 8000,
      "supportCents": 0,
      "chargedCents": 6000,
      "manualAdjustmentCents": 2000
    }
  ],
  "totals": {
    "orders": 20,
    "costCents": 487000,
    "supportCents": 375000,
    "chargedCents": 110000,
    "manualAdjustmentCents": 2000
  }
}
```

**Which orders.** Charged (`CONFIRMED`) sales whose shipping was priced by a quote and costs more than 0: bot deliveries and POS orders by carrier or own route. Cancelled sales, drafts, store pickups, counter sales and FREE-zone deliveries (cost 0, nothing to support) are not counted. The money is the quote option the order **actually selected** (POS: the chosen carrier option or own route, not the recommended one).

**Per group / totals** (integer cents):

| Field                   | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `orders`                | number of orders                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `costCents`             | shipping cost of the selected option (insurance never included)                                                                                                                                                                                                                                                                                                                                                                                              |
| `supportCents`          | support of the policy («apoyo»), from the quote snapshot. On a chatbot order whose shipping charge was approved by the staff (`SHIPPING_CHARGE` review, handoff 42): the support the policy **would** have given (the computed one), not the approved one                                                                                                                                                                                                    |
| `manualAdjustmentCents` | extra support beyond the policy: the selected option's customer charge − `chargedCents` (shipping only). Comes from a manager adjustment with `PUT /sales/:id/shipping-charge` (presets or `chargeCents`) or from an option change on a charged order (`OPTION_CHANGE`: the charge is kept, the option changes); counted whenever the two differ. **Negative** when more was charged than the option. 0 when they match (a reset / `DEFAULT` counts as none) |
| `chargedCents`          | lo cobrado por envío sin seguro, tomado de la venta: the sale's shipping charge minus the option's insurance when the customer pays it, never below 0 (e.g. `FREE` with charged insurance → 0). Chatbot: the sale's shipping charge                                                                                                                                                                                                                          |

Always `chargedCents = costCents − supportCents − manualAdjustmentCents` (per group and in `totals`). «Apoyo total otorgado» = `supportCents + manualAdjustmentCents`.

**Staff-approved chatbot charges** (`SHIPPING_CHARGE` review, handoff 42; the quote snapshot is marked `override: "SHIPPING_CHARGE_REVIEW"` and keeps the computed policy result): `supportCents` is the computed policy support and `manualAdjustmentCents` = the computed customer charge (`costCents − computed support`) − `chargedCents`, i.e. approved support − computed support when the customer paid the approved charge (same sign as above: **positive** when the staff gave more than the policy, **negative** when it charged more). Such an order is always in `MANUAL_ADJUSTMENT` (even when the staff approved exactly the policy amount) and in the rule group of the **computed** winning rule (`NO_SUPPORT` when the policy gave 0).

**Groups are dense** (every key appears, zeros included), in this order:

- `day`: every local date of `[from, to)`, ascending (`"2026-12-01"`, …).
- `channel`: `POS`, `CHATBOT`.
- `rule`:
  - `PER_PIECE`, `FREE_FROM_TOTAL`, `PERCENT_OF_COST`, `FIXED_PER_ORDER` — the rule that won the support (MAX) when the order was quoted;
  - `NO_SUPPORT` — quoted with a policy, support 0 (no rule met, or the policy does not cover that kind of delivery);
  - `LEGACY` — quoted before the policy existed (no rule stored); still counted in `day` / `channel`;
  - `MANUAL_ADJUSTMENT` — the orders with `manualAdjustmentCents ≠ 0` (manager adjustment or option change on a charged order) plus every chatbot order with a staff-approved shipping charge, **repeated**: each of them is also in its rule group above.

  The first six groups split the orders (each order in exactly one; they add up to `totals`). **Do not add `MANUAL_ADJUSTMENT` to them** — show it apart («de esos, N con ajuste manual»). `totals` counts every order once.

Suggested labels: `PER_PIECE` «Por pieza», `FREE_FROM_TOTAL` «Envío gratis por monto», `PERCENT_OF_COST` «% del envío», `FIXED_PER_ORDER` «Fijo por pedido», `NO_SUPPORT` «Sin apoyo», `LEGACY` «Antes de la política», `MANUAL_ADJUSTMENT` «Ajuste manual», `POS` «Punto de venta», `CHATBOT` «Chatbot».
