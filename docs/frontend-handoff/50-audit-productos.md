# 50 · Audit fixes — Productos, catálogo en línea (backend, 2026-12-05)

Branch `feat/audit-fixes-backend` (no deploy, no push). Sources: `odd/audit-input/findings/productos.md`, `chatbot-catalogo.md`, `admin-sistema.md` (ADMIN-SISTEMA-08); owner decision D15 («Variante sin precio propio: que tome el precio del producto principal»).

No migration. No route, permission or guard changes. Permissions are checked by permission, never by role name.

---

## 1 · D15 / PRODUCTOS-01 / CHATBOT-CATALOGO-04 — variante sin precio propio

**Rule.** A variant **has its own price** when it has a positive price in the default list (PUBLICO, `GlobalPriceList.isDefault = true`) — the «Precio público» column of the variants table. A variant **without** its own price (no row, or `0.00`) is priced like its parent product.

| Where | Before | Now |
|---|---|---|
| POS catalog — `GET /sales/pos-catalog` and `GET /sales/pos-catalog/:productId`: `variants[].price` | `{ priceCents: 0, … }` | the product PUBLICO price, `priceListName` of the product row |
| Add item / quotations / charge validation (`getProductInfoForSale`) | `unitPriceCents: 0` | product PUBLICO price |
| Line repricing by list (sale list, per-item list, quotations, backorder reference price) | variant row only; a variant with no row in list L fell back to PUBLICO (0) | variant row in L if positive; else the **product row in L** (tier-aware); a ≤ 0 non-default result is still omitted → the caller's PUBLICO fallback (now the product PUBLICO for an ownless variant) |
| Applicable price lists of a line (POS list picker / override validation) | variant rows only | product lists (a positive own row in a list wins) |
| Public store list `GET /public/catalog/:slug/products` | a product with variants needed a variant priced in the selected list → products whose variants had no price **disappeared** | eligible when it has a positive product price in the selected list and a public variant that is priced there **or** has no own price |
| Public store detail / cart validate / price sort | ownless variants hidden / `PRICE_NOT_AVAILABLE_IN_CONTEXT` | ownless variants show/charge the product price in the selected list; «Desde» and `price_asc/desc` use it |
| Chatbot catalog (search, stock check) | `variantPrices: []` → no price | inherited price |

**Unchanged on purpose (variants with their own price):**

- A variant with its own price keeps it everywhere.
- A variant **with** own PUBLICO price but no positive price in another list L: the line resolver still omits it and the caller falls back to PUBLICO (the variant's own PUBLICO), never the product's L price (it could be a bigger presentation). In the store context L that variant stays hidden, as before.
- A product with variants but **no** positive product price in the selected list is still not listed.
- Hidden-price / prescription products and `OFF` variants never receive a price.

**Contract shape:** no new fields; only the values above change. **UI suggestion (PRODUCTOS-01 frontend half):** in the variants table, show «Usa el precio del producto ($120.00)» when «Precio público» is empty/0 instead of «$0.00».

---

## 2 · PRODUCTOS-11 — búsqueda por palabras (lista de productos y catálogo POS)

`GET /products?search=` (alias `q`) and `GET /sales/pos-catalog?q=`:

- **Every word** must match, in any order, in any of: product name, SKU, barcode, **brand name** (new), or a **variant's name, SKU or barcode** (new for `GET /products`). «alimento gato» finds «Alimento para Gato Adulto…»; «AUDIT-PROD-4-CH» finds the product of that variant.
- Words: split on spaces; connectors (`de, del, la, las, el, los, para, con, y, en, a, al, un, una, por`) are ignored unless the search has nothing else; a plural is reduced to its singular stem («croquetas» → «croqueta», «collares» → «collar»); words with digits (SKUs, barcodes, sizes) are kept intact; at most 8 words.
- Case-insensitive. **Not accent-insensitive** yet («jabon» does not find «jabón»).
- Response shape unchanged.

## 3 · CHATBOT-CATALOGO-01 — tienda: buscar con varias palabras

`GET /public/catalog/:slug/products?q=` uses the same word rules (§2): «croqueta perro» and «croquetas perro adulto» find the products that contain every word, in name, brand or public variant name/option/value (or, with «Mostrar solo productos con ficha publicada», in the published title/description or brand). Same limits: no accent folding. Response shape unchanged.

## 4 · ADMIN-SISTEMA-08 — cambios del catálogo en línea visibles al instante

Store reads now answer `Cache-Control: public, no-cache` (was `public, max-age=60` / `max-age=300`):

- `GET /public/catalog/branches`, `GET /public/catalog/:slug/branch`, `GET /public/catalog/:slug/price-contexts`, `GET /public/catalog/:slug/products`, `GET /public/catalog/:slug/products/:productId`.
- Browsers/CDNs may keep the response but must revalidate on every visit; the API sends a weak `ETag`, so an unchanged response costs a `304 Not Modified`. A saved setting (publish/unpublish, stock display, prices, product switches) shows on the next visit. There is no server-side cache to invalidate.
- Unchanged: `POST …/cart/validate` (`no-store`) and the share-preview HTML pages (`/share/...`, `max-age=300/60`, for link unfurling).
- Frontend: the «Los clientes lo verán en unos minutos» notice is no longer needed. If the store app keeps its own in-memory cache (e.g. a query cache with `staleTime`), refetch on focus/navigation.

## 5 · PRODUCTOS-23 — clave SAT con descripción para quien puede ver el producto

`GET /products/:id` (and every response built from it: create/update product) adds:

```json
{ "satKey": "10121600", "satKeyDescription": "Alimento para pájaros y aves de corral" }
```

- `satKeyDescription: string | null` — `null` without a key or for a key that is not in the SAT catalog.
- Gated by the product read (`read:Product`), so a user without `read:SatKey` (e.g. Vendedor) no longer needs `GET /sat-keys/:key` (which still requires `read:SatKey`). Frontend: show `satKey — satKeyDescription` from the product and skip the `/sat-keys/:key` call when the description is present.

## 6 · PRODUCTOS-20 — marcas y categorías repetidas

`POST/PATCH /brands` and `POST/PATCH /categories`: a name equal to another brand/category **ignoring case, accents and repeated spaces** is refused:

```http
HTTP/1.1 409 Conflict
{ "error": "ENTITY_ALREADY_EXISTS", "message": "Brand \"Kong\" already exists" }
```

- The message names the **existing** record («Kong» when creating «KONG»), so the UI can say «Ya existe la marca «Kong»» and offer to pick it.
- Re-casing the same record («Juguetes» → «JUGUETES») is allowed.
- **Existing duplicates are not merged** (data cleanup, owner decision): «Kong»/«KONG», «Nupec»/«NUPEC» (exact case duplicates), and the near duplicates «Acuario»/«Acuarios», «Accesorios»/«Accesorios y correas», «Alimentos»/«Alimento para …». Merging means re-pointing `products.brandId/categoryId` and deleting the extra row; to confirm on production data first.

## 7 · PRODUCTOS-06 — familia «Starter: General» (not changed)

The family and its English attributes («Features», «Finish», «Notes», «Reusable», «Weight») come from the editorial vocabulary seed (`prisma/editorial-vocabulary-seed.data.ts`, `STARTER_V1`), which the production vocabulary install keeps on purpose («never retires editorial state»), and «Audit Producto 1» is published with it. Hiding it needs a schema column (proposal: `editorial_families.archivedAt TIMESTAMP(3) NULL`, families with it set not offered for new drafts) plus a vocabulary data migration to relabel or retire it — owned by the schema/seed unit and an owner decision. No API change tonight.

---

## 8 · D7 / PRODUCTOS-02 — margen y ganancia sin IVA

Owner decision D7: «Calcularlos sin IVA.» Every server-computed `margin` now takes the IVA out of the captured price before subtracting the net cost:

```
netPrice = round(price / (1 + IVA rate))
amount   = netPrice − purchase net cost        (variant cost override, else product net cost)
percent  = round(amount / netPrice × 100)      (0 when netPrice ≤ 0)
```

- **Where:** `margin` and `tierPrices[].margin` of the product price lists (`GET /products/:id` → `priceLists[]`, `GET /products/:id/price-lists`, `PATCH /products/:id/price-lists/:priceListId`) and of the variant prices (`variants[].variantPrices[]`, `GET/PUT /products/:productId/variants/:variantId/prices[/:priceListId]`). No analytics/report endpoint exposes a margin (checked) — nothing else changed.
- **IVA rate** = the product's `ivaRate` (16 % / 8 % / 0 % / exento = 0). A product with `chargeProductTaxes = false` has no IVA inside its price → net price = price.
- **IEPS stays inside the price** (only IVA is removed), the same rule the frontend applies — **pending owner decision**; if the owner decides IEPS also is not gain, the divisor becomes `1 + IVA + IEPS` in `src/products/domain/price-margin.ts`.
- Audit example: $199.90 with IVA 16 %, cost $100.00 net → `{ amountCents: 7233, amountDecimal: 72.33, percent: 42 }` (was `9990 / 50 %`); Mayoreo $180 → `5517 / 36 %` (was `8000 / 44 %`). IVA 0 % products: unchanged figures.
- **Contract shape unchanged** (`{ amountCents, amountDecimal, percent }`); only values change for taxed products. Prices themselves are untouched. The frontend can keep its own calculation or switch back to the server value — both now agree.

## 9 · PRODUCTOS-08 — eliminar un producto con ventas

`DELETE /products/:id` of a product that history still references now answers **409** with a specific code (checked before any stock is journaled; nothing is deleted):

```http
HTTP/1.1 409 Conflict
{ "statusCode": 409, "error": "PRODUCT_HAS_SALES",
  "message": "El producto tiene ventas registradas y no se puede eliminar. Puedes retirarlo de la venta.",
  "timestamp": "…" }
```

| `error` | Reference | Notes |
|---|---|---|
| `PRODUCT_HAS_SALES` | sale lines (any variant) | reported first |
| `PRODUCT_HAS_QUOTATIONS` | quotation lines | |
| `PRODUCT_HAS_ORDERS` | legacy order lines | |
| `PRODUCT_HAS_BACKORDERS` | backorders of any status | (`PRODUCT_HAS_ACTIVE_BACKORDERS` is a different rule: adding variants) |
| `PRODUCT_HAS_EDITORIAL_CONTENT` | catalog editorial state (ficha) | |
| `PRODUCT_IN_USE` | any other restricting relation (fallback, e.g. a reference created while deleting) | |

- `message` is Spanish and safe to show as is; the UI should switch on `error`. The generic 400 «Invalid relation reference» no longer happens for product deletion.
- **No archive yet** (schema change owned by another unit). Meanwhile **«Retirar de la venta» = `PATCH /products/:id { "sellInPos": false, "includeInOnlineCatalog": false }`** (existing fields) — offer it in the 409 dialog.
- **Archive proposal (schema unit):** `products.archivedAt TIMESTAMP(3) NULL` (+ `archivedById`); `POST /products/:id/archive` / `…/unarchive` (`update:Product`); archived products hidden from the POS catalog, the store and `GET /products` by default (`?archived=true` to list them), history (sales, kardex, reports) untouched.
- Out of scope: deleting a **variant** that has sales still answers the generic Prisma error.

## 10 · PRODUCTOS-10 — kárdex: folio de la venta

`GET /inventory/movements?productId=…` items add two fields:

```json
{ "type": "SALE", "group": { "type": "SALE", "id": "<saleId>" },
  "saleId": "<saleId>", "saleFolio": "A-202612-000018", … }
```

- `saleId: string | null` — set for every movement of a sale group (`SALE` and `SALE_CANCELLATION`); `null` for adjustments, initial stock, removals, backorders.
- `saleFolio: string | null` — the sale's folio; `null` for non-sale movements, a sale without folio, or a sale no longer readable in the tenant. Folios are read in one tenant-scoped query per page (no N+1).
- Frontend: show «Venta A-202612-000018» and link to the sale with `saleId`. Additive; no other change. The movement embedded in an adjustment response (`POST /inventory/adjustments`) always has both `null` (a replayed pre-change receipt may omit them).

## 11 · D3 / PRODUCTOS-12 / ROLES-21 — costo y margen solo con `read:ProductCost`

Owner (verbatim): «Que no los vean; solo inventario o gerencia.» New permission **`read:ProductCost`** (grants and ops script: `51-audit-auth-admin.md` §5–§6; default holder: Manager; Super Admin via `manage:all`; `manage:Product` does **not** imply it).

Without `read:ProductCost`, every response of the `/products` controller **omits** (the key is absent, not `null`) these keys at any depth:

| Key | Where it appears |
|---|---|
| `purchaseCost` (`mode`, `netCents`, `grossCents`, `netDecimal`, `grossDecimal`) | product detail and write echoes |
| `purchaseCostMode`, `purchaseNetCostCents`, `purchaseGrossCostCents` | `GET /products` rows; variants (`purchaseNetCostCents`) |
| `purchaseNetCostDecimal`, `purchaseGrossCostDecimal` | variants |
| `margin` (`amountCents`, `amountDecimal`, `percent`) | `priceLists[]`, `variantPrices[]` and their `tierPrices[]` |

Routes: `GET /products`, `GET /products/:id`, `GET /products/:id/variants`, `GET /products/:productId/variants/:variantId/prices`, `GET /products/:id/price-lists`, and the responses of `POST /products`, `PATCH /products/:id`, archive/restore, variant create/update, variant price upserts and price-list updates. Everything else in those bodies is unchanged. With the permission the bodies are exactly as before.

- **Writing is unchanged:** `create`/`update:Product` still accept `purchaseCost` and variant `purchaseNetCostCents` (whoever captures purchases types the cost). Without `read:ProductCost` the echo just omits them. Frontend: without the permission hide «Costo», «Margen», «Ganancia» and the cost inputs on edit (send no cost field, so the stored cost is kept) — or show a write-only cost input if the owner wants editors to set it blind.
- **Detect it** with the permission list in the session (`read:ProductCost` / `manage:all`), not with the absence of keys.
- **Not affected:** POS catalog (`GET /sales/pos-catalog*`), inventory/kárdex (`/inventory/*`) and the online store/chatbot never carried cost (pinned by `public-catalog.controller.detail.spec.ts`). `GET /procurement/purchase-orders/current-cost` (D30) keeps its own gate (`read:ProcurementPurchaseOrder` + `read:Product`): purchasing inherently needs the cost.
