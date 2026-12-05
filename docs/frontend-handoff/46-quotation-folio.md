# 46 — Quotation folio `C-YYYYMM-NNNNNN` (global search T1 / S5)

Source: owner decision 2026-12-04 (`odd/tasks/global-search.md`, S5 / L3):

> «Sí, folio propio (p. ej. C-202612-000045)» — «Numeración por sucursal y mes, como las ventas. Se ve en el PDF y en la lista, y sirve para buscar. Las cotizaciones existentes reciben folio por orden de creación.»

**Status:** implemented on branch `feat/quotation-folio`, **not merged, not pushed, not deployed**. Migration `20261207000000_quotation_folio` must be deployed with it (it backfills existing quotations).

Shapes come from the code: `src/quotations/domain/quotation-folio.ts`, `src/quotations/infrastructure/quotation-folio.allocator.ts`, `src/quotations/infrastructure/prisma-quotation.repository.ts`, `src/quotations/dto/quotation-response.dto.ts`, `src/pdf-generation/pdf-generation.service.ts`, and the real-PostgreSQL spec `src/quotations/infrastructure/prisma-quotation.folio.integration.spec.ts`.

## 1. The new field: `folio`

Every quotation read carries `folio: string`. That is `GET /quotations` rows, `GET /quotations/:id`, every mutation response, `POST /quotations/from-sale/:saleId`, and `quotation` in the `POST /quotations/:id/convert-to-sale` response.

```json
{
  "id": "a1b2c3d4-…",
  "folio": "C-202612-000045",
  "status": "DRAFT",
  "…": "rest of QuotationResponseDto, unchanged"
}
```

| Part     | Meaning                                                                                                                                                               |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `C`      | Fixed prefix for cotización. Sales use `A`, cash closings use `CC`.                                                                                                   |
| `YYYYMM` | Month the quotation was **created**, in **UTC**. Sale folios use the same rule, so a quotation created on Dec 31 after 18:00 Mexico City time gets the January folio. |
| `NNNNNN` | Running number per sucursal (tenant) and month. It starts at `000001` every month, is zero-padded to 6 digits, and goes past 999999 without being cut off.            |

Rules:

- The folio is assigned **when the quotation is created**, so DRAFTs have one too. A quotation built from a POS draft sale (`from-sale`) also gets one. Unlike sales, there is no confirm step that would assign it later.
- It **never changes**: edits, send, cancel and conversion all keep it.
- It is unique per sucursal. Two sucursales can both have `C-202612-000001`.
- Numbers are consecutive. Concurrent creates never get the same number. A create that fails does not use up a number.
- Deleting a DRAFT or CANCELLED quotation leaves a gap. The folio is not reused.
- **Existing quotations** were numbered by the migration per sucursal and month of their `createdAt`, oldest first (ties broken by `id`). New quotations continue after those numbers.
- The type is `string` on every quotation after the migration. Treat `null` as "no folio" (it only happens if the API is ahead of the migration): fall back to the short id.

## 2. Show it

- **List and detail:** show `folio` as the quotation's number (e.g. column «Folio» and the detail header «Cotización C-202612-000045»). Keep using `id` for routes and API calls.
- **PDF** (`GET /quotations/:id/pdf?format=quotation-a4`): the header prints `Folio #C-202612-000045` and the footer prints `Cotización C-202612-000045`. They used to print the short `COT-xxxxxxxx` id. The file name is now `cotizacion-C-202612-000045.pdf` (`Content-Disposition: inline`). The PDF attached to the email sent by `POST /quotations/drafts/:id/send` uses the same folio inside the document.
- Not changed: the email subject (`Cotización #XXXXXXXX — HoundFe`) and the attachment file name still use the short id.

## 3. Search by folio: `GET /quotations?search=`

`search` used to match only the customer's first or last name. It now **also** matches the folio (OR). The other filters still apply (AND).

| `search` value                                                       | Matches                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only digits, e.g. `45` or `000045`                                   | Quotations whose **running number** is 45 (`C-……-000045`) in any month. The year/month digits are never matched, so `2026` does not match every quotation from 2026; it matches number `002026`. A customer whose name contains the digits also matches. |
| Anything else, e.g. `C-202612-000045`, `c-202612-000045`, `C-202612` | Case-insensitive "contains" on the folio, plus the customer name as before. The full folio returns that quotation. A prefix such as `C-202612` returns all quotations from that month.                                                                   |

Leading and trailing spaces are ignored. Results are always limited to the caller's sucursal. This is the same behaviour as the sales list (`GET /sales?q=`).

## 4. Test recipe

1. `POST /quotations` twice → the responses have `folio` `C-<current UTC YYYYMM>-00000N` and `…-00000N+1`.
2. `GET /quotations?search=<folio of the first>` → only that quotation. `GET /quotations?search=<its number without zeros>` (e.g. `7`) → that quotation, plus any customer-name match.
3. `GET /quotations/:id/pdf?format=quotation-a4` → the header shows `Folio #<folio>` and the file name is `cotizacion-<folio>.pdf`.
4. On a database that had quotations before the migration: the old ones have folios from their own creation month, oldest = `000001`.

## 5. `quotationFolio` on sale responses (global search T5 / S10)

Source: frontend request 2026-12-05 (`odd/tasks/global-search.md`, S10):

> «el detalle de una venta solo trae `quotationId`. ¿Podés sumar `quotationFolio?: string | null` junto a `quotationId` en GET /sales/:id y en el draft (ausente si no hay quotationId)? Así «Desde cotización» muestra «C-202612-000045».»

**Status:** implemented on branch `feat/sale-quotation-folio`, **not merged, not pushed, not deployed**. No migration.

Every sale response that carries `quotationId` now also carries `quotationFolio`, right next to it:

| Response                                                                                                            | `quotationId` + `quotationFolio` |
| ------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `GET /sales/:id` (confirmed / canceled sale detail)                                                                 | yes                              |
| `GET /sales/drafts/:id` and the draft list `GET /sales/drafts`                                                      | yes                              |
| `sale` in the `POST /quotations/:id/convert-to-sale` response                                                       | yes                              |
| Draft mutation responses that return the draft (they carry `quotationId` when the draft is reloaded from the store) | yes                              |

```json
{
  "id": "…",
  "status": "DRAFT",
  "quotationId": "a1b2c3d4-…",
  "quotationFolio": "C-202612-000045",
  "…": "rest unchanged"
}
```

Rules:

- **Same presence as `quotationId`.** Both keys are absent on a sale that was not created from a quotation. When `quotationId` is present, `quotationFolio` is present too.
- `quotationFolio` is the source quotation's `folio` (`C-YYYYMM-NNNNNN`, section 1). It is `null` only for a quotation that has no folio (the API is ahead of the migration). Fall back to the short id in that case, as in section 1.
- Read in the same database query as the sale (no extra request, no extra lookup per draft in the list).

Show it: «Desde cotización C-202612-000045» on the sale detail and the POS draft, linking to `/quotations/:quotationId`.

Test recipe: convert a quotation (`POST /quotations/:id/convert-to-sale`) → `sale.quotationFolio` equals the quotation's `folio`; `GET /sales/drafts/:id` shows the same; after charging the sale, `GET /sales/:id` shows the same. A plain POS sale has neither key.
