# 47 — Global search `GET /search` (Ctrl K palette)

Source: `odd/tasks/global-search.md` (T2, S1–S4, S6–S8; T3, S9). The final contract is the frontend's direction A (2026-12-05).

**Status:** built on branch `feat/global-search`. **Not merged, not pushed, not deployed.** It needs three migrations, in order: `20261208000000_global_search_indexes` (indexes only), `20261209000000_search_sku_expression_index` (swaps the SKU indexes for expression indexes, no data change) and `20261209010000_search_recents` (new `search_recents` table, §7). The quotation folio from doc 46 (`20261207000000_quotation_folio`) must be deployed first.

Shapes come from the code: `src/search/domain/search.types.ts`, `src/search/presentation/search-query.dto.ts`, `src/search/application/search.service.ts`, `src/search/infrastructure/*-search.reader.ts`. The real-PostgreSQL spec is `src/search/search.integration.spec.ts`.

## 1. Request

```
GET /search?q=<text>&scopes=<csv>&limit=<n>
Authorization: Bearer <token>
```

| Param    | Rules                                                                                                                                                                              |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `q`      | Required string, at most 200 characters. The server trims it, collapses repeated spaces and keeps the first 100 characters. A blank `q` returns every allowed group with no items. |
| `scopes` | Optional CSV of `products,customers,sales,orders,quotations,shipments`. Absent means all of them. An unknown value returns `400` (`LISTING_INVALID_ENUM_VALUE`).                   |
| `limit`  | Items per group. Default `3` (the «Todo» view), range `1`–`10`. Anything else returns `400`.                                                                                       |

Results are always limited to the caller's sucursal (tenant). The route needs no permission of its own. **Each scope appears only if the caller can `read` its subject.** A scope without permission is left out of `groups`. It never causes a `403`.

| Scope        | Needs            |
| ------------ | ---------------- |
| `products`   | `read:Product`   |
| `customers`  | `read:Customer`  |
| `sales`      | `read:Sale`      |
| `orders`     | `read:Sale`      |
| `quotations` | `read:Quotation` |
| `shipments`  | `read:Shipment`  |

## 2. Response

```ts
{
  groups: Array<{
    scope: 'products' | 'customers' | 'sales' | 'orders' | 'quotations' | 'shipments';
    total: number;          // matches, capped at 100
    totalCapped: boolean;   // true when there are more than 100
    hasMore: boolean;       // total > items.length
    items: Array<{
      id: string;
      title: string;
      subtitle?: string;
      match?: { field: string; value: string }; // only when the hit is not in the title
      meta: object;         // per scope, see §3
    }>;
  }>;
  exact: { scope: Scope; item: Item } | null;   // §4
}
```

- `groups` holds each allowed, requested scope once, always in this order: products, customers, sales, orders, quotations, shipments. A scope with no matches is still listed, with `total: 0` and `items: []`.
- Item order: exact match first, then prefix, then "contains", then "all words present". Ties go to name (products, customers) or newest first (sales, orders, quotations, shipments).
- **Accents and case are ignored on both sides.** `croqueta` finds «Croquetas», `jose perez` finds «José Pérez». In name fields (product name, customer name, business name, a sale's customer) every word must appear, in any order. `premium croqueta` finds «Croquetas Premium Adulto».

## 3. Items per scope

### products

The products are the ones the POS catalog shows (`sellInPos = true`, products and services alike). The search matches name, SKU and barcode on products and on variants.

```json
{
  "id": "6f0c…",
  "title": "Croquetas Premium Adulto",
  "subtitle": "Marca · CRQ-001",
  "match": { "field": "sku", "value": "CRQ-001" },
  "meta": {
    "productId": "6f0c…",
    "variantId": null,
    "sellInPos": true,
    "stock": 5,
    "addable": true,
    "priceCents": 25000,
    "sku": "CRQ-001",
    "barcode": "0012345678905",
    "brand": "Marca",
    "isService": false,
    "hasVariants": false
  }
}
```

- `stock` is the quantity the POS catalog shows. It is `null` for services and for products that don't track stock.
- `addable` = `sellInPos && (stock === null || stock > 0)`.
- `priceCents` is the PUBLICO price (the default list). For a variant row it is the variant's price.
- `match` is set when the hit came from `sku` or `barcode`.
- **Variant rows.** If the hit is on a variant (its SKU or barcode, or a name such as «arena 5kg» = product name + variant name), the item is that variant: `id` = the variant id, `title` = `"Arena Sanitaria — 5kg"`, `meta.variantId` is set, and stock and price are the variant's.
- **Additive field `hasVariants`** (not in S7). When the product's own name, SKU or barcode matches and the product has variants, the item is the parent product with `variantId: null` and `hasVariants: true`. On that row, `addable` is always `false` because a variant has to be picked first. `stock` is the sum of all variants and `priceCents` is the lowest variant price (`null` if the product has no variants). Open the variant picker for these rows.

### customers

The search matches «first name + last name», business name, email, and the names of the customer's **active** pets. It also matches **phone digits, but only for callers with `read:CustomerPhone`** (S8).

```json
{
  "id": "c1…",
  "title": "José Pérez",
  "subtitle": "jose@example.com",
  "match": { "field": "pet", "value": "Firulais" },
  "meta": {
    "customerId": "c1…",
    "phone": "+525512345678",
    "petNames": ["Firulais"],
    "purchasesCount": 2,
    "lastPurchaseAt": "2026-12-03T18:00:00.000Z"
  }
}
```

- `subtitle` = business name, else email, else no subtitle.
- `match.field` is one of `pet`, `email`, `businessName` or `phone`.
- `phone`: callers **with** `read:CustomerPhone` get the full E.164 number (`+525512345678`). Callers **without** it get `55 **** 5678`. This is the same serializer the chatbot inbox uses. Show the value as it comes. Never mask it yourself.
- **Without `read:CustomerPhone`, a query made only of digits and phone separators (`+ ( ) - .` and spaces) never matches customers.** The `customers` group comes back empty, so a phone number can't be used to look up who it belongs to.
- `purchasesCount` and `lastPurchaseAt` count only CONFIRMED sales. `lastPurchaseAt` is `null` when there are none.

### sales and orders

`orders` are sales with a delivery method (`deliveryMethod` is `CARRIER`, `OWN_ROUTE` or `STORE_PICKUP`). `sales` are all the others. **DRAFT sales are left out of both:** a draft has no folio yet and is the cashier's open ticket.

The search matches the folio and the customer's name. Orders also match the tracking number of any of their shipments.

- A digits-only query matches the running number only: `45` finds `A-……-000045` and never the year or month digits, the same as `GET /sales?q=`.
- Any other query is an accent- and case-insensitive "contains" on the folio.

```json
{
  "id": "s46…",
  "title": "A-202612-000046",
  "subtitle": "José Pérez",
  "match": { "field": "trackingNumber", "value": "TRK123456789MX" },
  "meta": {
    "saleId": "s46…",
    "folio": "A-202612-000046",
    "status": "CONFIRMED",
    "totalCents": 31000,
    "createdAt": "2026-12-03T17:00:00.000Z",
    "customerName": "José Pérez",
    "deliveryMethod": "CARRIER",
    "carrier": "DHL",
    "trackingNumber": "TRK123456789MX",
    "shipmentStatus": "IN_TRANSIT"
  }
}
```

- `sales` items have the first six meta fields only. `orders` items add `deliveryMethod`, `carrier`, `trackingNumber` and `shipmentStatus`.
- `carrier`, `trackingNumber` and `shipmentStatus` come from the sale's active shipment (one that is not CANCELLED or FAILED), or else the most recent shipment. With no shipment, `carrier` and `trackingNumber` fall back to the sale's own carrier and tracking fields, and `shipmentStatus` is `null`.
- `customerName` is «Público en General» when the sale has no customer.

### quotations

All statuses are included, DRAFT too. The search matches the folio (same digits rule as sales) and the customer's name.

```json
{
  "id": "q77…",
  "title": "C-202612-000077",
  "subtitle": "José Pérez",
  "meta": {
    "quotationId": "q77…",
    "folio": "C-202612-000077",
    "status": "DRAFT",
    "totalCents": 9900,
    "createdAt": "2026-12-04T16:00:00.000Z",
    "expiresAt": null,
    "customerName": "José Pérez"
  }
}
```

### shipments

The search matches the tracking number. Use `meta.saleId` to open the order.

```json
{
  "id": "sh1…",
  "title": "TRK123456789MX",
  "subtitle": "DHL · A-202612-000046",
  "meta": {
    "saleId": "s46…",
    "shipmentId": "sh1…",
    "carrier": "DHL",
    "trackingNumber": "TRK123456789MX",
    "status": "IN_TRANSIT"
  }
}
```

## 4. `exact` (scanner / pasted code)

`exact` holds **one full item**, the same shape as in `groups`, plus its `scope`. It is set only when the trimmed `q` matches exactly one record. The checks run in this order, and the first unique hit wins:

1. **SKU** of a product or variant, ignoring case and surrounding spaces.
2. **Barcode** of a product or variant. A 12-digit UPC-A also matches the same code stored as a 13-digit EAN-13 with one leading zero, and the other way round. No other zeros are ever stripped.
3. **Full folio** `A-YYYYMM-N…` (sale or order) or `C-YYYYMM-N…` (quotation), any case. The number may be written without its leading zeros (`a-202612-45`).
4. **Digits-only folio**, e.g. `45`, when exactly one record in the allowed scopes has that running number. Sales and orders count only when not DRAFT; quotations count in every status, DRAFT included (the same rule as the `quotations` group). Only the scopes you asked for are counted: with `scopes=sales`, two orders `…-000045` do not hide the one sale `…-000045`. If several records match, `exact` is `null`.
5. **Tracking number** (trimmed, as typed or all upper/lower case). The item is the `shipments` item. If the caller asked for `orders` but not `shipments`, it is the order instead, with `match: {field: 'trackingNumber'}`.

Only scopes the caller **requested and may read** are checked. A sale goes to `sales` or `orders` according to its delivery method. If the caller can't see that scope, `exact` is `null`.

```json
{
  "groups": ["…"],
  "exact": {
    "scope": "products",
    "item": {
      "id": "6f0c…",
      "title": "Croquetas Premium Adulto",
      "subtitle": "CRQ-001",
      "match": { "field": "barcode", "value": "0012345678905" },
      "meta": {
        "productId": "6f0c…",
        "variantId": null,
        "addable": true,
        "…": "…"
      }
    }
  }
}
```

### Performance

Accent and case folding happens **at query time**: each search scans the sucursal's rows of the scope and folds them on the fly. No folded copy of the text is stored. This is fine at current volumes because every query is limited to one sucursal. The `exact` lookups don't scan: barcode, SKU (`lower(btrim(sku))` expression index), folio and tracking number each use an index. If a sucursal grows large enough for the scans to be slow, the planned fix is stored folded columns with prefix indexes. That needs no change on the frontend. This is an accepted deviation from S3, which asked for stored folded columns from the start.

## 5. Errors

| Status | When                                                                                                   |
| ------ | ------------------------------------------------------------------------------------------------------ |
| 400    | `q` is missing or longer than 200 characters, a `scopes` value is unknown, or `limit` is outside 1–10. |
| 401    | No token or an invalid token.                                                                          |

## 6. Test recipe

1. `GET /search?q=croqueta` returns «Croquetas…» in `products`. Every scope you can read is listed, and `exact` is `null`.
2. Scan a product's barcode, or type its SKU with spaces → `exact.scope = 'products'`. Use `exact.item.meta.addable` to decide whether to add it straight to the sale.
3. `GET /search?q=A-202612-000045` → `exact` is that sale (in `sales` or `orders`). `q=C-…` → the quotation.
4. Log in as a cashier without `read:CustomerPhone` and search the customer's phone digits → the `customers` group is empty. Search their name → `meta.phone` is masked.
5. Log in as a user with only `read:Product` → `groups` has `products` only.

## 7. Recents `/me/search-recents` (T3, S9)

The Ctrl K recents of the signed-in person **in the current sucursal**. Shapes come from `src/search-recents/domain/search-recent.ts` and `src/search-recents/presentation/*`. The real-PostgreSQL spec is `src/search-recents/search-recents.integration.spec.ts`.

Any authenticated member can call these routes. No permission is needed. The person always comes from the token and the sucursal from the tenant context. A person's recents in one sucursal are never seen from another.

### `GET /me/search-recents`

```ts
Array<{
  kind: 'query' | 'product' | 'customer' | 'sale' | 'quotation' | 'page';
  refId?: string; // absent for `query` and for a `page` without a path
  label: string; // at most 120 characters
  at: string; // ISO timestamp of the last time it was posted
}>;
```

- Newest first, at most 20. Sent with `Cache-Control: no-store`.
- **Recents the caller can't read are left out:** `product` needs `read:Product`, `customer` needs `read:Customer`, `sale` needs `read:Sale`, `quotation` needs `read:Quotation`. `query` and `page` need nothing.
- **Recents whose record no longer exists in the sucursal are left out**, for example a deleted product.
- Hidden recents are not deleted. They still count toward the 20, so the list can be shorter than 20. A recent hidden by permissions comes back if the permission is granted again.
- `label` is returned **as it was posted** and is not refreshed from the live record. If a product is renamed, its recent keeps the old name until you post it again.

### `POST /me/search-recents` → `201`

```ts
{ kind, refId?, label }
```

| `kind`                                     | `refId`                                                                                           | `label`                     |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------- | --------------------------- |
| `query`                                    | Not allowed. Send it absent or `null`.                                                            | The text that was searched. |
| `product`, `customer`, `sale`, `quotation` | **Required UUID.** For `product`, send the `id` of the search item: a product id or a variant id. | What the item showed.       |
| `page`                                     | Optional route path, free text up to 200 characters (`"/ventas"`).                                | The page title.             |

- The server trims `label` and collapses repeated spaces. After that it must be 1–120 characters.
- **Dedupe.** The key is `kind` + `refId`, or `kind` + the label in lower case when there is no `refId`. Posting an existing recent again moves it to the top, updates `at` and keeps the newly sent `label` (and `refId` for `page`). It is never duplicated.
- **Cap.** After the insert, the server deletes everything past the newest 20, in the same transaction.
- The response is the stored item, in the same shape as a `GET` item.
- `sale` covers orders too (an order is a sale). Use `refId = meta.saleId`. For a shipment, record the order (`kind: 'sale'`, `refId = meta.saleId`).

### `DELETE /me/search-recents` → `204`

«Borrar recientes». Deletes all of the caller's recents in the current sucursal. Other people's recents, and the caller's recents in other sucursales, are untouched.

### Errors

| Status | When                                                                                                                                                                                                                                               |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | Unknown `kind`; `refId` missing or not a UUID for `product`/`customer`/`sale`/`quotation`; a `refId` sent with `query`; `refId` longer than 200 characters; `label` missing, blank or longer than 120 characters after trimming; an unknown field. |
| 401    | No token or an invalid token.                                                                                                                                                                                                                      |
| 403    | A super admin with no sucursal selected.                                                                                                                                                                                                           |

## 8. Audit fixes (2026-12-05) — archived products are not searched (changed)

Branch `feat/audit-fixes-backend` (no deploy, no push).

- **`products` scope and `exact`** leave out **archived** products (`archivedAt` set — «Archivar», handoff 50 PRODUCTOS-08), with all their variants. Before, an archived product still appeared in the palette and a scan of its barcode / SKU could return it as `exact`.
- Restoring the product (`POST /products/:id/restore`) makes it searchable again at once.
- No shape change. Recents (`/me/search-recents`) are untouched: a recent of a product archived later stays listed (it still exists) — opening it shows the archived product.
