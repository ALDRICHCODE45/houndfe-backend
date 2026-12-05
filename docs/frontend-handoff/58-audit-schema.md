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
