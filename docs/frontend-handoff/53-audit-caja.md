# 53 · Audit fixes — Caja (backend, 2026-12-05)

Branch `feat/audit-fixes-backend` (no deploy, no push). Source: `odd/audit-input/findings/caja.md` (CAJA-08, CAJA-11, CAJA-13, CAJA-14, CAJA-19) and the frontend caja addendum (S3 in `odd/tasks/audit-fixes-backend.md`).

No migration. Every route keeps the guard chain `JwtAuthGuard → TenantContextGuard → PermissionsGuard`, gated by permission (never by role name). All changes are **additive**: no existing key was removed or renamed. Amounts are integer cents, dates ISO-8601 UTC.

---

## 1 · CAJA-11 — which sale a movement belongs to

### `GET /cash-sessions/:id` (2 new keys on each `movements[]` item)

`sourceId` is **not** always a sale id (it is a sale-payment id for `PAYMENT`, a refund-settlement id for `REFUND`, a random id for `MANUAL`). Use the new keys instead:

```jsonc
{
  "id": "…",
  "kind": "SALE_PAYMENT",          // unchanged
  "sourceType": "PAYMENT",         // unchanged
  "sourceId": "<sale payment id>", // unchanged — do NOT treat as a sale id
  // NEW
  "saleId": "ecc51d52-…",          // string | null
  "saleFolio": "A-202612-000011"   // string | null
}
```

| `sourceType` | `saleId` / `saleFolio` |
|---|---|
| `PAYMENT` | the sale of that payment |
| `SALE` (change) | the sale; `null` when the change belongs to a customer «Cobrar todo» (it spans several sales) |
| `REFUND` | the sale of the refunded settlement |
| `MANUAL` (`CASH_IN`/`CASH_OUT`) | always `null` |

- `saleFolio` can be `null` even when `saleId` is set (a sale without folio); link with `saleId` (`/pos/ventas/:saleId`) and print `saleFolio ?? "Venta sin folio"`.
- Same permissions as before (`read:CashSession`, plus `read:CashSessionAudit` for another person's session). The blind window still returns `movements: []`.

### Closing snapshot — `POST /cash-sessions/:id/close` response and `GET /cash-closings/:id` → `snapshot` (2 new keys)

```jsonc
"sales": [               // one line per sale with movements in the session, by first movement time
  {
    "saleId": "…",
    "saleFolio": "A-202612-000011",   // string | null
    "paymentsCents": 20000,           // payments, every method
    "changeCents": 7600,              // change given (positive)
    "refundsCents": 0,                // refunds settled from this session (positive)
    "cashNetCents": 12400,            // net effect on the cash drawer (cash payments − change − cash refunds)
    "firstOccurredAt": "2026-12-05T14:51:00.000Z"
  }
],
"manualMovements": [     // CASH_IN / CASH_OUT, oldest first
  {
    "movementId": "…",
    "kind": "CASH_IN",                // "CASH_IN" | "CASH_OUT"
    "deltaCents": 20000,              // negative for CASH_OUT
    "reason": "Audit cambio adicional del banco",
    "actorUserId": "…",
    "actorName": "Audit Cajero",      // string | null
    "occurredAt": "…"
  }
]
```

- Cuts closed **before** this change do not have these keys (absent ≠ empty). Do not show «sin ventas» for them; hide the block.
- The change of a customer «Cobrar todo» is not attributed to one sale (it stays in the expected cash as before).
- The PDF (`GET /cash-closings/:id/pdf`) now prints «Ventas de la sesión» and «Entradas y salidas de efectivo» when the snapshot has them.

Not done here: showing the cash session on the sale detail (`/pos/ventas/:id`) — this would be part of the sales module (out of this surface).

## 2 · CAJA-08 — the cut keeps every declaration note

### Closing snapshot (new key `declarationNoteHistory`)

```jsonc
"declarationNotes": "Audit nota posterior: …",   // unchanged: the LATEST note only (kept for old readers)
"declarationNoteHistory": [                        // NEW: every noted revision, oldest first
  { "revision": 1, "notes": "Audit: faltan 10 pesos…", "actorUserId": "…", "actorName": "Audit Cajero", "createdAt": "…" },
  { "revision": 2, "notes": "Audit nota posterior: …", "actorUserId": "…", "actorName": "Audit Cajero", "createdAt": "…" }
]
```

- Render the history when it is present and non-empty; otherwise fall back to `declarationNotes` (older cuts).
- The PDF prints every note with «nota original» / «nota N», author and time.
- `GET /cash-sessions/:id` → `counts[]` already returned every `DECLARATION` revision with its `notes` and `createdAt` (useful for CAJA-07/CAJA-21 on the frontend: the original declaration time is `revision: 1`).

## 3 · CAJA-14 — handovers I already received

### `GET /cash-handovers/received` (NEW)

- Permission: `read:CashHandover` (the same as `GET /cash-handovers/custody`; `read:CashSessionAudit` is **not** a substitute → `403`). Do not call it without that permission (CAJA-23).
- Always scoped to the logged-in user as the receiver; no receiver/tenant parameter is accepted (`400`).
- Query: `page` (default 1), `limit` (default 25, max 100), optional `kind` = `WITHDRAWAL` | `FLOAT`, optional `from` (inclusive) / `to` (exclusive) over `receivedAt`, ISO with an explicit offset (`2026-12-05T00:00:00-06:00`; a local wall-clock date → `400`).
- Newest receipt first.

```jsonc
{
  "items": [
    {
      "id": "…",
      "sessionId": "…",               // source cash session
      "kind": "WITHDRAWAL",           // "WITHDRAWAL" (Retiro) | "FLOAT" (Fondo para el siguiente turno)
      "declaredCents": 66350,
      "receivedCents": 66350,
      "differenceCents": 0,           // received − declared
      "senderUserId": "…",
      "senderDisplayName": "Audit Cajero",       // string | null
      "sourceRegisterId": "…",                   // string | null
      "sourceRegisterName": "Audit Caja A",      // string | null
      "declaredAt": "…",
      "receivedAt": "…",
      "notes": null,                  // sender note
      "receiptNotes": null            // receiver note
    }
  ],
  "page": 1,
  "limit": 25,
  "total": 2
}
```

UI suggestion for `/pos/caja/recepciones`: after `POST /cash-handovers/:id/receive` show «Recibiste $663.50 de Audit Cajero (Audit Caja A)» from the response/this list, and a «Recibidas» tab fed by this route. `GET /cash-handovers/custody` is unchanged (pending + reusable FLOAT).

## 4 · CAJA-13 — closing folios

- Rule changed, contract unchanged: when a branch (tenant) gets its **first** sequential folio, the counter now starts **after** the legacy closings of that branch (3 old `CC-<uuid>` closings → the first new one is `CC-000004`), instead of restarting at `CC-000001`. Existing counters just keep incrementing.
- Not done (needs a data migration, no schema change): branches that **already** have both shapes (dev: `CC-d17e17bc…` + `CC-000001…000004`) keep them. Unifying them requires renumbering in one migration, per tenant: legacy `CC-<uuid>` rows by `createdAt` → `CC-000001…N`, existing numeric folios shifted by `N`, `snapshotJson.folio` updated to the same value (the PDF rejects an envelope/snapshot folio mismatch), and `cash_closing_folio_counters.lastNumber` set to the new max. Pending owner approval (it rewrites printed folios).
- Frontend: legacy folios may still arrive as `CC-<uuid>`; print `CC-` + first 8 hex characters as today.

## 5 · CAJA-19 — PDF labels (no contract change)

`GET /cash-closings/:id/pdf`:

- The last row of «Detalle por canal» is now «Total en efectivo» (it always summed cash only); the hint says cards and transfers are not summed.
- Custody/handover labels in Spanish: «Fondo retenido» / «Retiro» (no `FLOAT`/`WITHDRAWAL`).
- The technical session reference (`SES-67BE01E4`) is no longer printed (the folio, register and opening time identify the cut).

## 6 · SMOKE-03 — cancelled sales and pending refunds in the cut

Smoke finding: the cut listed a cancelled sale (`A-202612-000028`) as a normal sale («Reembolsos $0.00», no «Cancelada» mark).

### Closing snapshot — `snapshot.sales[]` (2 new keys per line, additive)

```jsonc
{
  "saleId": "…",
  "saleFolio": "A-202612-000028",
  "paymentsCents": 20000,
  "changeCents": 0,
  "refundsCents": 5000,            // unchanged meaning: refunds SETTLED from this session's drawer
  "cashNetCents": 15000,           // unchanged
  "firstOccurredAt": "…",
  // NEW
  "saleStatus": "CANCELED",        // "CONFIRMED" | "CANCELED" (a "DRAFT" is not expected but is not rejected)
  "pendingRefundCents": 15000      // refund still owed to the customer when the cut was closed (Σ amount − settled over the sale's refunds), 0 when none
}
```

- Both values are **frozen at close time** (a refund settled later does not change an old cut).
- Lines of cuts closed before this change do **not** have these keys: render them as before (no mark, no pending amount). Do not assume `CONFIRMED`.
- UI suggestion: badge «Cancelada» next to the folio when `saleStatus === "CANCELED"`; «Reembolso pendiente $X» when `pendingRefundCents > 0`.
- **No change to the cash math**: `expectedCents`, `declaredCents`, `channels[]`, `cashNetCents` and the differences are computed exactly as before (from the ledger movements). A pending refund is informative only; it is not subtracted from the drawer.
- `GET /cash-sessions/:id` → `movements[]` is unchanged (it carries `saleId`/`saleFolio` only, no sale state); open the sale (`/pos/ventas/:saleId`) for its live status.
- PDF (`GET /cash-closings/:id/pdf`), «Ventas de la sesión»: a cancelled sale shows «Cancelada» under the folio; a pending refund shows «Reembolso pendiente $X» under «Devoluciones», with a hint that it is not subtracted from the cash.
