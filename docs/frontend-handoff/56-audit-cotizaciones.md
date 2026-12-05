# 56 · Audit fixes — Cotizaciones, promociones en cotización, reposición (backend, 2026-12-05)

Branch `feat/audit-fixes-backend` (no deploy, no push). Sources: `odd/audit-input/findings/cotizaciones.md`, owner decisions D16–D20, frontend addendum (W2 cotizaciones, 2026-12-05) in `odd/tasks/audit-fixes-backend.md`.

**No migration.** Four items need schema (or an engine change outside this surface) and are listed in §11 (not done tonight).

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

1. **D16 apply ADVANCED + ORDER_DISCOUNT on the quotation** — needs (mirroring sales): `quotation_items.rewardKind "SaleItemRewardKind" NULL` (or a new `QuotationItemRewardKind` BUY_X_GET_Y/ADVANCED) + `quotation_items.rewardDiscountPercent INT NULL` + `quotation_items.discountTitle TEXT NULL` (whole-line reward stored in `discountAmountCents` as line total when `rewardKind` is set), and a new table `quotation_promotion_applied` mirroring `sale_promotion_applied` (`id`, `tenantId`, `quotationId` UNIQUE FK cascade, `promotionId` NULL FK set null, `discountType` NULL, `discountValue` NULL, `discountAmountCents`, `discountTitle` NULL, `createdAt`, `updatedAt`). Until then: `promotionNotices` (§8).
2. **D17 quotation audit + skip the second PIN at conversion** — new table `quotation_manual_price_audits` mirroring `sale_manual_price_audits` (`id`, `tenantId`, `quotationId` FK cascade, `quotationItemId`, `kind`, `actorUserId`, `approverUserId` NULL, `reason` NULL, `beforeUnitPriceCents`, `afterUnitPriceCents`, `referencePriceCents` NULL, `reductionPercent DECIMAL(12,2)` NULL, `thresholdPercent` NULL, `approvalRequired BOOLEAN`, `createdAt`).
3. **D18 partial discount up to the cap** — engine change in `src/promotions/application/pos-evaluate-promotions.use-case.ts` (today it excludes the whole promotion when demand > remaining) + the whole-line reward columns of 11.1 to store «3 of 5 units discounted» exactly. Until then: `PROMOTION_CAPACITY_INSUFFICIENT` with `remainingUnits`.
4. **COT-16 `sentAt`** — `quotations.sentAt TIMESTAMP(3) NULL`, set by `send()`. It cannot be derived for converted / cancelled quotations today.
5. **COT-14 for the POS sale cart** — sales draft read (`src/sales`), outside this unit.
6. **COT-01** — frontend only (promotion form reads `endDate` in UTC); no backend change.
