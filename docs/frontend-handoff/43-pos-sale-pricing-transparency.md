# 43 — POS sale pricing transparency (draft discount attribution, clear customer, $0 list prices)

Source: frontend UX audit of 2026-12-03 (`odd/tasks/pos-sale-ux-fixes.md`, S1–S3) and the frontend's follow-up request of 2026-12-04 (S4). Builds on `docs/promotions-in-sale-frontend-prompt.md` §4 (totals contract unchanged: `discountCents === subtotalCents − totalCents`).

Four changes:

1. **S1 — new, additive fields on every POS draft response** that say where each peso of `discountCents` comes from.
2. **S2 — behaviour change:** removing the customer recomputes promotions and drops the customer's price list.
3. **S3 — behaviour change:** a product with price 0 (no price) in a non-PUBLICO list is priced at PUBLICO instead of $0.00.
4. **S4 — new, additive per-item field `priceFallback`** on POS draft responses that flags the lines S3 priced at PUBLICO.
5. **`method` (pos-manager-approval S9, 2026-12-04) — new, additive key** on `appliedOrderPromotion` and `items[].appliedPromotion`: `"AUTOMATIC"`, `"MANUAL"` or `null` (§1, «`method`»).

No route, permission or existing field changes.

## 1. S1 — Draft discount attribution

### Where

Every response that returns a POS **draft** (status `DRAFT`):

| Route                                                                                                  | Notes                           |
| ------------------------------------------------------------------------------------------------------ | ------------------------------- |
| `GET /sales/drafts`                                                                                    | each row                        |
| `GET /sales/drafts/:id`                                                                                |                                 |
| `POST /sales/drafts/:id/items`, `PATCH`/`DELETE .../items/...`, `DELETE .../items`                     | add / quantity / remove / clear |
| `PUT /sales/drafts/:id/customer`, `PUT .../shipping-address`, `PUT .../price-list`                     |                                 |
| item price override / discounts, global discount, the 4 promotion endpoints (§3 of the promotions doc) |                                 |

Confirmed and canceled sales (receipts, sale detail, history) do **not** carry these keys.

### Fields

Sale level (new):

```ts
appliedOrderPromotion: {
  promotionId: string | null;                   // null only if the promotion was deleted
  discountType: 'amount' | 'percentage' | null;
  discountValue: number | null;                 // 10 = 10 % or 10 cents, per discountType
  discountAmountCents: number;                  // the order discount in cents
  discountTitle: string | null;                 // the promotion title
  method: 'AUTOMATIC' | 'MANUAL' | null;        // S9 — see «method» below; null only if the promotion was deleted
} | null;                                       // null = no order promotion applies

unattributedDiscountCents: number;              // ≥ 0, normally 0 (see below)
```

Per item (new):

```ts
appliedPromotion: {
  promotionId: string | null;   // null = the seller's manual discount
                                //        (or a per-unit promotion deleted after it applied)
  title: string | null;         // promotion title; cashier's label for a manual discount
  discountCents: number;        // WHOLE-LINE saving in cents, always > 0
  method: 'AUTOMATIC' | 'MANUAL' | null; // S9 — null = no promotionId (seller's manual discount / deleted promotion)
} | null;                       // null = the line has no discount
```

- `discountCents` is already the whole line: `(prePriceCentsBeforeDiscount − unitPriceCents) × quantity` for a per-unit discount (PRODUCT_DISCOUNT or manual), or the reward amount for a «compra X lleva Y» line (BUY_X_GET_Y / ADVANCED — there `unitPriceCents` stays full and the reward rides `discountAmountCents`). Use it; do not derive the line saving from `discountAmountCents` yourself.
- `title` comes from the promotion's title at the last recompute (every draft mutation recomputes), so a renamed promotion shows its new title on the next mutation. No extra request is needed.
- The existing per-item fields (`promotionId`, `discountTitle`, `discountAmountCents`, `rewardKind`, …) are unchanged.
- Deleted promotions: deleting a promotion nulls the line's `promotionId`. A **per-unit** line (PRODUCT_DISCOUNT) then reads like a manual discount: `appliedPromotion.promotionId: null` with the old title and amount. A **reward** line (BUY_X_GET_Y / ADVANCED) cannot be recognised as a reward without its promotion: `appliedPromotion` is `null` and its reward is no longer counted in `discountCents` / `totalCents` (the line shows at full price). `unattributedDiscountCents` stays 0 in both cases.

### `method` (pos-manager-approval S9)

How the promotion got onto the draft. It is computed on every draft response from data the draft already carries, so there is no extra request.

| `method`      | When                                                                                                                                               |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"MANUAL"`    | the seller opted the promotion in (`POST /sales/drafts/:id/manual-promotions/:promotionId`) and it is still opted in. Order **or** line promotion. |
| `"AUTOMATIC"` | any other promotion the engine applied (order or line, including 2x1 / BXGY / advanced rewards)                                                    |
| `null`        | `promotionId` is `null`: the seller's manual discount («Cortesía»), or a promotion deleted after it applied                                        |

It uses the same check as `DELETE /sales/drafts/:id/promotions/:promotionId`: `MANUAL` means removing it is a plain opt-out (no permission, no reason), `AUTOMATIC` means it is an exclusion (`delete:SalePromotion` + `reason`). See §6.2 of `44-pos-manager-approval.md`.

### How the numbers add up

```
discountCents = Σ items[].appliedPromotion.discountCents
              + (appliedOrderPromotion?.discountAmountCents ?? 0)
              + unattributedDiscountCents
```

**«¿Cómo viene un descuento sin atribución?»** As `unattributedDiscountCents`. It is computed by the backend as `discountCents − order promotion − Σ line appliedPromotion.discountCents`, clamped at 0. Every saving the backend computes today comes from a line discount (promotion or manual) or the order promotion, so it is **normally 0**. A positive value means a line is cheaper than its pre-discount base with no discount record behind it (legacy data). Render it as a generic «Otros descuentos» line only when it is > 0, so the summary always adds up to `discountCents`.

Edge: when the order discount is larger than what is left after the line discounts, `totalCents` clamps at 0, `discountCents` equals `subtotalCents`, and `unattributedDiscountCents` stays 0 (never negative); the order line then shows its full `discountAmountCents`.

### Example

Croqueta 2 × $10.00 with «10% en croquetas», Juguete 2 × $5.00 with «2x1 en juguetes» (one free), Arena 1 × $3.00 without promotion, and «Buen Fin 10%» on the order (10 % of $26.00 post-line = $2.60):

```json
{
  "id": "a3c1…",
  "status": "DRAFT",
  "subtotalCents": 3300,
  "discountCents": 960,
  "totalCents": 2340,
  "appliedOrderPromotion": {
    "promotionId": "7b0e…",
    "discountType": "percentage",
    "discountValue": 10,
    "discountAmountCents": 260,
    "discountTitle": "Buen Fin 10%",
    "method": "AUTOMATIC"
  },
  "unattributedDiscountCents": 0,
  "items": [
    {
      "productName": "Croqueta",
      "quantity": 2,
      "unitPriceCents": 900,
      "prePriceCentsBeforeDiscount": 1000,
      "promotionId": "51d2…",
      "discountTitle": "10% en croquetas",
      "appliedPromotion": {
        "promotionId": "51d2…",
        "title": "10% en croquetas",
        "discountCents": 200,
        "method": "AUTOMATIC"
      }
    },
    {
      "productName": "Juguete",
      "quantity": 2,
      "unitPriceCents": 500,
      "prePriceCentsBeforeDiscount": 500,
      "discountAmountCents": 500,
      "rewardKind": "buy_x_get_y",
      "promotionId": "c94a…",
      "appliedPromotion": {
        "promotionId": "c94a…",
        "title": "2x1 en juguetes",
        "discountCents": 500,
        "method": "AUTOMATIC"
      }
    },
    {
      "productName": "Arena",
      "quantity": 1,
      "unitPriceCents": 300,
      "promotionId": null,
      "appliedPromotion": null
    }
  ]
}
```

(Item objects abbreviated; all existing fields are still there.) 200 + 500 + 260 + 0 = 960 = `discountCents`.

A manual discount the cashier typed («Cortesía», $3.00 off one unit) looks like `"appliedPromotion": { "promotionId": null, "title": "Cortesía", "discountCents": 300, "method": null }`. An opted-in manual promotion looks like any other promotion with `"method": "MANUAL"`.

## 2. S2 — Removing the customer recomputes (behaviour change)

`DELETE /sales/drafts/:id/customer` (still `204`, no body) now does what assigning one does, in reverse, before saving:

- promotions are recomputed without the customer, so a REGISTERED_ONLY («Regalo de bienvenida») or SPECIFIC promotion disappears;
- if the price list was seeded from the customer (not chosen by the cashier), the draft goes back to the default list (`globalPriceListId: null` = PUBLICO) and the lines are repriced from it;
- a list the cashier chose with `PUT /sales/drafts/:id/price-list` (before or after assigning the customer) is kept.

**Frontend:** re-read the draft (`GET /sales/drafts/:id`) after the `204`, as after any mutation. Totals, `appliedOrderPromotion` and the line prices may all change.

A draft whose customer was deleted (customer already `null`): `DELETE …/customer` drops the leftover address/pet copies and, if the list had been seeded from that customer, resets it to PUBLICO and recomputes (prices + promotions) exactly as above. An explicit list is kept; with nothing to change the call writes nothing.

## 3. S3 — $0 list prices fall back to PUBLICO (behaviour change)

A product created without a price in a list other than PUBLICO has price 0 in that list. Before, switching the draft to that list (e.g. «Mayoreo») left the line at $0.00 and it could be charged like that.

Now, when a line is priced from a non-PUBLICO list (sale list from `PUT …/price-list`, a customer's list, or a per-item list override) and that list's price is 0 or missing, the line gets the **PUBLICO** price instead (quantity tiers still apply: a positive tier price in the list still wins). A real list price is used as before. Custom/manual price lines are never repriced.

- The line keeps `priceSource: "price_list"` (and its `appliedPriceListId` if it had a per-item override); only `unitPriceCents` shows the PUBLICO amount. The line is flagged with `priceFallback` (§4).
- Charging validates against the same fallback price, so the draft charges normally. A line still stored at $0 from before this change answers `PRICE_OUT_OF_DATE` at charge; any mutation (or re-selecting the list) reprices it.
- Charge validation also uses the PUBLICO **tier** price on drafts without a list (before it compared against the PUBLICO base price, so a line priced by a PUBLICO quantity tier answered `PRICE_OUT_OF_DATE`).
- A product with **no PUBLICO price row** and no usable list price cannot be charged: the non-custom line answers `PRICE_OUT_OF_DATE` (set a custom price or give the product a price).
- The chatbot price preview, bot checkout and the backorder reference list use the same rule (already documented as «falls back to PUBLICO» in `docs/chatbot-customer-pricing.md`).
- PUBLICO itself is the fallback: a product whose PUBLICO price is 0 is still priced 0.
- Quotations follow the same rule: when a quotation's list (or a line's own list) has no price or a price of 0 for a product, the line is quoted at the PUBLICO price, quantity tiers included — even if a previous list had priced it differently. Lines with a custom price are never touched. Converting the quotation to a sale carries that PUBLICO price. If PUBLICO has no price for the product either, the line keeps the price it already had.

## 4. S4 — `priceFallback`: which lines fell back to PUBLICO

Frontend request (2026-12-04): show «Sin precio en Mayoreo: se usa PUBLICO» on the line.

### Where

Every POS **draft** response (the same routes as S1 — §1 table, including each row of `GET /sales/drafts`). Confirmed and canceled sales do **not** carry the key.

### Field

Per item (new):

```ts
priceFallback: {
  requestedPriceListId: string;   // the global list that had no price
  requestedPriceListName: string; // e.g. "Mayoreo"
  usedPriceListName: string;      // the default list actually used, e.g. "PUBLICO"
} | null;                         // null = the line is priced normally
```

- **Set** when the line's price came from the S3 fallback: its list (the sale list, or the line's own list chosen with the item price override) has no price or a price of 0 for the product, and the default (PUBLICO) list priced it. For a per-item list override, `requestedPriceListId` / `requestedPriceListName` are that override's list (the same global list the override's `priceListId` row belongs to).
- **Cleared** (`null`) as soon as a later reprice resolves a real price from the line's list (e.g. switching to a list that prices it), when the draft goes back to no list (`globalPriceListId: null` = PUBLICO is then the line's own list), when the line gets a custom price, or when PUBLICO cannot price the product either.
- A line with a **manual discount** keeps its price verbatim on reprices (unchanged rule), so it also keeps its `priceFallback` until the discount is removed and the line is repriced.
- It is **persisted**: reloading the draft (`GET /sales/drafts/:id`, `GET /sales/drafts`) shows the same value. Names are read from the price lists at load time, so a renamed list shows its new name. If one of the two lists is deleted, the field reads `null`.
- `priceSource`, `appliedPriceListId` and `unitPriceCents` keep their S3 meaning; use `priceFallback` only for the label.

### Example

Draft switched to «Mayoreo»; Croqueta has no Mayoreo price (PUBLICO $15.00), Arena has a real Mayoreo price:

```json
{
  "id": "a3c1…",
  "status": "DRAFT",
  "globalPriceListId": "9f2d…",
  "items": [
    {
      "productName": "Croqueta",
      "unitPriceCents": 1500,
      "priceSource": "price_list",
      "appliedPriceListId": null,
      "priceFallback": {
        "requestedPriceListId": "9f2d…",
        "requestedPriceListName": "Mayoreo",
        "usedPriceListName": "PUBLICO"
      }
    },
    {
      "productName": "Arena",
      "unitPriceCents": 900,
      "priceSource": "price_list",
      "appliedPriceListId": null,
      "priceFallback": null
    }
  ]
}
```

(Item objects abbreviated; all existing fields are still there.) Suggested label: `Sin precio en ${requestedPriceListName}: se usa ${usedPriceListName}`.
