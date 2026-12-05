# 49 · Audit fixes — Clientes (backend, 2026-12-05)

Branch `feat/audit-fixes-backend` (no deploy, no push). Source: `odd/audit-input/findings/clientes.md`, owner decisions D14 and D26, frontend addendum S3 in `odd/tasks/audit-fixes-backend.md`.

Migration: `20261210000000_customer_archive` (additive: `customers.archivedAt TIMESTAMP(3) NULL`, `customers.archivedBy TEXT NULL`).

Every route keeps the guard chain `JwtAuthGuard → TenantContextGuard → PermissionsGuard`. Permissions are checked by permission, never by role name.

---

## 1 · D14 / CLIENTES-01 — no borrar con deuda, «Archivar»

### 1.1 `DELETE /customers/:id` (changed)

Permission unchanged: `delete:Customer`.

New rule: while the customer **owes money** the delete is refused and nothing changes. Owing money means Σ `openDebtCents` of the customer's `CONFIRMED` sales > 0 (the same definition as `metrics.openDebtCents` in the listing and the KPI strip). Paid and canceled sales do not block.

```http
HTTP/1.1 409 Conflict
{
  "statusCode": 409,
  "error": "CUSTOMER_HAS_OPEN_DEBT",
  "message": "El cliente tiene deuda pendiente; no se puede eliminar. Archívalo en su lugar.",
  "timestamp": "2026-12-05T18:00:00.000Z"
}
```

- The check runs first, before the restock-backorder check: a customer with debt AND an active backorder answers `CUSTOMER_HAS_OPEN_DEBT`.
- Everything else stays the same (`204`; `409 CUSTOMER_HAS_ACTIVE_BACKORDERS`; `404`).
- UI suggestion: on `CUSTOMER_HAS_OPEN_DEBT` offer «Archivar» (§1.2). The amount is already in the customer's KPIs (`metrics.openDebtCents`).

### 1.2 `POST /customers/:id/archive` and `POST /customers/:id/restore` (new)

- Permission: **`update:Customer`** for both (the same as editing the customer and as the pet archive/restore routes). Users who cannot delete can still archive. Without it: `403`.
- No body. `:id` must be a UUID (`400` otherwise). Unknown id or another branch's customer: `404`.
- Archiving is allowed with open debt (that is the point). Sales, debt, collections, pets and addresses are **not touched**. The customer's sales keep `customer` and the debt keeps counting for that customer.
- Idempotent: archiving an archived customer keeps the first `archivedAt`/`archivedBy`; restoring an active one changes nothing. Both answer `200`.
- Response `200`: the same body as `GET /customers/:id` (with `activePetsCount`).

```json
{
  "id": "a0dcf33c-…",
  "firstName": "Audit Cliente 1",
  "…": "…",
  "archivedAt": "2026-12-05T18:00:00.000Z",
  "archivedBy": "<userId>"
}
```

After `restore`: `"archivedAt": null, "archivedBy": null`.

### 1.3 Where archived customers show up

| Read                                                               | Archived customers                                                                    |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `GET /customers` (with or without `search`) — POS customer pickers | **Hidden** always                                                                     |
| `GET /customers/listing`                                           | Hidden by default; `?archived=include` shows everyone, `?archived=only` only archived |
| `POST /customers/bulk/*` with `mode: "filter"`                     | Same as the listing: the `archived` value of `selection.filter` (default hidden)      |
| `POST /customers/bulk/*` with `mode: "ids"`                        | The picked ids, archived or not                                                       |
| `GET /customers/:id`, addresses, pets, sales-summary, statements   | Still open (sale links, cobranza), with `archivedAt`                                  |

New listing param:

| Param      | Values                         | Default   |
| ---------- | ------------------------------ | --------- |
| `archived` | `exclude` · `include` · `only` | `exclude` |

Any other value: `400` (listing validation envelope). It is not a metric param (no `read:Sale` needed).

New fields:

- `GET /customers/:id` (and POST/PATCH `/customers` responses): `archivedAt: string | null` (ISO), `archivedBy: string | null` (user id).
- `GET /customers/listing` row: `archivedAt: string | null`, right after `createdAt`.
- `GET /customers` items: unchanged shape (archived ones are never there).

Global search, chatbot and POS sale assignment: see §6.

---

## 2 · D26 / CLIENTES-19 — referencias, quién recibe, etiqueta

`POST /customers` (nested `addresses[]`), `POST /customers/:id/addresses`, `PATCH /customers/:id/addresses/:addressId` now accept and save:

| Field              | Type   | Max | Meaning                                              |
| ------------------ | ------ | --- | ---------------------------------------------------- |
| `visualReferences` | string | 500 | «Referencias» (portón verde, entre calles…)          |
| `carrierPhone`     | string | 20  | «Teléfono de quien recibe», saved as typed (trimmed) |
| `label`            | string | 100 | «Casa», «Trabajo»…                                   |

- Values are trimmed; blank → `null`.
- `PATCH`: absent = unchanged; `null` or blank = cleared.
- Longer values or non-strings: `400`.
- Every address read (`GET /customers/:id`, `GET /customers/:id/addresses`, `GET /customers`, POST/PATCH responses) already returns the three fields; they are the same columns the chatbot fills and the delivery route shows.

---

## 3 · CLIENTES-05 — búsqueda sin acentos y teléfono como se ve

`GET /customers/listing?search=` and `GET /customers?search=` (they keep matching exactly the same customers):

- Own fields (first name, last name, e-mail, phone, business name) are **accent- and case-insensitive**: «Hector Dominguez» finds «Héctor Domínguez», «angela pena» finds «ÁNGELA Peña». Every word (max 6) must match, as before.
- When the whole term looks like a phone (digits plus spaces and `+ ( ) . -`), its digits are also matched against the phone as the list shows it: «+52 55 1234 9901», «52 55 1234 9901», «(55) 1234-9901», «55 1234 9901», «1234 9901» all find `+52 5512349901`. With 4+ digits the term may start with the country code.
- Pet names keep matching as before (ACTIVE pets, accent-insensitive).
- No request/response shape change.

---

## 4 · CLIENTES-08 — edad de mascota en años

`ageLabel` of pets (POS and chatbot reads) with `birthDatePrecision: "YEAR"` (the «Edad aproximada» with years only):

- whole years only: `"~3 años"`, `"~1 año"` (never «~3 años 11 meses»);
- under one year: `"menos de 1 año"` (no `~`).

`ageMonths` is unchanged (still whole months since the stored date). `EXACT` and `MONTH` labels are unchanged.

---

## 5 · Not in this change

- **CLIENTES-15**: done in §7.
- **CLIENTES-07** (sale price list in sale detail): another work unit.

---

## 6 · D14 follow-up — archived customers elsewhere (W3)

| Path                                                                                                                 | Archived customer                                                                           |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `GET /search` (`customers` scope)                                                                                    | **Hidden**, like `GET /customers`. It reappears after `restore`. `total` does not count it. |
| `PUT /sales/:id/customer` (assign to a POS draft)                                                                    | **`409 CUSTOMER_ARCHIVED`**. Nothing changes on the draft.                                  |
| Chatbot `GET /chatbot-api/customers/by-phone`, `PUT …/customers/by-phone`, checkout, cart evaluation, shipping quote | **Still found by phone** (see below).                                                       |

`PUT /sales/:id/customer` with an archived customer:

```http
HTTP/1.1 409 Conflict
{
  "statusCode": 409,
  "error": "CUSTOMER_ARCHIVED",
  "message": "El cliente está archivado; restáuralo para asignarlo a una venta.",
  "timestamp": "2026-12-05T18:00:00.000Z"
}
```

- The check runs after `404 CUSTOMER_NOT_FOUND` and before any address or price-list work.
- Exception: if the customer is **already** on this draft (archived meanwhile), sending it again still works, for example to change the shipping address.
- UI suggestion: on `CUSTOMER_ARCHIVED`, offer «Restaurar cliente» (`POST /customers/:id/restore`, needs `update:Customer`) and then assign again. Archived customers are already hidden from `GET /customers` and `/search`, so this mostly happens with a stale id (an old link or an open tab).

**Chatbot decision:** a returning customer who writes to the bot is still matched by phone, even when archived. The record is neither restored nor hidden. Hiding it would make the bot create a **duplicate** customer with the same phone, splitting the history and the open debt. `PUT customers/by-phone` updates the archived record and answers `status: "updated"`. It keeps `archivedAt`/`archivedBy` (the bot never restores). Bot sales and checkouts are linked to that customer as before. Staff see it with `?archived=include|only` in `GET /customers/listing` and can restore it.

---

## 7 · CLIENTES-15 — periodo y nombres de archivo

The statement period stays half-open on the wire (`from` inclusive, `to` exclusive, `?from=2026-12-01&to=2027-01-01` = December). What the user **sees** is now the last included day.

**PDF text** (statement A4): «Del 01 dic 2026 al **31 dic 2026 (ambos días incluidos)**». It used to say «al 01 ene 2027 (fecha final excluida)».

**File names** (the `Content-Disposition` header):

| Download                                 | Before                                                    | Now                                                                        |
| ---------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------- |
| `GET /customers/:id/statement/pdf`       | `estado-de-cuenta-<customerId>-2026-12-01-2027-01-01.pdf` | `Estado de cuenta - <Nombre Apellido> - 2026-12-01 al 2026-12-31.pdf`      |
| `POST /customers/bulk/statements` (ZIP)  | `estados-de-cuenta-2026-12-01-2027-01-01.zip`             | `estados-de-cuenta-2026-12-01-al-2026-12-31.zip`                           |
| `GET /collections/:id/pdf?format=ticket` | `comprobante-cobro-<collectionId>.pdf`                    | `Comprobante de cobro - <Nombre> - <first 8 chars of the id> - ticket.pdf` |
| `GET /collections/:id/pdf?format=a4`     | same name as the ticket (one overwrote the other)         | `Comprobante de cobro - <Nombre> - <first 8 chars of the id> - A4.pdf`     |

- Customer names are made safe for file names: accents are kept; `/ \ : * ? " < > |` become `-`; control characters are removed; the name is cut at 80 characters. Statement with no usable name: `cliente-<first 8 chars of the id>`. Receipt with a deleted customer: the name part is left out (`Comprobante de cobro - a0dcf33c - ticket.pdf`).
- Header format: a pure-ASCII name keeps `attachment; filename="…"`. A name with accents or ñ adds an RFC 5987 value: `attachment; filename="Estado de cuenta - Ana Lopez - …pdf"; filename*=UTF-8''Estado%20de%20cuenta%20-%20Ana%20L%C3%B3pez%20-%20…pdf`. Browsers use `filename*`. If the frontend parses the header itself, read `filename*` first (percent-decode, UTF-8), then fall back to `filename`. `Content-Disposition` is already exposed by CORS.
- ZIP entry names (`Ana López.pdf`, …), status codes, query params and PDF bytes did not change.
- Not done: the layout note in the finding (page 1 half empty, payments start on page 2). That is a template pagination change, out of scope here.
