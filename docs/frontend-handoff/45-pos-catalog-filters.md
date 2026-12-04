# 45 — POS catalog filters: `inStock` and `categoryCounts` (S6)

Source: frontend request (`odd/tasks/pos-manager-approval.md`, S6 / L5):

> "GET /sales/pos-catalog: un parámetro `inStock=true` para filtrar por existencias en el servidor" and "¿Podés devolver `categoryCounts: [{categoryId, name, count}]` (respetando la búsqueda e inStock si se puede) en la misma respuesta o en un endpoint liviano?"

Both are in the **same response** of the existing endpoint. Nothing else in the response changes.

## `GET /sales/pos-catalog` — `read:Sale`

### Query parameters

| Param        | Type            | Default | Notes                                                                                                                                             |
| ------------ | --------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `q`          | string (≤ 100)  | —       | Search across product name / SKU / barcode and variant name / SKU / barcode (unchanged).                                                          |
| `categoryId` | UUID            | —       | Filters `items` and `total`. **Does not** change `categoryCounts`.                                                                                |
| `brandId`    | UUID            | —       | Filters `items`, `total` **and** `categoryCounts`.                                                                                                |
| `inStock`    | `true`\|`false` | absent  | **New.** `true` = only lines with stock to sell (see below). `false` or absent = previous behaviour. Any other value (`1`, `yes`, empty) → `400`. |
| `limit`      | int 1–50        | 25      | Unchanged.                                                                                                                                        |
| `offset`     | int ≥ 0         | 0       | Unchanged.                                                                                                                                        |

Products are always limited to `sellInPos = true` in the caller's tenant (JWT), sorted by name.

### What `inStock=true` means

It uses **the same number the catalog already shows per line**: `stock.quantity` (equal to `stock.availableToSell`; units reserved for backorders are already excluded from it).

| Product kind                                         | Listed with `inStock=true` when…              | `variants` returned                       |
| ---------------------------------------------------- | --------------------------------------------- | ----------------------------------------- |
| Stock tracked, no variants                           | `stock.quantity > 0`                          | —                                         |
| Stock tracked, with variants                         | at least one variant has `stock.quantity > 0` | **only** the variants with `quantity > 0` |
| Stock not tracked (`useStock: false`, `stock: null`) | always (it cannot run out)                    | all                                       |

`total` and pagination (`limit` / `offset`) count only the filtered products.

### `categoryCounts`

`[{ categoryId, name, count }]` — how many products match the **current search** (`q`, `brandId`, `inStock`) in each category, **ignoring the selected `categoryId`**, so the chips keep showing the other categories' numbers while one is selected.

- Only categories with `count > 0`; sorted by `name`.
- Products without a category are **not** listed (they cannot be selected through `categoryId`). So `Σ count` can be lower than `total` when no category is selected.
- Always present (`[]` when nothing matches).
- Counts are products, not variants (the same unit as `total`).

### Example

`GET /sales/pos-catalog?q=croqueta&inStock=true&categoryId=5c13…&limit=25`

```json
{
  "items": [
    {
      "id": "8a1e…",
      "name": "Croqueta Pelota",
      "description": null,
      "sku": null,
      "barcode": null,
      "unit": "PIEZA",
      "hasVariants": true,
      "useStock": true,
      "enabledForPos": true,
      "category": { "id": "5c13…", "name": "Juguetes" },
      "brand": null,
      "mainImage": null,
      "images": [],
      "price": null,
      "stock": null,
      "variants": [
        {
          "id": "b77d…",
          "name": "Grande",
          "sku": "CP-G",
          "barcode": null,
          "mainImage": null,
          "price": {
            "priceCents": 15000,
            "priceDecimal": 150,
            "priceListName": "PUBLICO"
          },
          "stock": {
            "quantity": 3,
            "minQuantity": 0,
            "location": null,
            "stockOnHand": 3,
            "reservedForBackorders": 0,
            "availableToSell": 3
          }
        }
      ]
    }
  ],
  "total": 1,
  "limit": 25,
  "offset": 0,
  "categoryCounts": [
    { "categoryId": "2d21…", "name": "Alimentos", "count": 2 },
    { "categoryId": "5c13…", "name": "Juguetes", "count": 1 }
  ]
}
```

(The "Chica" variant with 0 units is not in `variants` because of `inStock=true`; "Alimentos" still shows its 2 matches although "Juguetes" is selected.)

### Frontend notes

- Drop the client-side stock filter and the client-side category tally; send `inStock=true` and read `categoryCounts`.
- When the user switches category, `categoryCounts` stays the same for the same `q` / `brandId` / `inStock`, so you can keep the chips stable.
- `400` body for a bad `inStock` is the usual validation error shape.
