# 56 · Audit fixes — Cotizaciones, promociones en cotización, reposición (backend, 2026-12-05)

Branch `feat/audit-fixes-backend` (no deploy, no push). Sources: `odd/audit-input/findings/cotizaciones.md`, owner decisions D16–D20, frontend addendum (W2 cotizaciones, 2026-12-05) in `odd/tasks/audit-fixes-backend.md`.

**No migration** in §1–§10. Four items needed schema (or an engine change outside that surface) and are listed in §11; D16 and D18 were then done in §12 (W3b2b, migration `20261214000000_quotation_promotions_like_pos`).

Every route keeps the guard chain `JwtAuthGuard → TenantContextGuard → PermissionsGuard`, gated by permission (never by role name).

---

## 1 · D19 / COT-17 — folio «al guardar»

No contract change. With the POS change (opening «Nueva cotización» no longer creates a draft; the first product / customer calls `POST /quotations/drafts`), allocating the folio when the row is created **is** «al guardar». Checked: a quotation row is only created by two explicit user actions — `POST /quotations/drafts` and `POST /quotations/from-sale/:saleId` («Pasar a cotización»). Nothing creates a draft on its own. The folio stays race-safe (counter row lock in the insert transaction) and is never rewritten; backfilled folios are untouched.

## 2 · COT-03 — `GET /quotations?status=…` follows the effective status (changed)

`status` now matches `effectiveStatus` (the lazy expiry the wire already shows):

| `status=` | Rows |
| --- | --- |
| `EXPIRED` | persisted `EXPIRED` **+** `DRAFT`/`SENT` whose `expiresAt <= now` |
| `DRAFT` | `DRAFT` with `expiresAt` null or in the future |
| `SENT` | `SENT` with `expiresAt` null or in the future |
| `CANCELLED`, `CONVERTED_TO_SALE` | unchanged (terminal, never lazily expire) |

Several values are OR-ed as before. «Expiradas» now lists the expired ones and «Borradores»/«Enviadas» no longer do.

## 3 · COT-04 — dates in the sucursal time zone

- **PDF**: «Fecha» and «Válido hasta» (meta bar and closing line) print in `America/Mexico_City`. The end of the business day the POS now sends (`2026-12-20T23:59:59.999` CDMX = `2026-12-21T05:59:59.999Z`) prints «20 dic 2026». A legacy midnight-UTC expiry prints the local day it really expires (the previous day).
- **`PATCH /quotations/drafts/:id/expiry`** (additive): a date-only `expiresAt` (`"2026-12-20"`) is stored as 23:59:59.999 of that day in `America/Mexico_City`. A full ISO instant is stored exactly as sent (unchanged).

## 4 · COT-05 — `POST /quotations/drafts/:id/send` answers the full quotation (changed)

The body is now the same `QuotationResponseDto` as `GET /quotations/:id` (items, totals, folio, customer, seller, `ivaBreakdown`, …) **plus** `sentTo: string | null`. `id`, `status: 'SENT'`, `effectiveStatus: 'SENT'` and `sentTo` keep their meaning, so old readers still work. The FE can replace its cached quotation with this body.

## 5 · COT-06 — promotion savings are line totals + real titles (changed)

- `appliedPromotions[].discountCents` = Σ over the lines of the promotion of `discountAmountCents × quantity` (it used to be the discount of ONE unit). Example: 2 × Paté with 15 % → `870`, not `435`.
- `appliedPromotions[].title` and `items[].discountTitle` are the promotion's **name**, resolved from the promotion when the reloaded line has none (they used to be the promotion UUID). Only a deleted promotion keeps the id fallback.
- New per item (additive):
  - `lineDiscountCents` = `discountAmountCents × quantity` (whole-line saving).
  - `grossUnitPriceCents` = `unitPriceCents + discountAmountCents` (pre-discount unit price; `unitPriceCents` is NET, as before).
- `discountAmountCents` is still **per unit** (documented as such now).

## 6 · COT-09 — PDF notes and lines that explain the discount

- New section «Notas» with `customerNotes` (only when set and not blank).
- Each line prints `cantidad × precio sin descuento` and the **pre-discount** amount; a discounted line adds a second row `Descuento: <promoción>   -$X` (whole-line discount; «Descuento» when the line has no title). Σ importes = «Subtotal», «Subtotal − Descuentos = Total».

## 7 · COT-14 — an open draft is re-evaluated on read (changed)

- `GET /quotations/:id` on an effective `DRAFT` (persisted DRAFT, not expired) re-runs the pricing + promotion evaluation (same pipeline as every edit). If prices / promotions changed (a promotion ended, was rescheduled or ran out; a list price changed), the draft is **saved** and the answer carries `pricingRefreshed: true`; otherwise `pricingRefreshed: false` and nothing is written. The PDF preview (`GET /quotations/:id/pdf`) reads through the same path.
- `SENT`, `EXPIRED`, `CANCELLED`, `CONVERTED_TO_SALE` are a frozen price promise: never recomputed (`pricingRefreshed: false`).
- If a conversion / send commits at the same moment, the committed quotation is answered unchanged.
- `POST …/send` re-evaluates before rendering, so a stale discount never reaches the customer's PDF.
- `pricingRefreshed` is only present on `GET /quotations/:id`.

Not in this unit: the POS **sale** cart (`/pos/ventas/nueva`) staleness — that is the sales draft read (`src/sales`), outside the quotations surface.

## 8 · D16 / D18 — `promotionNotices` (new, additive)

> **Superseded by §12 (W3b2b):** BUY_X_GET_Y / ADVANCED / ORDER_DISCOUNT now APPLY on the quotation, `PROMOTION_NOT_QUOTABLE` is no longer emitted, and a promotion short of capacity applies partially (`PROMOTION_CAPACITY_PARTIAL`). The text below is the earlier W2 contract.

Every DRAFT mutation response and the DRAFT detail read carry:

```ts
promotionNotices: Array<{
  code: 'PROMOTION_NOT_QUOTABLE' | 'PROMOTION_CAPACITY_INSUFFICIENT';
  promotionId: string;
  title: string;                // promotion name
  kind: 'BUY_X_GET_Y' | 'ADVANCED' | 'ORDER_DISCOUNT' | null;
  discountCents: number | null; // NOT_QUOTABLE: exact saving at the counter
  remainingUnits: number | null;// CAPACITY: units left (null = unknown)
}>
```

- **`PROMOTION_NOT_QUOTABLE` (D16 / COT-02)**: the quotation runs the SAME engine evaluation as the POS. A BUY_X_GET_Y / ADVANCED whole-line reward or an ORDER_DISCOUNT the POS would apply cannot be stored on a quotation yet (schema, §11.1), so instead of quoting a higher price silently it is reported with the exact saving (`discountCents`). The quoted totals do NOT include it. Suggested copy: «En mostrador también aplica “<title>” (−$X); no se refleja en esta cotización».
- **`PROMOTION_CAPACITY_INSUFFICIENT` (D18 / COT-13)**: the promotion was left out because the quoted units exceed its remaining capacity; `remainingUnits` tells how many are left. The partial discount up to the cap is NOT applied (engine change, §11.3).
- `[]` on list rows, on non-DRAFT quotations and on routes that did not evaluate (setExpiry, setNotes, cancel, assignSeller, setTaxRate).

## 9 · D17 / COT-07 — manual price approval at quoting time (changed)

`PATCH /quotations/drafts/:id/items/:itemId/price` body (additive, same fields as the POS manual price):

```json
{
  "unitPriceCents": 15000,
  "reason": "Cliente mayorista",
  "approval": { "approverUserId": "<uuid>", "pin": "1234" }
}
```

- Reference = the line's current tier price in the quotation's list (PUBLICO when none / unpriced). When the new price lowers it **more than** the sucursal threshold (`GET /tenants/:tenantId/pos-settings`), the route answers **422** like the POS:
  - `APPROVAL_REQUIRED` with `requestedReductionPercent, thresholdPercent, referencePriceCents, kind: 'PRICE_OVERRIDE', itemId, itemIds` at the ROOT of the error body (same ApprovalRequiredError and filter as the POS routes) when `approval` is missing (nothing saved);
  - `APPROVAL_REASON_REQUIRED` when `approval` comes without `reason` (checked before the PIN, so no attempt is burned);
  - `APPROVAL_NOT_ALLOWED` / `APPROVAL_PIN_NOT_SET` / `APPROVAL_PIN_INVALID {remainingAttempts}` / `APPROVAL_PIN_LOCKED {unlockAt}` from the PIN check.
- Within the threshold, no threshold, a price increase or a line nothing can price: no approval (an `approval` sent anyway is ignored). Approvers list: same `GET /pos-settings/approvers` as the POS.
- Conversion: `POST /quotations/:id/convert-to-sale` still re-measures custom prices against the sale's CURRENT list (unchanged); a price approved while quoting is asked again only if it is still beyond the threshold then (the quotation does not yet persist who approved, §11.2).
- Audit: logged as one structured line `quotation.manual_price.approved` (never the PIN) until the table of §11.2 exists.

## 10 · D20 / COT-26 — backorder overdue arrival (new, additive)

`BackorderStaff` (list `GET /backorders` rows and `GET /backorders/:id`):

- `arrivalOverdue: boolean` — `status === 'WAITING'` and `estimatedAt` already passed, whatever the re-estimate stage. Use it for «Llegada vencida» in the tray and the detail.
- `arrivalOverdueDays: number` — whole days since `estimatedAt` while overdue, else `0`.
- `etaOverdue` keeps its meaning (overdue AFTER the customer answered the re-estimate).

---

## 11 · Not done tonight — needs schema / outside this surface

1. **(Done in §12 — W3b2b.)** **D16 apply ADVANCED + ORDER_DISCOUNT on the quotation** — needs (mirroring sales): `quotation_items.rewardKind "SaleItemRewardKind" NULL` (or a new `QuotationItemRewardKind` BUY_X_GET_Y/ADVANCED) + `quotation_items.rewardDiscountPercent INT NULL` + `quotation_items.discountTitle TEXT NULL` (whole-line reward stored in `discountAmountCents` as line total when `rewardKind` is set), and a new table `quotation_promotion_applied` mirroring `sale_promotion_applied` (`id`, `tenantId`, `quotationId` UNIQUE FK cascade, `promotionId` NULL FK set null, `discountType` NULL, `discountValue` NULL, `discountAmountCents`, `discountTitle` NULL, `createdAt`, `updatedAt`). Until then: `promotionNotices` (§8).
2. **D17 quotation audit + skip the second PIN at conversion** — new table `quotation_manual_price_audits` mirroring `sale_manual_price_audits` (`id`, `tenantId`, `quotationId` FK cascade, `quotationItemId`, `kind`, `actorUserId`, `approverUserId` NULL, `reason` NULL, `beforeUnitPriceCents`, `afterUnitPriceCents`, `referencePriceCents` NULL, `reductionPercent DECIMAL(12,2)` NULL, `thresholdPercent` NULL, `approvalRequired BOOLEAN`, `createdAt`).
3. **(Done in §12 — W3b2b.)** **D18 partial discount up to the cap** — engine change in `src/promotions/application/pos-evaluate-promotions.use-case.ts` (today it excludes the whole promotion when demand > remaining) + the whole-line reward columns of 11.1 to store «3 of 5 units discounted» exactly. Until then: `PROMOTION_CAPACITY_INSUFFICIENT` with `remainingUnits`.
4. **COT-16 `sentAt`** — `quotations.sentAt TIMESTAMP(3) NULL`, set by `send()`. It cannot be derived for converted / cancelled quotations today.
5. **COT-14 for the POS sale cart** — sales draft read (`src/sales`), outside this unit.
6. **COT-01** — frontend only (promotion form reads `endDate` in UTC); no backend change.

---

## 12 · W3b2b — D16 / D18 done: promotions apply on the quotation like the POS; partial discount up to the capacity (changed)

Owner: D16 «Que las apliquen igual que la caja.» (COT-02) · D18 «Descuento parcial hasta el cupo, con aviso.» (COT-13). **Migration** `20261214000000_quotation_promotions_like_pos` (additive: enum `QuotationItemRewardKind`, 4 nullable columns on `quotation_items`, new table `quotation_promotion_applied`).

### 12.1 · D16 — the quotation applies BUY_X_GET_Y, ADVANCED and ORDER_DISCOUNT

The quotation runs the SAME engine as the POS (`context: 'QUOTATION'`) and now **applies** every result exactly like the sale draft does. The quoted totals and the PDF include them. `PROMOTION_NOT_QUOTABLE` is **no longer emitted** (kept in the TS union only for old readers).

**Reward lines** (`items[].rewardKind` set) — same shape as a POS sale reward line:

| Field | Plain / per-unit line (unchanged) | Reward line (`rewardKind` ≠ null) |
| --- | --- | --- |
| `unitPriceCents` | NET unit price | **FULL** unit price |
| `discountAmountCents` | per-UNIT discount | **WHOLE-line** saving R |
| `discountValue` | promo value | saving of EACH discounted unit |
| `lineDiscountCents` | `discountAmountCents × quantity` | `discountAmountCents` |
| `grossUnitPriceCents` | `unitPriceCents + discountAmountCents` | `unitPriceCents` |
| `subtotalCents` | NET line (`unitPriceCents × quantity`) | NET line (`unitPriceCents × quantity − R`) |

New per item (additive, null on plain / per-unit lines):

```ts
rewardKind: 'BUY_X_GET_Y' | 'ADVANCED' | 'CAPPED_DISCOUNT' | null;
rewardDiscountPercent: number | null; // 50 = half, 100 = free; null for a FIXED capped discount
rewardUnitCount: number | null;       // units that got the saving
cappedUnits: number | null;           // D18: units left at full price by the capacity
```

Always use `subtotalCents` / `lineDiscountCents` for line amounts (never `unitPriceCents × quantity` on a reward line). Example (COT-02): Dentastix $158.95 + Ratón $69.00 with «compra alimento, complemento al 50 %» → Ratón `unitPriceCents 6900, discountAmountCents 3450, lineDiscountCents 3450, subtotalCents 3450, rewardKind 'ADVANCED', rewardDiscountPercent 50, rewardUnitCount 1`.

**ORDER promotion** — new root field (additive):

```ts
appliedOrderPromotion: {
  promotionId: string | null; // null if the promotion was deleted later
  discountType: 'amount' | 'percentage' | null;
  discountValue: number | null;
  discountAmountCents: number; // on the subtotal NET of every line discount (like the POS)
  discountTitle: string | null;
} | null;
```

- Totals: `subtotalCents` = Σ gross lines; `totalCents` = Σ NET lines − `appliedOrderPromotion.discountAmountCents`; `discountCents` = `subtotalCents − totalCents` (line savings + order).
- `appliedPromotions[]` lists the order promotion too (after the line promotions), `discountCents` = its saving.
- `ivaBreakdown` follows the discounted total: the order discount is prorated over the lines by NET amount (largest remainder), so Σ taxable base + IVA = `totalCents`.
- DRAFT: recomputed on every mutation and on `GET /quotations/:id` (COT-14 — a promotion that ended disappears, `pricingRefreshed: true`). SENT / EXPIRED / CANCELLED / CONVERTED: frozen as quoted.
- Veto / opt-in work as before (`/vetoes`, `/manual-promotions`), for order promotions too.

**PDF** (`GET /quotations/:id/pdf`, the attachment of `send`): a reward line prints as two rows — the discounted units («3 × $69.00 · Descuento: <promo> −$41.40») and the full-price units («2 × $69.00») — so every amount is exact; «Descuentos» includes the order promotion and «Total» is the quoted total.

**Quotation → sale (`POST /quotations/:id/convert-to-sale`)** — still «exacto por defecto» (S8), and nothing is applied twice:
- A quoted reward / per-unit promotion / ORDER promotion that the sale engine reproduces for the SAME cents is kept as that promotion's own application on the sale (MANUAL ones stay opted in). The sale opens at the quoted total; `suppressedPromotions` does not list them.
- If it no longer reproduces (ended, changed, capacity), the line falls back to a manual discount with the EXACT quoted cents (verify D2). A reward line may open as **two lines of the same product**: the discounted units at «unit price − saving per unit» and the remaining units at full price (e.g. Peine $69.00 × 7 with 20 % on 3 → 3 × $55.20 + 4 × $69.00 = $441.60, exactly the quoted line). Both are manual (`promotionId: null`) sticky lines. An order promotion that no longer reproduces is vetoed (listed in `suppressedPromotions`; the cashier can re-enable it) — only then can the sale exceed the quote.
- The opened sale is checked against the QUOTED total (verify D1), so a kept reward whose R does not divide by the quantity (R = $41.40 on 7 units) opens as the promotion itself at exactly the quoted total.

**Sale → quotation (`POST /quotations/from-sale/:saleId`)**: `droppedAdjustments` reports a reward line / the ORDER promotion only when the quotation did NOT reproduce it (before: always).

### 12.2 · D18 — partial discount up to the capacity, with a notice (POS and quotation)

Shared engine (so the POS cart behaves the same — COT-13 was found at `/pos/ventas/nueva`): when a LINE promotion (PRODUCT_DISCOUNT, BUY_X_GET_Y, ADVANCED) has units left but fewer than it would discount, it applies **to the units left only** (handed out to the lines in item order). Exceptions:
- nothing left (`remainingUnits 0`) → left out, as before;
- ORDER_DISCOUNT over its capacity → left out (an order discount cannot be partial);
- if leaving it out lets another promotion save the customer MORE (best-wins), it is left out (a tie keeps it out). Example: 20 % on 1 of 3 units ($2.00) loses to 10 % on all 3 ($3.00).

Capacity not exceeded → **unchanged** (per-unit discount on every unit, no notice).

**Quotation** — `items[]` shows `rewardKind: 'CAPPED_DISCOUNT'`, `rewardUnitCount`, `cappedUnits`; `promotionNotices[]`:

```ts
promotionNotices: Array<{
  code: 'PROMOTION_CAPACITY_PARTIAL' | 'PROMOTION_CAPACITY_INSUFFICIENT';
  promotionId: string;
  title: string;
  kind: 'PRODUCT_DISCOUNT' | 'BUY_X_GET_Y' | 'ADVANCED' | null; // null on INSUFFICIENT
  discountCents: number | null;   // PARTIAL: the saving actually quoted
  remainingUnits: number | null;  // units left (null = unknown)
  requestedUnits: number | null;  // PARTIAL: units it would discount without the cap
  appliedUnits: number | null;    // PARTIAL: units discounted (= remainingUnits)
}>
```

Example (COT-13): Peine $69.00 × 5, «Audit Promo Producto 20 %» with 3 left → line `subtotalCents 30360, lineDiscountCents 4140, rewardKind 'CAPPED_DISCOUNT', rewardUnitCount 3, cappedUnits 2` + notice `{ code: 'PROMOTION_CAPACITY_PARTIAL', remainingUnits: 3, requestedUnits: 5, appliedUnits: 3, discountCents: 4140 }`. Suggested copy: «“<title>”: el cupo solo alcanza para 3 de 5 unidades».

**POS sale draft** — every DRAFT response built by a request that recomputed promotions (add item, quantity, remove, customer, price list, promotions routes…) now carries (additive):

```ts
promotionNotices: Array<{
  code: 'PROMOTION_CAPACITY_PARTIAL' | 'PROMOTION_CAPACITY_INSUFFICIENT';
  promotionId: string;
  title: string;
  remainingUnits: number | null;
  requestedUnits: number | null; // PARTIAL only
  appliedUnits: number | null;   // PARTIAL only
}>; // [] when nothing was capped / on reads that did not recompute
```

The capped line uses the reward shape the POS already renders: `unitPriceCents` full, `discountAmountCents` = whole-line saving (4140), `discountValue` = per-unit saving (1380), `rewardDiscountPercent` = the promotion % (null for a FIXED amount). The persisted wire discriminator is `rewardKind: 'buy_x_get_y'` (the sale table has no PRODUCT_DISCOUNT reward kind yet) — use `promotionNotices` / the promotion title to tell it apart.

**Charge**: if the charge recompute caps a promotion HARDER than the preview the cashier saw (another sale consumed units meanwhile), the charge answers **409 `PROMO_CAPACITY_RE_QUOTE`** with `details.cappedPromotionIds` (next to the existing `appliedPromotionIds` / `excludedPromotionIds`) — re-read the draft and show the new amount. The capacity claim never exceeds the units left.

**Manual promotions**: a capped MANUAL product / 2x1 promotion with units left stays in `availableManualPromotions` (it applies partially); hidden only when nothing is left (ORDER_DISCOUNT keeps the old rule).

