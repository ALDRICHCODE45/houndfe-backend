# 52 · Audit fixes — Ventas (backend, 2026-12-05)

Branch `feat/audit-fixes-backend` (no deploy, no push). Source: `odd/audit-input/findings/ventas.md`, `findings/clientes.md` (CLIENTES-07), owner decisions D8, D9, D11, frontend addendum S3 in `odd/tasks/audit-fixes-backend.md`.

No migration. Every route keeps the guard chain `JwtAuthGuard → TenantContextGuard → PermissionsGuard`. Permissions are checked by permission, never by role name. Error bodies keep the shared shape `{ statusCode, error: <CODE>, message: <CODE>, timestamp, ...details }`.

---

## 1 · D8 / VENTAS-03 — cancelar y reembolsar una venta de mostrador entregada

### `POST /sales/:id/cancel` (rule changed, contract unchanged)

- Permission unchanged: `delete:Sale`. Body unchanged and **mandatory**: `{ "reason": "CUSTOMER_REQUEST" | "ORDER_ERROR" | "OUT_OF_STOCK" | "DUPLICATE_SALE" | "OTHER" }` → missing/invalid reason = `400`. Do not pre-select a reason for the user (VENTAS-11): ask for it.
- **New:** a confirmed **counter sale** (`channel: "POS"`, no «Pasar a pedido» `order`, no carrier) with `deliveryStatus: "DELIVERED"` is now cancellable (`200`). Before it answered `409 SALE_DELIVERED_CANNOT_CANCEL`.
- Effects (the same as cancelling a pending sale):
  - the products go back to inventory through the stock journal (kardex);
  - what was paid (`paidCents`) becomes a **pending refund** (`refunds[]` in the detail, listed in `GET /sales/refunds/pending`) that is settled with the existing flow `POST /sales/refunds/:refundId/settlements` (`update:SaleRefund`). The response field `refundedCents` is the amount **owed**, not money already returned — show «Reembolso pendiente $X», not «$X reembolsados»;
  - audit: `canceledAt`, `cancelReason`, `canceledBy { id, name }` in `GET /sales/:id`; `sale.canceled` outbox event with `actorId` + `reason`.
- Still `409 SALE_DELIVERED_CANNOT_CANCEL`: `SHIPPED` sales, and `DELIVERED` orders («Pasar a pedido»), bot (`ONLINE`) and carrier sales. `409 SHIPMENT_ACTIVE` unchanged.
- UI: offer «Cancelar venta…» on delivered counter sales only to users with `delete:Sale`; on `409` show the reason by code (never «Reintenta»).

Not done (needs schema): a free-text note next to `reason` (e.g. for `OTHER`) needs a column such as `sales.cancelNote TEXT NULL`.

## 2 · D9 / VENTAS-06 — cobrar $0.00 solo con autorización de gerente

### `POST /sales/drafts/:id/charge` (new optional fields)

```jsonc
{
  "payments": [{ "method": "cash", "amountCents": 0 }],
  "cashSessionId": "…", // unchanged, optional
  "reason": "Cortesía por reclamo", // NEW, optional, trimmed, 3–200 chars
  "approval": {
    // NEW, optional — same shape as the manual price approval (handoff 44)
    "approverUserId": "…",
    "pin": "1234", // 4–6 digits
  },
}
```

When the charged total (after promotions, plus shipping on orders) is **$0.00**:

| Situation                                          | Answer                                                                                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| no `approval`                                      | `422 ZERO_TOTAL_APPROVAL_REQUIRED` (details: `totalCents: 0`) — nothing is written                                                                                 |
| `approval` without `reason`                        | `422 APPROVAL_REASON_REQUIRED` (checked before the PIN; no attempt is spent)                                                                                       |
| approver not allowed / no PIN / locked / wrong PIN | `422 APPROVAL_NOT_ALLOWED` / `APPROVAL_PIN_NOT_SET` / `APPROVAL_PIN_LOCKED` (`unlockAt`) / `APPROVAL_PIN_INVALID` (`remainingAttempts`) — same codes as handoff 44 |
| valid                                              | `201` as usual; the approval (approver, reason, actor) is recorded in the `sale.zero_total_approved` outbox event of the same transaction                          |

- Approvers = active members holding `validate:PriceOverride` (list: `GET /pos-settings/approvers`, handoff 44a). The sucursal threshold does **not** apply: $0.00 is always gated.
- Totals above $0.00 ignore `reason` / `approval` (no PIN check).
- Owner decision 2026-12-09: a $0.00 total where **every** line is a $0.00 line already approved on its own — a gift (approved with a PIN) or an unpriced line approved in the same charge (`unpricedLineApprovals`) — is **not** gated either; `reason` / `approval` are ignored there too (no PIN check, no `ZERO_TOTAL` row, no `sale.zero_total_approved` event). Any other cause (100% discount / promotion, manual price $0.00, list price $0.00 — also mixed with gifts) is still gated. Details: handoff 67 §S5.
- `reason` / `approval` are not part of the idempotency hash. After a `422`, retry with a **new** `Idempotency-Key` (as for every charge validation error).
- UI: before confirming a $0.00 charge, open the manager PIN dialog unless every line carries a `zeroPriceApproval`; on `422 ZERO_TOTAL_APPROVAL_REQUIRED` open it as well.

## 3 · VENTAS-04 — deuda con anticipo en tarjeta o transferencia

### `POST /sales/drafts/:id/charge` (rule changed)

- A partial payment with `card_credit`, `card_debit` or `transfer` (or a mix without cash) is now accepted like a partial cash payment: `201` with `paymentStatus: "PARTIAL"`, `debtCents = total − paid`, `changeDueCents: 0`, optional `dueDate` as before.
- `422 PAYMENT_AMOUNT_INSUFFICIENT` is no longer returned by the charge.
- Unchanged: a customer is still required for any debt (`422 CUSTOMER_REQUIRED_FOR_CREDIT`); non-cash tenders above the total are still `422 PAYMENT_AMOUNT_INVALID` / `CHANGE_EXCEEDS_CASH_TENDERED`.

## 4 · CLIENTES-07 — la lista de precios de la venta en su detalle

### `GET /sales/:id` (new field)

```jsonc
"priceList": { "id": "…", "name": "Mayoreo" } // or null
```

- The list the sale was priced with: the sale's own list (cashier choice, or the customer's list seeded when the customer was assigned); when the sale has none, the default list (PUBLICO). `null` only if no default list exists.
- Show this instead of the default list.

## 5 · VENTAS-02 — el cajero descarta sus propios borradores

### `DELETE /sales/drafts/:id` (permission changed)

- Permission: **`update:Sale`** (was `delete:Sale`). `delete:Sale` also cancels confirmed sales, so cashiers no longer need it to close tabs.
- Unchanged: only the **owner** of the draft can delete it (another user's draft is refused and nothing is deleted); only drafts (`ensureDraft`); `204` on success. Users holding `delete:Sale` keep working (draft owners always hold `update:Sale`).
- `POST /sales/:id/cancel` still requires `delete:Sale` (`403` with only `update:Sale`).

## 6 · D11 / VENTAS-16 — métodos de pago «Efectivo, Tarjeta, Transferencia y Vales»

No contract change in this unit. What remains (owners: seed unit / wave 2 D31):

- **Data:** the 7 options are the 4 built-in methods (`cash`, `card_credit`, `card_debit`, `transfer`) plus tenant catalog rows «Efectivo en mostrador», «Tarjeta de débito y crédito», «Transferencia SPEI» (Admin › Métodos de cobro). Deactivate the duplicate catalog rows (`isActive = false`, no deletion: old payments keep their snapshot).
- **Schema (D31, wave 2):** «Vales» needs a new category: `PaymentMethodCategory` + `SalePaymentMethod` enum value (e.g. `VOUCHER`), the `method` whitelist of `ChargeSaleDto` / add-payment DTO, and the cash-ledger mapping (vales are not cash).
- **Frontend:** show one «Tarjeta» option (send `card_debit` or `card_credit`, or a catalog `paymentMethodId`). Server validation already rejects a catalog method whose category does not match `method` (`PAYMENT_METHOD_CATEGORY_MISMATCH`) and inactive ones (`INACTIVE_PAYMENT_METHOD`).
