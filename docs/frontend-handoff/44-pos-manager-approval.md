# 44 — POS manager approval of manual prices / discounts (and removing automatic promotions)

Source: owner decisions relayed by the frontend on 2026-12-04 (`odd/tasks/pos-manager-approval.md`, S1–S3, S5, amendment L4). Part 2 (removing an automatic promotion, T2, S4) is §6.

What changes:

1. **New per-branch POS setting** `manualPriceManagerApprovalPercent` (integer 1–99, or `null` = approval never needed). The default is `null`.
2. **New personal approval PIN** (4–6 digits) for users who hold `validate:PriceOverride`. They set it themselves.
3. **Manual price routes** (price override, line discount, global discount) take an optional top-level `reason` and an optional `approval: { approverUserId, pin }`. When the change lowers a line by **more** than the threshold, approval and reason are required. The same pair is accepted (and may be required) when the **quantity** of a custom-priced / manually discounted line changes, and when a **quotation is converted** into a sale (§4.1, §4.2).
4. **Every manual price change is audited** (one row per line), with or without approval.
5. **New permissions:** `read:PosSettings`, `update:PosSettings`, `validate:PriceOverride`, and (T2) `delete:SalePromotion`.
6. **Removing an automatic promotion** (T2) needs `delete:SalePromotion` and a reason. It can be undone, the draft lists it in `excludedPromotions`, it is audited, and it stays removed when the customer changes (§6).
7. **`method` on applied promotions** (S9): `appliedOrderPromotion.method` and `items[].appliedPromotion.method` (`"AUTOMATIC"` | `"MANUAL"` | `null`) tell the POS which removal flow applies (§6.2).

Existing callers that send no `reason` and no `approval` keep working unchanged while the threshold is `null` or the reduction is at or below the threshold.

---

## 1. Permissions (Admin → Roles)

| Code                     | What it allows                                                                                     |
| ------------------------ | -------------------------------------------------------------------------------------------------- |
| `read:PosSettings`       | `GET /tenants/:tenantId/pos-settings`                                                              |
| `update:PosSettings`     | `PUT /tenants/:tenantId/pos-settings`                                                              |
| `validate:PriceOverride` | Approving manual prices / discounts beyond the threshold with a personal PIN, and setting that PIN |

- We used `validate`, a verb that already existed (it is the approve/reject verb, also used by `validate:DeliveryZone`). No new action was added to `AppActions`. If your role editor lists actions per subject, add the two subjects `PosSettings` and `PriceOverride`.
- Defaults: **Manager** gets all three, **Cashier** gets none, and Super Admin gets them through `manage:all`. Existing databases get the rows from `scripts/ops/grant-pos-manager-approval-permissions.cjs` (ops runs it).
- They appear in `GET /auth/me/permissions` like any other permission.

## 2. POS settings (S1)

### `GET /tenants/:tenantId/pos-settings` — `read:PosSettings`

```json
{ "manualPriceManagerApprovalPercent": null, "updatedAt": null }
```

```json
{
  "manualPriceManagerApprovalPercent": 15,
  "updatedAt": "2026-12-05T16:20:11.512Z"
}
```

`updatedAt: null` means the branch was never configured, so the defaults apply.

### `PUT /tenants/:tenantId/pos-settings` — `update:PosSettings`

This is a full replace. The key is **required** (send `null` to turn approval off):

```json
{ "manualPriceManagerApprovalPercent": 15 }
```

Responds `200` with the same shape as GET. Header `Cache-Control: no-store`.

| Case                                                                | Status | Body                       |
| ------------------------------------------------------------------- | ------ | -------------------------- |
| missing key, not an integer, `< 1`, `> 99`, a string, unknown field | 400    | standard validation error  |
| `:tenantId` is not your tenant (and you lack `manage:all`)          | 404    | `POS settings not found …` |
| missing permission                                                  | 403    | standard                   |

## 3. Personal approval PIN (S3)

The PIN belongs to the **user**, not to the branch membership: one PIN works in every branch where the user holds `validate:PriceOverride`. Lockout is shared across branches too.

### `GET /pos-settings/approval-pin` — `validate:PriceOverride`

Returns the caller's own PIN status. The PIN is never returned.

```json
{ "hasPin": true, "lockedUntil": null, "pinSetAt": "2026-12-05T16:25:00.000Z" }
```

`lockedUntil` is an ISO date while the PIN is locked, otherwise `null`. `pinSetAt` is when the PIN was last set; failed attempts, resets and locks never change it. `hasPin: false` means no PIN was set yet (`pinSetAt: null`). **Changed:** this field used to be `updatedAt`. That value also moved on every failed attempt, so it was misleading and has been removed.

### `PUT /pos-settings/approval-pin` — `validate:PriceOverride`

Sets or changes the caller's own PIN.

```json
{ "currentPassword": "the user's login password", "pin": "4821" }
```

- `pin`: a string of 4 to 6 digits (`"0042"` is valid; send it as a string, not a number).
- Response `200`: `{ "hasPin": true, "lockedUntil": null, "pinSetAt": "…" }`. Header `Cache-Control: no-store`.
- Setting a PIN also clears any failure streak and any active lock.

| Case                                  | Status | Body                                                                                                                                                                    |
| ------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| wrong current password                | 422    | `{ "statusCode": 422, "error": "CURRENT_PASSWORD_INVALID", "message": "CURRENT_PASSWORD_INVALID", "timestamp": "…" }`                                                   |
| too many wrong current passwords      | 429    | `{ "statusCode": 429, "error": "Too Many Requests", "code": "APPROVAL_PIN_PASSWORD_RATE_LIMITED", "message": "APPROVAL_PIN_PASSWORD_RATE_LIMITED", "retryAfter": 812 }` |
| PIN not 4–6 digits / password missing | 400    | standard validation error (it never echoes the PIN)                                                                                                                     |
| missing permission                    | 403    | standard                                                                                                                                                                |

**Wrong current password throttle:** each user gets 5 wrong current passwords per 15-minute window on this route. After that, every `PUT` gets `429 APPROVAL_PIN_PASSWORD_RATE_LIMITED` until the window ends, even with the right password. `retryAfter` is in seconds. A correct password doesn't use up the budget.

### Lockout

After **5 consecutive wrong PINs** the PIN locks for **15 minutes**. It unlocks by itself when the time is up. A correct PIN resets the count, and so does setting a new PIN.

- Concurrency-safe: each attempt is counted **before** the PIN is checked. Firing many requests at once can't get more than 5 attempts checked, and a correct PIN never lifts a lock another request just set. One consequence: if the 5th attempt in a row is the correct PIN, that request is still approved, but the PIN then stays locked for 15 minutes.
- **Anyone can lock a manager's PIN.** Any cashier who can send an approval can lock a manager's PIN for 15 minutes with 5 wrong tries, in every branch, because the PIN belongs to the user. This is intended: it is the cost of brute-force protection. The UI should show `unlockAt`, and the manager can clear the lock right away by setting a new PIN (current password required).

## 4. Manual price routes: `reason` + `approval` (S2 + L4)

Affected routes. Permission is unchanged: `update:Sale`.

| Route                                            | Kind recorded                            |
| ------------------------------------------------ | ---------------------------------------- |
| `PATCH /sales/drafts/:id/items/:itemId/price`    | `PRICE_OVERRIDE`                         |
| `PATCH /sales/drafts/:id/items/:itemId/discount` | `DISCOUNT`                               |
| `PATCH /sales/drafts/:id/discount` (global)      | `DISCOUNT` (one row per discounted line) |

New optional body fields, added to the current body:

```jsonc
{
  "customPriceCents": 700, // existing fields unchanged
  "reason": "Producto con empaque dañado", // optional, trimmed, 3–200 chars
  "approval": {
    // optional
    "approverUserId": "4b1f…", // the approving user's id
    "pin": "4821", // their PIN, a 4–6 digit string
  },
}
```

### When approval is needed

- **Reference price** = the **current** price of the line in the **sale's price list**, at the line's quantity tier. If the sale has no list, PUBLICO is used. If the sale's list has no price for the product, the PUBLICO price is used. `originalPriceCents` is **not** used.
- **Reduction %** = `(reference − new unit price) / reference × 100`.
  - Price override: the new unit price is the custom price.
  - Line discount: the new unit price is the line's unit price after the discount. Reductions add up, so a discount on top of an approved custom price is measured against the list price.
- Approval is required when the reduction % is **strictly greater** than `manualPriceManagerApprovalPercent`. Exactly equal does not need approval. A price increase never needs approval.
- Picking a **configured price list** for a line (`{ "priceListId": … }` on the price route) is audited but **never** needs approval, **by design**. Configured lists are prices the business already approved. Only a custom price (`customPriceCents`) is checked.
- `customPriceCents` is capped at `100000000` (1,000,000.00 MXN). Anything above that gets `400`. The quotation price route (`unitPriceCents`) has the same cap.
- Global discount: if **any** line goes over the threshold, the whole request needs one approval. That approval covers every line.
- If the threshold is `null`, or the reduction is at or below it, `approval` is **ignored**: no PIN check and no approver recorded. `reason`, if sent, is still audited.
- If no list prices the product at all, there is no reference: the change is audited without a percent and never needs approval.

### UI flow

1. Send the change as today.
2. If you get `422 APPROVAL_REQUIRED`, show the manager prompt with the numbers from the error: approver selector, PIN and reason.
3. Re-send the **same body** plus `reason` and `approval`.

Nothing is saved on any approval error, so the re-send is safe.

The person approving can be the cashier themselves **only if** they hold `validate:PriceOverride`. They still type their own PIN.

### Errors

All are `422`. Extra fields sit at the root of the standard error envelope.

`APPROVAL_REQUIRED` — the change exceeds the threshold and no `approval` was sent. For the global discount, the numbers describe the line with the largest reduction.

```json
{
  "statusCode": 422,
  "error": "APPROVAL_REQUIRED",
  "message": "APPROVAL_REQUIRED",
  "timestamp": "2026-12-05T16:30:00.000Z",
  "requestedReductionPercent": 30,
  "thresholdPercent": 20,
  "referencePriceCents": 1000,
  "kind": "PRICE_OVERRIDE",
  "itemId": "9c0e…",
  "itemIds": ["9c0e…"]
}
```

`requestedReductionPercent` has 2 decimals (e.g. `16.67`). `kind` is `PRICE_OVERRIDE` or `DISCOUNT`.

`APPROVAL_REASON_REQUIRED` — approval is needed and `approval` was sent, but there is no `reason`. This is checked **before** the PIN, so no PIN attempt is used up.

```json
{
  "statusCode": 422,
  "error": "APPROVAL_REASON_REQUIRED",
  "message": "APPROVAL_REASON_REQUIRED",
  "timestamp": "…"
}
```

`APPROVAL_NOT_ALLOWED` — the approver is not an active member of this branch or lacks `validate:PriceOverride`. This is checked before the PIN; the approver's PIN counter is not touched.

```json
{
  "statusCode": 422,
  "error": "APPROVAL_NOT_ALLOWED",
  "message": "APPROVAL_NOT_ALLOWED",
  "timestamp": "…"
}
```

`APPROVAL_PIN_NOT_SET` — the approver never set a PIN (§3).

```json
{
  "statusCode": 422,
  "error": "APPROVAL_PIN_NOT_SET",
  "message": "APPROVAL_PIN_NOT_SET",
  "timestamp": "…"
}
```

`APPROVAL_PIN_INVALID` — wrong PIN. The failure is recorded even though the request fails.

```json
{
  "statusCode": 422,
  "error": "APPROVAL_PIN_INVALID",
  "message": "APPROVAL_PIN_INVALID",
  "timestamp": "…",
  "remainingAttempts": 3
}
```

`APPROVAL_PIN_LOCKED` — the PIN is locked. This is also the answer to the 5th consecutive wrong PIN, and the correct PIN is refused too until `unlockAt`.

```json
{
  "statusCode": 422,
  "error": "APPROVAL_PIN_LOCKED",
  "message": "APPROVAL_PIN_LOCKED",
  "timestamp": "…",
  "unlockAt": "2026-12-05T16:45:00.000Z"
}
```

Validation (`400`, standard shape): `reason` shorter than 3 or longer than 200 characters after trimming; `approval` that is not an object; missing or empty `approverUserId`; `pin` that is not a 4–6 digit string; any extra key inside `approval` (there is **no** `reason` inside `approval` any more, per L4). Validation messages never echo the PIN.

`APPROVAL_REQUIRED` also has `itemIds`: **every** line over the threshold, not only the worst one (`itemId`). When converting a quotation these are **quotation line ids**.

Existing errors of these routes (`SALE_NOT_FOUND`, `SALE_UPDATE_FORBIDDEN`, `INVALID_PRICE_OVERRIDE_INPUT`, `INVALID_DISCOUNT_INPUT`, …) are unchanged.

**`approvalTarget` on the charge (added on branch `fix/charge-approval-target`).** The routes of this document carry one approval per request, so their errors are unchanged and have **no** `approvalTarget`. The charge (`POST /sales/drafts/:id/charge`) can carry up to four approvals that reuse these same errors; there, `APPROVAL_NOT_ALLOWED`, `APPROVAL_PIN_NOT_SET`, `APPROVAL_PIN_INVALID` and `APPROVAL_PIN_LOCKED` get an extra root key `approvalTarget`: `ZERO_TOTAL` (`approval` + `reason`), `RESERVED_STOCK` (`reservedStockApproval`, doc 70), `CREDIT_LIMIT` (`creditApproval`, doc 72) or `LINE` (an `unpricedLineApprovals` entry, doc 67) plus `lineId` and `lineIds`. Status (`422`), code, `remainingAttempts` and `unlockAt` are unchanged. Full contract and the order of the charge checks: doc 72 §13–§14.

The successful responses are the same draft DTOs as before. The audit is not exposed in the draft.

### 4.1 Quantity changes on a manual line — `PATCH /sales/drafts/:id/items/:itemId`

The reference price depends on the quantity tier. Without a re-check, a custom price set at a wholesale tier (for example 500 against a qty-10 tier of 600, 16.7 %) would keep counting as within the threshold after the quantity drops to 1, where the reference is 1000 and the reduction is 50 %.

- When the line has a **custom price** or a **manual discount**, changing its quantity runs the same check again against the reference at the **new** quantity. The line's manual price itself doesn't change.
- Over the threshold → `422 APPROVAL_REQUIRED` (same shape, `kind` = the line's manual kind). Re-send `{ "quantity": 1, "reason": "…", "approval": { "approverUserId": "…", "pin": "…" } }`. All of §4's errors apply.
- Every line of a sale opened from a quotation carries the quoted price as a custom price, so changing its quantity is re-checked too, against the sale's current list.
- Within the threshold, or a line without a manual price: unchanged behaviour. `reason` and `approval` are ignored, and no audit row is written.
- When the re-check passes **with approval**, one audit row is written with the line's manual `kind` (`PRICE_OVERRIDE` or `DISCOUNT`), `before = after` (the price didn't change), the new reference and the approver.
- **Adding units with `POST /sales/drafts/:id/items`** onto an existing custom-priced or manually discounted line is checked the same way. That route takes no approval, so over the threshold it returns `422 APPROVAL_REQUIRED`. Use the quantity `PATCH` with approval instead.

### 4.2 Converting a quotation — `POST /quotations/:id/convert-to-sale`

New **optional** body (an empty or missing body works as before):

```json
{
  "reason": "Precio pactado en la cotización",
  "approval": { "approverUserId": "4b1f…", "pin": "4821" }
}
```

- Lines that were **custom-priced on the quotation**, and lines that open on the sale with a **manual discount** (a quoted promotion that no longer applies), are measured against the **sale's** current list/tier, the same as §4. A custom-priced line is measured by its custom price; an automatic promotion that still applies on top isn't counted.
- Any line over the threshold → `422 APPROVAL_REQUIRED`. `itemIds` lists the **quotation line ids**, and `itemId` is the worst one. Nothing is created, the quotation stays `DRAFT`/`SENT`, and the **same `Idempotency-Key`** can be re-sent with `reason` + `approval`. Those two fields aren't part of the idempotency fingerprint.
- On success, the new sale gets one audit row per measured line (approved or not, like the draft routes), with `before = after` = the carried price.

## 5. Audit (L4)

Every manual price override and manual line discount writes one row per affected line to `sale_manual_price_audits`. The row is written in the same transaction as the draft change.

| Field                                          | Meaning                                                                                      |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `saleId`, `saleItemId`                         | the draft and line (kept even if the draft is deleted)                                       |
| `kind`                                         | `PRICE_OVERRIDE` \| `DISCOUNT`                                                               |
| `actorUserId`                                  | the cashier who made the change                                                              |
| `approverUserId`                               | the approver, or `null` when no approval was required                                        |
| `reason`                                       | the trimmed `reason`, or `null`                                                              |
| `beforeUnitPriceCents` / `afterUnitPriceCents` | line unit price before / after (equal for a quantity re-check or a quotation conversion)     |
| `referencePriceCents`                          | the list reference (see §4), `null` if nothing prices it                                     |
| `reductionPercent`                             | 2 decimals; negative for an increase (clamped at `-9999999999.99`); `null` without reference |
| `thresholdPercent`                             | the branch setting at that moment (`null` = off)                                             |
| `approvalRequired`                             | whether this line needed approval                                                            |

There is no read endpoint yet. Ask if you need one, e.g. a sale timeline or an approvals report.

## 6. Removing automatic promotions (T2)

Source: S4 + S5 of `odd/tasks/pos-manager-approval.md`, and the owner decision "Sigue quitada" (L2).

### 6.1 Permission

| Code                   | What it allows                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------ |
| `delete:SalePromotion` | Removing an **automatic** promotion (order or line) from a draft, and re-applying it |

- We used `delete`, a verb that already existed, on the new subject `SalePromotion`. No new action was added to `AppActions`. If your role editor lists actions per subject, add `SalePromotion`.
- Defaults: **Manager** has it, **Cashier** doesn't, and Super Admin gets it through `manage:all`. On existing databases, ops re-runs the same `scripts/ops/grant-pos-manager-approval-permissions.cjs` after deploying this release. It is idempotent and adds only the missing row.
- It shows up in `GET /auth/me/permissions`. Use it to decide whether to show the "Quitar" button on automatic promotions.
- The permission is checked against the **logged-in user**. No PIN is involved: a cashier without the permission can't remove an automatic promotion.

### 6.2 Remove — `DELETE /sales/drafts/:id/promotions/:promotionId`

Same route as today. Route permission: `update:Sale`. What happens depends on the promotion:

| The promotion is…                           | Result                                                                                      | Extra requirements                      |
| ------------------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------- |
| a **manual** promotion you opted in         | opted out, as today: it goes back to `applicable-promotions`                                | none (empty body still works)           |
| a **manual** promotion that is not opted in | vetoed, as today                                                                            | none                                    |
| **automatic** (order or line)               | **excluded** from this draft: it stays out on every recompute, and the exclusion is audited | `delete:SalePromotion` **and** `reason` |

Body (new, optional at the validation level):

```json
{ "reason": "Cliente no cumple la condición" }
```

`reason`: string, trimmed, 3–200 characters. Required (by the service) when the promotion is automatic.

**Which case is it? Read `method`** (S9) on `appliedOrderPromotion` / `items[].appliedPromotion` of the draft (field contract: §1 of `43-pos-sale-pricing-transparency.md`). It is computed with exactly the check this route uses:

| `method`      | "Quitar" (✕) button                                                               | Body                         | Result               |
| ------------- | --------------------------------------------------------------------------------- | ---------------------------- | -------------------- |
| `"MANUAL"`    | always shown, **no permission check, no reason dialog**                           | empty                        | opt-out (first row)  |
| `"AUTOMATIC"` | only when the user holds `delete:SalePromotion` (§6.1); ask for the reason first  | `{ "reason": "…" }` required | exclusion (last row) |
| `null`        | not a promotion: the seller's manual discount (remove it with the discount route) | —                            | —                    |

A `"MANUAL"` order or line promotion can only be one the seller opted in, so the legacy second row (manual, not opted in) never shows up from the draft.

Response `200`: the usual draft DTO. The removed promotion is no longer in `items[].appliedPromotion` / `appliedOrderPromotion`, and it is listed in `excludedPromotions` (§6.4) — except after a `MANUAL` opt-out, which goes back to `applicable-promotions` and is **not** listed there.

- **Idempotent:** removing a promotion that is already excluded returns `200` with the draft unchanged. The **first** exclusion (who, why, when) is kept and no new audit row is written. The permission and `reason` are still required.
- **Persistence:** the exclusion stays through every later recompute: adding or removing items, changing quantities, prices or discounts, switching the price list, and **assigning, changing or clearing the customer** ("Sigue quitada"). It only goes away through §6.3 (or with the draft itself).

Errors:

| Case                                                                                     | Status          | `error`                                                                   |
| ---------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------- |
| automatic promotion, caller lacks `delete:SalePromotion`                                 | 403             | `INSUFFICIENT_PERMISSIONS`                                                |
| automatic promotion, `reason` missing (or blank)                                         | 422             | `PROMOTION_EXCLUSION_REASON_REQUIRED`                                     |
| `reason` shorter than 3 / longer than 200 after trimming, not a string, unknown body key | 400             | standard validation error                                                 |
| the promotion id does not exist in this branch (and isn't opted in)                      | 422             | `PROMOTION_NOT_FOUND`                                                     |
| draft not found / not a draft / someone else's draft                                     | 404 / 409 / 403 | `SALE_NOT_FOUND` / `SALE_NOT_DRAFT` / `SALE_UPDATE_FORBIDDEN` (unchanged) |

Nothing is saved on any error. The permission is checked **before** the reason, so a cashier without the permission gets `403` even with no reason.

```json
{
  "statusCode": 422,
  "error": "PROMOTION_EXCLUSION_REASON_REQUIRED",
  "message": "PROMOTION_EXCLUSION_REASON_REQUIRED",
  "timestamp": "2026-12-05T16:30:00.000Z"
}
```

### 6.3 Re-apply (undo) — `POST /sales/drafts/:id/promotions/:promotionId/restore`

Route permissions: `update:Sale` **and** `delete:SalePromotion`.

Body (optional):

```json
{ "reason": "Sí aplica, se confirmó la credencial" }
```

`reason`: optional, trimmed, 3–200 characters. It goes into the audit.

- Removes the exclusion, recomputes and responds `200` with the draft DTO. The entry disappears from `excludedPromotions`.
- The promotion comes back **only if it is still eligible right now** (dates, customer, minimum amount, targets, capacity…). If it isn't, the draft simply has no promotion there. Compare `appliedOrderPromotion` / `items[].appliedPromotion` in the response to tell the two cases apart.
- Works for every entry in `excludedPromotions`, including ones without `excludedBy` (§6.4).
- Not excluded → `200`, draft unchanged, no audit row (idempotent).
- For **manual** promotions you can keep using `POST /sales/drafts/:id/manual-promotions/:promotionId` (it also clears a veto, with `update:Sale` only).

| Case                                            | Status          | `error`                   |
| ----------------------------------------------- | --------------- | ------------------------- |
| missing `update:Sale` or `delete:SalePromotion` | 403             | standard                  |
| invalid `reason` / unknown body key             | 400             | standard validation error |
| draft not found / not a draft / someone else's  | 404 / 409 / 403 | unchanged codes           |

### 6.4 How exclusions appear in the draft — `excludedPromotions`

New key, **DRAFT responses only** (additive): every draft-returning route (`GET /sales/drafts`, `GET /sales/drafts/:id`, every mutation, and `sale` in the quotation conversion response). Confirmed and canceled sales don't have it.

```json
{
  "id": "5d1c…",
  "status": "DRAFT",
  "appliedOrderPromotion": null,
  "excludedPromotions": [
    {
      "promotionId": "0b7e…",
      "title": "Regalo de bienvenida",
      "scope": "ORDER",
      "excludedBy": { "id": "4b1f…", "name": "Ana López" },
      "reason": "Cliente no cumple la condición",
      "excludedAt": "2026-12-05T16:31:02.118Z"
    }
  ]
}
```

| Field         | Meaning                                                                                                                           |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `promotionId` | the excluded promotion (use it for §6.3)                                                                                          |
| `title`       | the promotion's **current** title. `null` only if the promotion can't be read any more                                            |
| `scope`       | `"ORDER"` (order discount) or `"LINE"` (any line promotion: product discount, 2x1 / BXGY, advanced). `null` together with `title` |
| `excludedBy`  | `{ id, name }` of the user who removed it. `null` for exclusions without an actor (see below)                                     |
| `reason`      | the trimmed reason. `null` for exclusions without an actor                                                                        |
| `excludedAt`  | when it was removed (ISO). Treat `null` as unknown                                                                                |

Order: oldest exclusion first. `[]` when nothing is excluded.

**Entries without an actor** (`excludedBy: null`, `reason: null`): promotions excluded by the system, not by a person:

- the **quotation conversion** excludes automatic promotions so the sale opens at exactly the quoted total (they are also in `suppressedPromotions` of that response), and it carries over the quotation's own exclusions;
- exclusions made before this release;
- a **manual** promotion that was not opted in and was removed with the legacy `DELETE`.

Show these too, ideally as «Promoción no aplicada: "…"» instead of «Quitaste…». Undo (§6.3) works the same way and needs the same permission.

Banner suggestion: «Quitaste "{title}"» + «{excludedBy.name}: {reason}» + "Deshacer" (only when the user holds `delete:SalePromotion`).

If a promotion is **deleted** from the catalog, its exclusion goes away with it: the draft can't apply a promotion that no longer exists, so there is nothing to undo. Its audit rows stay.

### 6.5 Audit

Every removal of an automatic promotion and every restore writes one row to `sale_promotion_exclusion_audits`, in the same transaction as the draft change:

| Field                     | Meaning                                                                   |
| ------------------------- | ------------------------------------------------------------------------- |
| `saleId`, `promotionId`   | the draft and promotion (kept even if either is deleted later)            |
| `action`                  | `EXCLUDED` \| `RESTORED`                                                  |
| `actorUserId`             | who did it                                                                |
| `reason`                  | mandatory for `EXCLUDED`, optional for `RESTORED`                         |
| `promotionTitle`, `scope` | snapshot taken at that moment (`null` if the promotion no longer existed) |
| `createdAt`               | when                                                                      |

The draft exclusion itself also keeps who, why and when (`excludedPromotions`). Manual opt-outs and system exclusions are not audited. There is no read endpoint yet. Ask if you need one.
