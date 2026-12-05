# 58 — Audit fixes: schema items (D32, D33, …)

Source: `odd/audit-input/audit-fixes.md` (S1 D32, D33), `odd/audit-input/findings/chatbot-catalogo.md` (CHATBOT-CATALOGO-02, -17) and frontend admin/roles addendum L4 in `odd/tasks/audit-fixes-backend.md`: «D32 branch WhatsApp field (tenant or catalog settings, public catalog reads it); D33 GlobalPriceList customer-facing name».

**Status:** built on branch `feat/audit-fixes-backend`. **Not committed, not pushed, not deployed.**
Migration: `prisma/migrations/20261212000000_catalog_whatsapp_and_price_list_customer_name` (additive: two nullable columns, no backfill).

Other schema items get their own sections in this file later.

---

## D32 — WhatsApp number of the online store

Owner: «En Configuración > Catálogo en línea. El número me lo tenés que dar vos.» The owner types the number in. The backend only stores it and shows it. It never sends anything.

### 1. Admin: `GET /catalog-settings` / `PATCH /catalog-settings`

Same routes and permissions as today: `read:TenantCatalogSettings` / `update:TenantCatalogSettings`.

- **Response (GET and PATCH)** now has `whatsappNumber: string | null`:

```json
{
  "tenantId": "…",
  "catalogPublished": true,
  "catalogRequiresPublishedEditorial": false,
  "effectivePublication": true,
  "priceContexts": [ … ],
  "stockPresentationDefault": { "mode": "SYSTEM_STATUS", "customQuantity": null },
  "whatsappNumber": "+5215512345678",
  "warnings": [],
  "updatedAt": "…"
}
```

- **PATCH body**: new optional field `whatsappNumber`.
  - `"+52 1 55 1234 5678"`: the backend removes spaces, `-`, `.`, `(` and `)`, then stores `"+5215512345678"`.
  - The stored value must be E.164: `+`, then a country code that does not start with 0, then 8 to 15 digits in total. Example for Mexico: `+52…`. If the field has no `+` (for example `5512345678`), the backend returns `400` with the message `whatsappNumber must be an E.164 number: + country code and 8 to 15 digits (e.g. +5215512345678)`. The FE should add the country code, or ask for it.
  - `null` or `""`/blank removes the number. If you leave the field out, the number does not change.
  - The audit event `catalog-settings.updated` lists `whatsappNumber` in `changedFields` (the field name only, never the number).

### 2. Store: public routes

The number appears read-only in the same `whatsappNumber` field the store already reads:

- `GET /public/catalog/:tenantSlug/branch` → `whatsappNumber`
- `GET /public/catalog/branches` → `whatsappNumber` on every branch

Resolution: the number the owner typed for that branch comes first. If the branch has none, the store gets the bot's global number (`PUBLIC_BOT_WHATSAPP`, as before). If neither is set, the store gets `null`. The response shape is unchanged: only where the value comes from changed. When `whatsappNumber` is not `null`, show «Pedir por WhatsApp» / «Preguntar por WhatsApp».

---

## D33 — «Nombre para clientes» on each price list

Owner: «Un campo “Nombre para clientes” en cada lista, por ejemplo “Precio regular”.» Today the store shows «Precios: PUBLICO».

### 1. Admin: `/price-lists`

Same routes and permissions as today (`read|create|update|delete:GlobalPriceList`).

- **Rows** returned by `GET /price-lists`, `POST /price-lists` and `PATCH /price-lists/:id` now include `customerFacingName: string | null`. There is no detail route. Use the list.
- **`POST /price-lists`**: optional `customerFacingName`, a string of at most 60 characters, or `null`. The backend trims it. A blank value is stored as `null`.
- **`PATCH /price-lists/:id`**: optional `customerFacingName`. `null` or blank clears it. If you leave it out, it does not change. A string over 60 characters, or a value that is not a string, returns `400`.
- **Change: the default list `PUBLICO`** now accepts `customerFacingName` (for example «Precio regular»). It still returns `422 DEFAULT_PRICE_LIST_PROTECTED` if the body includes `name`, even together with `customerFacingName`. An empty PATCH body on `PUBLICO` now returns `200` with the row unchanged. Before this change it returned `422`.

```json
PATCH /price-lists/<publico-id>
{ "customerFacingName": "Precio regular" }
```

### 2. Store: public routes

Every place the public catalog sends a price-list name now sends `customerFacingName`. When that is not set, it sends the internal `name`. The field is still `name`, so the FE does not need to change anything:

- `GET /public/catalog/:tenantSlug/price-contexts` → `[{ priceListId, name, isCatalogDefault }]`
- `priceContext.name` on `GET /public/catalog/:tenantSlug/products` and `GET /public/catalog/:tenantSlug/products/:productId` (context responses)

The order of `price-contexts` has not changed: the default list first, then the rest by **internal** name.

### 3. Not changed (staff screens, internal name on purpose)

POS / product price tables (`priceListName`), quotations, customers, promotions, chatbot requests (staff review) and the CSV export still show the internal `name`. The chatbot API does not send list names to customers. No PDF template prints a list name.

---

# W3b2 — schema follow-ups (ENVIOS-06, PRODUCTOS-08, D8, D9, COT-16, D17)

Source: the «needs schema» notes in handoffs 48 (§8), 50 (§9), 52 (§1, §2) and 56 (§11.2, §11.4).

**Status:** built on branch `feat/audit-fixes-backend`. **Not committed, not pushed, not deployed.**
Migration: `prisma/migrations/20261213000000_audit_schema_followups`. It is additive: nullable columns, one new enum value, `sale_manual_price_audits.saleItemId` made nullable, and one new table. The only backfill is for COT-16: converted quotations get `sentAt = convertedAt`.

Every route keeps the guard chain `JwtAuthGuard → TenantContextGuard → PermissionsGuard`. Access is checked by permission, never by role name.

---

## ENVIOS-06 — the timeline shows who did each action

Handoff 48 §2 said that `timeline[].actor` was always `null`. Now the backend stores the **logged-in user** who does each action and returns them. It never falls back to the assigned driver.

| Event | `actor` is… |
| --- | --- |
| `ROUTE_CREATED` | the user who called `POST /delivery-routes` |
| `ROUTE_STARTED` | the user who called `POST /:id/start` |
| `STOP_CHECKED_IN` | the user who called `POST /:id/stops/:stopId/check-in` (the driver or a manager) |
| `STOP_SKIPPED` | the user who called `POST /:id/stops/:stopId/skip` |
| `ROUTE_COMPLETED` | the user whose check-in or skip closed the last open stop |
| `ROUTE_CANCELLED` | the user who called `POST /:id/cancel` |

- The shape has not changed: `actor: { id, name } | null`.
- `actor` is `null` for events recorded **before** this migration, and for users who were deleted afterwards (`ON DELETE SET NULL`). Show «—» in those cases. Do not fall back to `route.driver`.
- **New stop field** (in every route response): `skippedAt: string | null`. This is the time of the skip. Stops skipped before this field existed have `skippedAt: null`. For those, use `completedAt`, which still records when the stop was resolved. `STOP_SKIPPED.at` uses `skippedAt` and falls back to `completedAt`.
- Columns: `delivery_routes.createdByUserId / startedByUserId / completedByUserId / cancelledByUserId`, `delivery_route_stops.checkedInByUserId / skippedByUserId / skippedAt`.

## PRODUCTOS-08 — «Archivar» a product

### `POST /products/:id/archive` / `POST /products/:id/restore`

- Permission: **`update:Product`**, for both. Archiving can be undone, the product's history is untouched, and it works like «Retirar de la venta». It is an edit, not a delete, which matches the customer archive routes. `delete:Product` alone is **not** enough.
- Both return `200` with the same body as `GET /products/:id`, which now has `archivedAt: string | null` and `archivedBy: string | null` (a user id). `404` for an unknown product, or one from another sucursal.
- Both are idempotent:
  - Archiving a product that is already archived keeps the first `archivedAt` and `archivedBy`.
  - Restoring an active product changes nothing.
- An archived product is allowed to have sales. Archive is what the UI should offer when `DELETE` returns `409 PRODUCT_HAS_SALES` (handoff 50 §9). Once archive exists, «Retirar de la venta» = archive.

### Where archived products are hidden

| Read | Behaviour |
| --- | --- |
| `GET /products` | Hidden by default. New query param `archived`: `exclude` (the default), `include` (everyone), `only` (archived only). Any other value returns `400`. Rows include `archivedAt` / `archivedBy`. |
| `GET /products/:id` | Still readable (sales and kardex link to it), with `archivedAt` |
| POS catalog `GET /sales/pos-catalog` (items, `total`, `categoryCounts`) and `GET /sales/pos-catalog/:productId` | Hidden (`404` on the detail) |
| `POST /sales/drafts/:id/items`, `POST /quotations/drafts/:id/items` | A **new** line for an archived product returns `422 PRODUCT_ARCHIVED`. Lines that are already on a draft keep working (re-pricing, charge, conversion). |
| Online store: product lists (with or without a price context), the chatbot word search, facets, product detail | Hidden, the same as `includeInOnlineCatalog: false`. A cart that contains one rejects it the same way it rejects a product that is not in the catalog. |
| Sales, quotations, kardex, reports | Unchanged |

Not covered by this unit (other owners): `GET /search` (Ctrl K, `src/search`) and the editorial and chatbot readers outside `src/public-catalog` still list archived products.

## D8 — free-text note when cancelling a sale

### `POST /sales/:id/cancel`

```jsonc
{ "reason": "OTHER", "cancelNote": "El cliente se llevó otro modelo" }
```

- `reason` is unchanged and still **mandatory**.
- `cancelNote` is optional:
  - The backend trims it.
  - A blank value is treated as no note.
  - The maximum length is 500 characters. A longer value, or a value that is not a string, returns `400`.
- It is not part of the idempotency check. A retry with an edited note replays the first answer and keeps the first note.
- `GET /sales/:id` now returns **`cancelNote: string | null`**, next to `cancelReason` / `canceledBy`.
- The cancel response itself is unchanged.

## D9 — $0.00 approvals are stored as audit rows

The wire is unchanged (handoff 52 §2). An approved $0.00 charge now also writes **one row** to `sale_manual_price_audits`, in the same transaction as the charge:

- `kind: 'ZERO_TOTAL'` (new enum value)
- `saleItemId: null`: the row applies to the whole sale, not to one line
- `actorUserId` = the cashier
- `approverUserId` / `reason` = the manager and the reason given in the request
- `beforeUnitPriceCents` = the total of the line prices before any discount or promotion
- `afterUnitPriceCents: 0`
- `approvalRequired: true`
- `referencePriceCents`, `reductionPercent`, `thresholdPercent`: `null`

The `sale.zero_total_approved` outbox event is still published. There is no read route for the audit yet. If the FE lists audit rows in the future, it must handle `saleItemId: null`.

## COT-16 — `sentAt` on quotations

- Every quotation response (`GET /quotations`, `GET /quotations/:id`, every draft mutation, `POST /quotations/drafts/:id/send`, and conversion reads) now has **`sentAt: string | null`**.
- `send` sets `sentAt`.
- `POST /quotations/:id/convert-to-sale` sets `sentAt` to the conversion time **only when it is still null**, so a quotation converted without being sent counts as sent at its conversion. A quotation that was already sent keeps its send time.
- Backfill: converted quotations got `sentAt = convertedAt`. Quotations that were already `SENT` / `CANCELLED` before this migration keep `sentAt: null`, because their send time was never stored. Show «—» for those.

## D17 — audit table for quotation manual prices

The wire of `PATCH /quotations/drafts/:id/items/:itemId/price` is unchanged (handoff 56 §9). The log line `quotation.manual_price.approved` has been replaced by a **row in `quotation_manual_price_audits`**. The row is written in the same transaction as the new price.

- One row is written for **every** manual price change made by a logged-in user, like the POS:
  - Within the threshold: `approvalRequired: false`, `approverUserId: null`, with `reason` if one was sent.
  - Approved above the threshold: `approvalRequired: true`, with the approver and the reason.
  - Refused (422) or wrong PIN: nothing is written.
- The columns are the same as `sale_manual_price_audits`, plus `quotationId` (FK, cascade on delete) and `quotationItemId`.
- The table is tenant-scoped.
- Not changed: at conversion, a price that was approved on the quotation is still checked again against the sale's current list (handoff 56 §9). Skipping that second PIN using this table is future work.
