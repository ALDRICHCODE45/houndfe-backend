# 55 · Audit fixes: RR.HH. and tablero (backend, 2026-12-05)

Branch `feat/audit-fixes-backend` (no deploy, no push). Sources: `odd/audit-input/findings/auth-rrhh.md` (AUTH-RRHH-01, -04, -07, -08, -09, -10) and owner decisions D21 and D22, plus the frontend addendum for W2 rrhh/tablero.

**No migration.** Nothing here changes the Prisma schema. Guards and permissions stay as they were: every route keeps `JwtAuthGuard → TenantContextGuard → PermissionsGuard` and checks permissions, never role names.

---

## 1 · AUTH-RRHH-01: `hireDate` can be edited

`PATCH /admin/employees/:id` (permission `update:Employee`) now accepts `hireDate`.

- `hireDate?: string` must be an ISO date (`YYYY-MM-DD`). Past dates are allowed. The backend stores the calendar day, so `"2020-03-15"` comes back as `"2020-03-15"`.
- If the value is not a date, the response is 400 with the usual validation shape.
- Create (`POST /admin/employees`) is unchanged. It already accepted any date, past ones included.

## 2 · AUTH-RRHH-04: `POST /files/upload` now exists

`POST /files/upload` (permission `create:File`, the same as `POST /files`).

- Send multipart/form-data with the field `file`. Do not set `Content-Type` yourself.
- Allowed types: PDF, Word (`.doc`, `.docx`), JPEG, PNG, WebP and GIF. Maximum size is `SPACES_UPLOAD_MAX_MB` (10 MB by default).
- **201** returns the FileObject: `{ id, storageKey, url, mimeType, sizeBytes, ownerType, ownerId, uploadedBy, createdAt }`. Store `id` as `cvFileId` (or `photoFileId`) with `PATCH /admin/employees/:id`. This is the flow the CV panel already uses, so the «use Documentos» fallback message can be removed.
- Errors:
  - 400 `FILE_REQUIRED` («Selecciona un archivo para subir.») when no file was sent.
  - The existing too-large and unsupported-media-type errors from `FilesService`.
- `POST /files` (images only) is unchanged.

## 3 · AUTH-RRHH-07: employee search by full name

`GET /admin/employees?search=…` (contract unchanged).

- The search text is split on spaces. **Every word** must match the first name, the last name or the employee number. Matching is case-insensitive and finds the word anywhere inside the field.
- So «Luis Andrade», «andrade luis», «Luis» and «AUD-RRHH-1» all find Luis Andrade, while «Luis Gómez» finds nobody. `total` counts with the same rule.
- Accents still have to match: «Perez» does not find «Pérez».

## 4 · AUTH-RRHH-08: a future position change is not applied before its date

Affected routes: `POST /admin/employees/:employeeId/position-history` and `GET /admin/employees/:employeeId/position-history`, plus every employee read (`GET /admin/employees`, `GET /admin/employees/:id`, `…/subordinates`, `…/manager-chain`, and the `PATCH`, terminate and reactivate responses).

- "Today" means the business-local date in **America/Mexico_City**, not the UTC date. At 19:00 on 5 Dec it is already 6 Dec in UTC, and a change dated 6 Dec still waits.
- `currentPosition` and `currentDepartment` on every employee read now come from the **latest position-history row whose `effectiveFrom` is today or earlier**. When two rows share a date, the one recorded last wins. If no row is in effect yet, the stored value stays. A change dated tomorrow becomes current at local midnight. No job is involved, because the value is resolved on read.
- Recording a change (`POST …/position-history`) updates the employee only when the change is already in effect. The response now includes **`scheduled: boolean`**, which is `true` when `effectiveFrom` is after today. Use it to say «Programado para el 6 dic».
- `GET …/position-history` returns the same rows plus `scheduled` on each one. They are ordered by `effectiveFrom` desc, then by recording time desc.
- `PATCH /admin/employees/:id` with a **different** `currentPosition` or `currentDepartment` now also writes a history row effective today, with the reason «Edición de perfil». That keeps a manual edit from being hidden by an older history row. Sending the same values again writes nothing.
- Data already affected: «Audit Colaborador 1» had «Cajero» applied early on 5 Dec. Reads now show the effective value without any manual cleanup.

## 5 · D21 / AUTH-RRHH-09: vacations in business days, balance enforced

**Business-day rule. The frontend uses the same one; keep both identical.** A vacation day is a weekday from **Monday to Friday**. The federal mandatory rest days of **LFT art. 74** are excluded:

- 1 Jan
- the first Monday of February
- the third Monday of March
- 1 May
- 16 Sep
- 1 Oct, only every six years from 2024 (2030, 2036, and so on)
- the third Monday of November
- 25 Dec

Election days are not included because they are not known in advance. **Saturday counts as non-working** until the owner confirms otherwise. The backend function accepts other working weekdays, so the rule can change later. Both ends of the range are included. Example: 14–25 Dec 2026 is **9** days, because the weekend and 25 Dec are excluded.

`GET /admin/employees/:employeeId/time-off/vacation-balance` returns `{ year, entitlement, used, pending, remaining, available }`. Each field is a number of business days:

| Field       | Meaning                                                                             |
| ----------- | ----------------------------------------------------------------------------------- |
| `used`      | Approved vacations that start in `year`                                             |
| `pending`   | Vacations awaiting review that start in `year`                                      |
| `remaining` | `entitlement − used`. Same meaning as before, so `remaining − pending` still works. |
| `available` | **New.** `max(0, entitlement − used − pending)`, the most a new request may ask for |

`POST /admin/employees/:employeeId/time-off` with `type: "VACATION"` is now checked against the balance of the year the vacation starts in:

- **422 `VACATION_BALANCE_EXCEEDED`** when the request's business days are more than `available`. Example message: «Solo quedan 8 días de vacaciones disponibles en 2026 y la solicitud pide 9 días hábiles.»
- **422 `VACATION_NO_BUSINESS_DAYS`** when the range has no business days, for example a weekend only. The message is «Las fechas elegidas no incluyen días hábiles; no hay vacaciones que descontar.»
- Other types (SICK, PERSONAL, …) are not checked against the balance.

`POST /admin/employees/:employeeId/time-off/:timeOffId/review` with `decision: "APPROVED"` on a vacation returns **422 `VACATION_BALANCE_EXCEEDED`** when approving would go past `entitlement − used`. This catches an entitlement that was lowered after the request was made.

The time-off list (`GET …/time-off`) and the approvals inbox (`GET /admin/employees-time-off/pending-approvals`) add **`businessDays: number | null`** to each row, counted with the rule above. It is `null` only if a date is missing. You can show it instead of counting on the client.

The error body is the shared domain shape `{ statusCode: 422, error: "<CODE>", message, timestamp }`. The numbers are only in `message`, because the shared filter does not forward the error `details`.

## 6 · D22 / AUTH-RRHH-10: tablero fields

Routes: `GET /analytics/sales/summary` and `GET /analytics/sales/timeseries` (each point). The permission is unchanged (`read:Analytics`).

Owner rule: «Brutas = productos; netas = brutas − descuentos − devoluciones; el envío en una línea aparte.»

**Cohort.** The figures cover every sale **confirmed** in the period, by local `confirmedAt` in America/Mexico_City. That includes sales **cancelled after being confirmed**. A cancellation with a refund is the system's devolución.

| Field                                                   | Meaning                                                                                                       |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `grossSalesCents`                                       | Ventas brutas: products before any discount (Σ `subtotalCents`) of the cohort                                 |
| `discountsCents`                                        | **New.** All discounts of the cohort, per line and per order (Σ `discountCents`)                              |
| `returnsCents`                                          | **New.** Devoluciones: products minus discounts of the cohort sales that were cancelled after confirming      |
| `netSalesCents`                                         | Ventas netas: **gross − discounts − returns**. Always ≤ gross. **Never includes shipping.**                   |
| `shippingCents`                                         | **New.** Shipping charged on sales that are still confirmed. Show it on its own line, not inside net.         |
| `collectedCents` / `outstandingDebtCents`               | Paid and owed on sales that are still confirmed. They include shipping because they are money. `collectedCents` **excludes** what was paid with store credit (see the note below). |
| `saleCount`                                             | Sales that are still confirmed. Unchanged.                                                                    |
| `averageTicketCents`                                    | `round(netSalesCents / saleCount)`. It is now a product ticket without shipping.                              |
| `settledRefundsCents` / `pendingRefundObligationsCents` | Unchanged. These are refund money flows, not devoluciones of merchandise.                                     |

What changed for the screen:

- Net used to be Σ `totalCents`, which included shipping, and that is why net was larger than gross. Net is now never larger than gross.
- A sale cancelled after confirming now adds its products to gross and the same amount to returns, so net does not move.
- The cohort is attributed to the **confirmation** day, so a later cancellation updates that past day's returns.
- Summary keys, in order: `timeZone, from, to, grossSalesCents, discountsCents, returnsCents, netSalesCents, shippingCents, collectedCents, outstandingDebtCents, saleCount, averageTicketCents, settledRefundsCents, pendingRefundObligationsCents`.
- Timeseries point keys, in order: `date, grossSalesCents, discountsCents, returnsCents, netSalesCents, shippingCents, collectedCents, outstandingDebtCents, saleCount, averageTicketCents`.
- Not changed: the seller report (`GET /analytics/sales/sellers/:sellerUserId/report` and its PDF) still reports `netSalesCents` as Σ `totalCents`, which includes shipping.

Suggested labels: «Ventas brutas (productos)», «Descuentos», «Devoluciones», «Ventas netas», «Envíos (aparte)».

**Store credit (bot-sale-cancel T4 follow-up, doc 74 «Diferencias (T4)» punto 12).** `collectedCents` (summary and each timeseries point) is the paid amount of the still-confirmed sales **minus** their `STORE_CREDIT` («Saldo a favor») payments: paying with store credit is not new money, it was already collected when the customer first paid. A sale of $1,000 paid $600 with store credit and $400 in cash adds $400 to `collectedCents`. `grossSalesCents`, `netSalesCents`, `outstandingDebtCents` and `saleCount` are unchanged (the sale still counts in full). So `collectedCents + outstandingDebtCents` can be less than what the confirmed sales total.
