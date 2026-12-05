# 54 · Audit fixes — Compras (backend, 2026-12-05)

Branch `feat/audit-fixes-backend` (no deploy, no push). Source: `odd/audit-input/findings/compras.md` (COMPRAS-03, -06, -07, -15, -20, -22) and owner decisions D28, D29, D30. D27 (receiving goods adds stock and updates cost, COMPRAS-01) is the **next phase** and is not here.

Migration: `20261211000000_procurement_supplier_contact_and_cancel_subtotals` (additive: three nullable supplier columns + a backfill of subtotals for orders already cancelled from a draft).

Every route keeps the guard chain `JwtAuthGuard → TenantContextGuard → PermissionsGuard`, checks permissions (never role names), and replies with `Cache-Control: no-store` (the PDF uses `private, no-store`). Errors keep the closed procurement shape `{ "statusCode": <n>, "error": "<CODE>" }`.

---

## 1 · COMPRAS-03 — a cancelled draft keeps its subtotal and total

`POST /procurement/purchase-orders/:id/cancel` (contract unchanged, behaviour changed).

- When you cancel a **DRAFT**, the backend now freezes the subtotals of the draft's **last saved version**. `lineSubtotals[].subtotal` is no longer `null` for lines that had one, so `totals` in the list and the subtotal in the detail now show the amounts the order showed before.
- Lines that were incomplete when saved (no cost, no quantity…) still come back with `subtotal: null`, and then the list `totals` is `null` («sin total»), same as before.
- Orders cancelled **after confirming** are unchanged (they already kept their frozen amounts).
- Old data: the migration fills in the subtotals of orders already cancelled from a draft (for example «Audit Orden 3») from their audit history.

## 2 · COMPRAS-15 — searching by the supplier's new name finds all of its orders

`GET /procurement/purchase-orders?search=…` (contract unchanged).

- `search` now matches the supplier's **current** name on **every** order (draft, confirmed, cancelled), **or** the name frozen on a confirmed/cancelled order, **or** the note.
- After renaming «Audit Proveedor 1» to «Audit Proveedor 1 Renombrado», searching «Renombrado» returns orders 1, 2, 3 and 4. Searching the old name still finds the closed orders through their frozen name.
- The row still **shows** the frozen name for closed orders (`supplierDisplaySnapshot`), which is correct.
- A supplier filter already exists: `?supplierId=<uuid>` (it can be combined with `search` and `status`). Use it for «Ver órdenes de este proveedor».

## 3 · D29 / COMPRAS-07 — supplier contact details

`POST /procurement/suppliers`, `PATCH /procurement/suppliers/:id` and every supplier response (`GET` list/detail, create/update responses).

New optional fields:

| Field | Type | Rules |
| --- | --- | --- |
| `contactName` | `string \| null` | 1–200 chars, not only spaces |
| `phone` | `string \| null` | ≤ 30 chars, only digits and `+ ( ) . - /` and spaces, 7–20 digits |
| `email` | `string \| null` | ≤ 254 chars, one address (`x@y.z`), no spaces |

- On create you may leave them out (they are saved as `null`). On `PATCH` send them inside `changes`, for example `{ "expectedVersion": 3, "changes": { "email": "ventas@proveedor.mx" } }`. Send `null` to clear a value. **An empty string `""` is rejected (`400 MALFORMED`)**: turn an empty input into `null`.
- Responses always include the three keys (`null` when not set).
- Idempotency: a body without the new keys has the same request hash as before, so old retries still match.
- Nothing is ever sent automatically on create or confirm.

## 4 · D28 / COMPRAS-06 — duplicate supplier name: warn but allow

### `GET /procurement/suppliers/name-check?displayName=<text>[&excludeId=<uuid>]` (new)

- Permission: `read:ProcurementSupplier`.
- `displayName` is required (trimmed, 1–200 chars). `excludeId` is optional: pass the supplier being edited so it does not match itself.
- The match ignores upper/lower case, spaces at both ends and repeated inner spaces, and only looks at the current tenant (archived suppliers count too).
- Response `200`:

```jsonc
{
  "displayName": "Audit Proveedor 1",
  "duplicates": [
    { "id": "…", "displayName": "Audit Proveedor 1", "status": "ACTIVE" }
  ] // at most 20, oldest first; [] when the name is free
}
```

- `400 MALFORMED` for a missing or blank `displayName`, a repeated parameter, an invalid `excludeId` or an unknown parameter.
- The backend **does not block** duplicates: `POST`/`PATCH` with a repeated name still succeed. UI suggestion: call it when the name field loses focus or before saving; if `duplicates` is not empty, show «Ya existe un proveedor con este nombre (Activo/Archivado). ¿Guardar de todos modos?» and continue if the user accepts.

## 5 · COMPRAS-20 — supplier history

### `GET /procurement/suppliers/:id/history` (new)

- Permission: `read:ProcurementSupplier`. No query, no body.
- Response `200`, newest first, up to 200 entries:

```jsonc
{
  "supplierId": "…",
  "items": [
    {
      "version": 4,
      "event": "REACTIVATED", // CREATED | UPDATED | ARCHIVED | REACTIVATED | DELETED
      "changedFields": ["status"], // fields that changed vs the previous version; [] for CREATED
      "actor": { "displayName": "Audit Compras Total" }, // null if the user no longer exists
      "occurredAt": "2026-12-05T16:07:00.000Z"
    }
  ]
}
```

- `changedFields` can contain `displayName`, `termsText`, `contactName`, `phone`, `email`, `status`. If a single edit changes the status **and** other fields, `event` is `ARCHIVED`/`REACTIVATED` and `changedFields` lists all of them.
- `404 NOT_FOUND` for a supplier that does not exist in the tenant (including one that was deleted).
- Suggested labels: CREATED «Creado», UPDATED «Editado», ARCHIVED «Archivado», REACTIVATED «Reactivado», followed by «por {actor} el {fecha}».

## 6 · D30 / COMPRAS-22 — current cost on the order line

### `GET /procurement/purchase-orders/current-cost?productId=<uuid>[&variantId=<uuid>]` (new)

- Permissions: `read:ProcurementPurchaseOrder` **and** `read:Product`.
- Response `200`. `currentUnitCost` has the same shape as `informedUnitCost`, so you can prefill the line with it or show it as a reference («Costo actual: $72.00 sin imp.»):

```jsonc
{
  "productId": "…",
  "variantId": null,
  "currentUnitCost": {
    "amount": "72.00",
    "currency": "MXN",
    "unit": "UNIDAD", // the product's unit
    "taxBasis": "EXCLUDES_TAX" // INCLUDES_TAX when the product is set to gross cost
  } // null when the catalog has no purchase cost (0)
}
```

- Rules: a product with a **net** cost returns the net amount with `EXCLUDES_TAX`. A product with a **gross** cost returns the gross amount with `INCLUDES_TAX`. A variant returns its own net cost, or the product's net cost if it has none.
- `404 NOT_FOUND`: the product does not exist in the tenant, is a service, or the variant does not belong to the product. `400 MALFORMED`: an invalid id, a repeated parameter or an unknown parameter.
- Confirming an order still does **not** change the product's cost (that is D27, next phase).

## 7 · D29 / COMPRAS-07 — purchase order PDF and sending it by email

Only **CONFIRMED** orders. A DRAFT or CANCELLED order replies `409 ORDER_STATE_CONFLICT`.

### `GET /procurement/purchase-orders/:id/pdf` (new)

- Permission: `read:ProcurementPurchaseOrder`. No query, no body.
- `200` with `Content-Type: application/pdf`, `Content-Disposition: attachment; filename="orden-de-compra-OC-XXXXXXXX.pdf"`, `Cache-Control: private, no-store`.
- What it prints: the branch name as the header, folio `OC-` + the first 8 characters of the id, confirmation date and who confirmed, the supplier (frozen name + current contact name, phone and email), the branch and location detail, the note, the lines (product/variant, quantity + unit, unit cost **exactly as captured**, e.g. `$28.3333`, tax basis, subtotal) and one total per tax basis («Total sin impuestos» / «Total con impuestos», never mixed).
- `404 NOT_FOUND` / `400 MALFORMED` (invalid id) as usual. Fetch it with the `Authorization` header (as a blob), not a plain link.

### `POST /procurement/purchase-orders/:id/send-email` (new)

- Permissions: `read:ProcurementPurchaseOrder` **and** `create:ProcurementOrderConfirmation` (the same permission as «Confirmar orden»).
- `Content-Type: application/json`. Body `{}` sends it to the supplier's `email`, or `{ "to": "compras@proveedor.mx" }` sends it to another address (only one). No `Idempotency-Key`: **each call sends one email**, so disable the button while the request is running.
- `200`:

```jsonc
{ "orderId": "…", "sentTo": ["ventas@proveedor.mx"], "sentAt": "2026-12-05T16:10:00.000Z" }
```

- Errors: `409 SUPPLIER_EMAIL_MISSING` (no `to` and the supplier has no email → offer «Agregar correo al proveedor» or ask for an address); `409 ORDER_STATE_CONFLICT`; `502 EMAIL_DELIVERY_FAILED` (the mail provider rejected it; nothing was sent, you can retry); `400 MALFORMED` (invalid `to`, unknown keys, not JSON).
- The email has the PDF attached, the subject «Orden de compra OC-XXXXXXXX · {sucursal}», and a short greeting to the contact name.
- Not stored: the backend does not keep a record of sends yet (no «enviada el …» on the order). If you need it, ask and we add it.

---

## Error codes added to the purchase-order vocabulary

| Code | Status | When |
| --- | --- | --- |
| `SUPPLIER_EMAIL_MISSING` | 409 | send-email without `to` and the supplier has no email |
| `EMAIL_DELIVERY_FAILED` | 502 | the mail provider rejected the message |
