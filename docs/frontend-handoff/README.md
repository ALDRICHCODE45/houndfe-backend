# Frontend handoff — index

Backend contracts for the frontend, **in implementation order**. Each file covers endpoints, request/response examples, errors, permissions, business rules, states and test data.

| # | Feature | Backend status | File |
| --- | --- | --- | --- |
| 1 | O1 Inventory journal: stock view, kardex, adjustments, FEFO on sale, read-only quantity | Implemented, merged to local `main` | [01-inventory-journal.md](01-inventory-journal.md) |
| 2 | O2 Lots on variants | **Paper proposal only**, not implemented | [02-variant-lots-o2-proposal.md](02-variant-lots-o2-proposal.md) |
| 3 | O4 Receipts against a confirmed purchase order (10 ordered, 6 accepted → +6, 4 pending) | Not started; depends on O1 and O2 | — |
| 4 | Purchase orders: checklist issue summary (`issueSummary`, `checklistItemCount`) | Implemented, merged to local `main` | [03-po-issue-summary.md](03-po-issue-summary.md) |
| 5 | Editorial readiness checklist and «Publicar» (V2 publish, `400` with `items`) | Implemented on `feat/editorial-publish-v2`, not merged | [05-editorial-publish-readiness.md](05-editorial-publish-readiness.md) |
| 6 | Refund settlements: pending refunds list, partial and total returns, Idempotency-Key replay | Backend implemented; no FE screen yet | [06-refund-settlements.md](06-refund-settlements.md) |
| 7 | Public catalog from Published editorial: per-tenant switch, Published title/description, detail `attributes`, `facet` filters, Published-only search, cart scope, «Despublicar» | On `main` (merge fa39192); runtime-proven on the dev DB | [07-public-catalog-published.md](07-public-catalog-published.md) |
| 8 | Transfer receipts review: private file/preview routes, additive queue keys (`file`, `extracted`, `mismatch`, `declaredAmountProvided`), tenant-wide worklist, reject `customerReason`, `RECEIPT_REVIEW_REQUESTED` email | Implemented on `feat/transfer-receipts`, not merged | [08-transfer-receipts-review.md](08-transfer-receipts-review.md) |
| 9 | Cash display fields: session `openedAt`, `closedAt`, `cashierDisplayName` (list and detail); custody `senderDisplayName`, `sourceRegisterName`, `notes` | Implemented on `feat/fe-design-pass`, not merged | [09-cash-display-fields.md](09-cash-display-fields.md) |
| 10 | Shipping settings screens: delivery zones, pending zone validations (24 h urgency, approve/reject), product/variant packaging, standard boxes, shipping origin, opening hours; seed data via `pnpm seed:showcase` | On local `main` (d858cc3, not pushed); showcase step on `docs/fe-shipping-handoff` | [10-shipping-settings-screens.md](10-shipping-settings-screens.md) |
| 22 | Receipt destination check (N18): `destinationCheck` on the receipt queues and the chatbot request detail, destination keys in `extracted`, email warning | Implemented on `feat/receipt-destination-check`, not merged | [22-receipt-destination-check.md](22-receipt-destination-check.md) |
| 24 | Pay-in-store hold of bot pickup orders: `hold` on sale reads, «Apartado · pagar en tienda · vence {fecha}», `PATCH /sales/:id/hold`, counter payment of bot sales; `channel` + `cancelReason` on GET `/sales` rows (T5) | T1–T3 on `main`; T5 on `feat/sales-list-channel-cancel-reason`, not merged | [24-pay-in-store-hold.md](24-pay-in-store-hold.md) |
| 25 | Caja redesign: `GET /cash-handovers/recipients`, `status`/`drawerOpen` session filters, closings `cashierUserId` fixed, DB paging, exact `POST /cash-sessions/:id/close` errors and snapshot fields | Implemented on `feat/cash-redesign-reads`, not merged | [25-cash-redesign.md](25-cash-redesign.md) |
| 26 | Restock backorders in the POS: `GET /backorders` (filters, counts), `GET /backorders/:id`, `POST /backorders/:id/cancel`, CASL `Backorder`, staff notices, stock fields `stockOnHand`/`reservedForBackorders`/`availableToSell`, `STOCK_RESERVED_FOR_BACKORDER`, `PRODUCT_HAS_ACTIVE_BACKORDERS`, `DELETE /customers/:id` 409 | On `feat/restock-backorder` (T5) | [26-restock-backorder.md](26-restock-backorder.md) |
| 27 | Customer pets: `/customers/:customerId/pets` (list, create, PATCH, archive, restore, DELETE `?version=N`), `warnings` `PET_NAME_DUPLICATE`, `activePetsCount`, `GET /customers?search=` + `matchedPetName`, sale line `pet` (`POST /sales/drafts/:id/items` `petId`, `PUT /sales/drafts/:id/items/:itemId/pet`), `petsCleared`, `GET /sales?customerId=&petId=` | On `main` (1e22fb90; push pending) | [27-customer-pets.md](27-customer-pets.md) |
| 28 | Sales histories redesign: `GET /sales` rows `itemsPreview`/`itemsCount`, `summary.averageTicketCents`, overdue (`counts.overdue`, `summary.overdueDebtCents`, `summary.oldestOverdueDueDate`, `?overdue=true`), `GET /customers/:customerId/sales-monthly`; seller report `customer` on rows, `topProducts`, `dailyTotals`, `previousPeriod`; seller report PDF «Cliente» column and «Pagada / Impaga / Deuda» | On `main` (push pending) | [28-sales-history-redesign.md](28-sales-history-redesign.md) |
| 29 | Customer account statement PDF: `GET /customers/:customerId/statement/pdf?from&to` (`read:Sale`, local `[from, to)`, ≤ 366 days), sales of the period, current open debt and overdue, payments of the period | On `main` (push pending) | [29-customer-statement-pdf.md](29-customer-statement-pdf.md) |
| 30 | «Cobrar todo» (customer collection): `POST /customers/:customerId/collections/preview` (0–5 tenders, `debtCents`, every candidate) and `POST /customers/:customerId/collections` (`update:Sale`, `idempotency-key`, `cashSessionId` required, `expectedDebtCents` → `409 COLLECTION_DEBT_CHANGED` + `preview`), oldest due first / last partial / change ≤ cash, `GET /collections/:id`, «Comprobante de cobro» `GET /collections/:id/pdf?format=ticket\|a4`; counter charge `422 CHANGE_EXCEEDS_CASH_TENDERED` | On `main` (push pending) | [30-customer-collection.md](30-customer-collection.md) |
| 31 | Customers module: `GET /customers/listing` (`{data, pagination, filterSummary}`, per-row `metrics`, default limit 50, metric sorts with nulls last, Deuda / Compras / Mascotas / Ubicación / Comercial filters, `matchedAddressId`; without `read:Sale` 200 without `metrics` and `400 LISTING_PARAM_REQUIRES_PERMISSION` on metric params), `GET /customers/listing/options?field=`, `isTrusted` on `GET`/`PATCH /customers/:id`, KPI strip `GET /customers/:customerId/sales-summary`, «Cobros y recibos» `GET /customers/:customerId/payments` (`collection` / `payment` events, lowercase `method`, net amounts, `receiptPath`); `GET /customers` unchanged | On `main` (push pending) | [31-customers-module.md](31-customers-module.md) |
| 32 | Customers table bulk actions: shared `selection` (`ids` ≤ 1,000 strict → `404 BULK_CUSTOMERS_NOT_FOUND` `details.missingIds`, or listing `filter` + `excludeIds`), «Exportar CSV» `POST /customers/bulk/export` (new special permission `export:Customer`, not implied by `manage:Customer`; ≤ 10,000 rows, UTF-8 BOM, comma, CRLF, pesos, CP `="03100"`, formula guard, metric columns with `read:Sale`), «Estados de cuenta» `POST /customers/bulk/statements` (`read:Sale` + `read:Customer`, `from`/`to`, ≤ 50, ZIP of single-statement PDFs named by customer, `429 BULK_EXPORT_BUSY` + `Retry-After`), `Content-Disposition` exposed in CORS; no migration | On `main` (push pending) | [32-customers-bulk-actions.md](32-customers-bulk-actions.md) |
| 33 | `GET /sales/drafts` rows add `customer` (`{ id, firstName, lastName }` or `null`) and the `shippingAddress` snapshot (same 9-field shape as `PUT /sales/drafts/:id/customer`, or `null`). Purely additive, same order, constant query count (no N+1), `read:Sale` unchanged; no migration | On `main` (push pending) | [33-drafts-customer-summary.md](33-drafts-customer-summary.md) |
| 34 | POS orders slice 1: `GET /shipping/providers[?withBalance=true]` (status, environment, capabilities, labelFormats, balance, warnings), `GET /shipping/locations?zipCode=` (Envíos Perros Sepomex colonias), shipping-origin contact/RFC/Carta Porte fields, permissions `Shipment` / `ShippingCharge`, production read guard | On `main` (push pending) | [34-pos-orders-slice1-providers.md](34-pos-orders-slice1-providers.md) |
| 35 | POS orders slice 2: `PUT/DELETE /sales/:id/fulfillment` (CARRIER / OWN_ROUTE / STORE_PICKUP), `POST /sales/:id/shipping-quotes` (all provider options, `recommended`, `ownRoute`, `unavailableProviders` incl. `NO_RATES`), `PUT /sales/:id/shipping-selection` (insurance switch), `PUT /sales/:id/shipping-charge` (audited), `GET /shipping/insurance/commodities` | On `main` (push pending) | [35-pos-orders-slice2-quote.md](35-pos-orders-slice2-quote.md) |
| 36 | POS orders slice 3: order charge (total = merchandise + shipping), `POST /sales/:id/handover` (store pickup), `GET /sales/drafts/:id`, `order` block on drafts / detail / list rows, filters `deliveryMethod` / `pickupOverdue`, own routes exclude carrier and pickup orders | On `main` (push pending) | [36-pos-orders-slice3-charge.md](36-pos-orders-slice3-charge.md) |
| 37 | POS orders slice 4: `POST /sales/:id/shipments` (idempotent label purchase, `SHIPPING_COST_CHANGED`, `PURCHASE_UNKNOWN` 202), reconcile, label / policy PDF downloads, re-selection on confirmed carrier orders, production purchase guard | On `main` (push pending) | [37-pos-orders-slice4-labels.md](37-pos-orders-slice4-labels.md) |
| 38 | POS orders slice 5: tracking (2 h polling, `POST /shipments/:id/tracking/refresh`, signed Skydropx webhook `POST /webhooks/skydropx`), sale deliveryStatus follows the active shipment | On `main` (push pending) | [38-pos-orders-slice5-tracking.md](38-pos-orders-slice5-tracking.md) |
| 39 | POS orders slice 6: `POST /shipments/:id/cancel` (refund to provider balance, `SHIPMENT_CANCEL_IN_PROGRESS`), `POST /shipments/:id/pickup`, sale cancel `409 SHIPMENT_ACTIVE`, confirmed re-quote reuses the declared value, `lastTrackedAt`; Envíos Perros joins the bot cheapest quote (values only) | On `main` (push pending) | [39-pos-orders-slice6-cancel-pickup.md](39-pos-orders-slice6-cancel-pickup.md) |
| 40 | Configurable shipping support policy: `GET/PUT /shipping/support-policy` (versioned, `expectedVersion` → `409 POLICY_VERSION_CONFLICT`, `warnings`), `GET …/versions` (with Spanish `changes`), `POST …/preview` (draft or active policy), permissions `read:/manage:ShippingSupport` (no role default); bot and POS quotes priced by the policy, responses unchanged | On branch `feat/shipping-support-policy` | [40-shipping-support-policy-config.md](40-shipping-support-policy-config.md) |
| 41 | Shipping support on the POS: `support` block on quote options / `ownRoute` / `order.shipping`, `freeShippingRemainingCents`, `PUT /sales/:id/shipping-charge` presets `FREE`/`PERCENT`/`AMOUNT`/`DEFAULT` (shipping only, charged insurance kept) | On `main` (push pending) | [41-shipping-support-pos.md](41-shipping-support-pos.md) |
| 42 | `SHIPPING_CHARGE` bot decisions: staff routes `/shipping-charge-decisions` (list/read/resolve, `validate:DeliveryZone`), approve signs a quote for the bot; not yet in the unified inbox | On branch `feat/shipping-support-policy` | [42-shipping-charge-decisions.md](42-shipping-charge-decisions.md) |
| 46 | Quotation folio `C-YYYYMM-NNNNNN` (per sucursal and UTC month, like sales): `folio` on every quotation read, printed on the PDF (and its file name), `GET /quotations?search=` also matches the folio (digits only → running number); existing quotations backfilled by creation order | On branch `feat/quotation-folio`, not merged; migration `20261207000000_quotation_folio` | [46-quotation-folio.md](46-quotation-folio.md) |
| 70 | Reserved stock («apartado»): physical / reserved / available (`stockOnHand`, `reserved {total, backorders, deferredSales}`), per-branch `stockDeductionMode` (AT_SALE / AT_DELIVERY) and `reservedStockPolicy` (BLOCK / ALLOW_WITH_PIN), sale `stockMode` + per-line `reservedQuantity`, `SALE_RESERVE` / `SALE_RELEASE` kardex; T2: `409 STOCK_RESERVED_FOR_DEFERRED_SALE` + add-item `stockWarning`, `reservedStockApproval` on the charge (`approve:ReservedStockOverride`, approvers `?purpose=RESERVED_STOCK`), «falta stock» (`hasStockShortage`, `stockShortageQuantity`, `GET /sales?hasStockShortage=true`), `409 SALE_STOCK_SHORTAGE` on delivery, `POST /sales/:id/stock/re-reserve`, handover of bot pickup orders | On branch `feat/reserved-stock` (T1 committed, T2 uncommitted), not merged; migrations `20261223000000_reserved_stock_enums`, `20261223000100_reserved_stock_storage`, `20261223000200_reserved_stock_shortage` | [70-stock-apartado.md](70-stock-apartado.md) |
| 71 | Branch transfers («traspasos»): drafts (`POST/PUT/DELETE /inventory/transfers`), send (FEFO from available stock, expired lots never, `409 TRANSFER_INSUFFICIENT_STOCK` with `details.shortages`), cancel / recall (`TRANSFER_OUT_REVERSAL` back to the same lots), list `role=sent|incoming|all` + `stale`, `GET /inventory/branches`, `GET/PUT /inventory/transfer-settings`, permissions `read/create/send/receive/cancel/resolve:BranchTransfer` + `read/update:BranchTransferSettings` (factory Manager), kardex `TRANSFER_OUT` / `TRANSFER_IN` / `TRANSFER_OUT_REVERSAL` / `TRANSFER_SHORTAGE_RETURN`; receive / preview / resolve-shortage documented as in development (T2) | On branch `feat/branch-transfers` (T1 uncommitted), not merged; migrations `20261224000000_branch_transfer_enums`, `20261224000100_branch_transfer_storage` | [71-traspasos.md](71-traspasos.md) |
| 72 | Customer credit: per-branch `defaultCreditDays` / `defaultCreditLimitCents` / `creditOverLimitPolicy` (ALLOW / WARN / ALLOW_WITH_PIN / BLOCK) / `creditOverduePolicy` (OFF / WARN / ALLOW_WITH_PIN / BLOCK) on pos-settings, per-customer `creditEnabled` / `creditLimitCents` / `creditDays` / `creditNote` (`update:CustomerCredit`, else `403 CUSTOMER_CREDIT_FORBIDDEN`), `credit` block on `GET /customers/:id` and the listing, charge check (`creditWarning`, `422 CREDIT_DISABLED` / `CREDIT_LIMIT_EXCEEDED` / `CREDIT_OVERDUE` with `pinOverrideAllowed`, `creditApproval` with `approve:CreditLimitOverride`, approvers `?purpose=CREDIT_LIMIT`), due date from the effective term + `dueDateWarning`, bot sales never blocked; overdue alerts and customer reminders documented as in development (T2) | On branch `feat/customer-credit` (T1 uncommitted), not merged; migration `20261225000000_customer_credit_storage` | [72-credito-clientes.md](72-credito-clientes.md) |
| 73 | Bulk selling («granel»): `soldInBulk` / `quantityScale` (1 or 1000) on KILOGRAMO / LITRO products, integer base units (grams / millilitres), `POST /products/:id/bulk` (×1000 / ÷1000 of untracked, lots, variants, minimums, tiers and online custom qty; kardex `UNIT_CONVERSION` + `quantityScale` on every movement; `409 BULK_CONVERSION_BLOCKED` / `BULK_CONVERSION_NOT_WHOLE`, `422 BULK_UNIT_NOT_ALLOWED`), prices per kg / l (half-up line total), presentations CRUD `/products/:id/presentations` (SKU / barcode unique with products and variants, `owner.presentationId`), additive `displayUnit` + `*Display` strings on product, variant, POS catalog and inventory reads; POS / quotations by kg or amount (T2); T3: receiving / transfers in kg (grams inside, cost per kg, `409 RECEIPT_SCALE_MISMATCH` / `TRANSFER_SCALE_MISMATCH`, bulk copy with presentations), adjustments `deltaKg`, public catalog and chatbot stock in kg and kg quantities priced per kg, shipping packages / per-piece support and delivery summary per kg | On branch `feat/bulk-selling`, not merged; migrations `20261227000000_bulk_selling_enums`, `20261227000100_bulk_selling_storage`, `20261228000000_bulk_selling_lines`, `20261229000000_bulk_selling_receiving_transfers` | [73-granel.md](73-granel.md) |
| 74 | Bot sale cancellation and refunds: `Sale.canceledVia` (BOT / POS / SYSTEM), one refund per cancelled sale (gross / `deductions[]` / net / remaining, derived `status`), CREDIT sales refund what was paid, pending receipts auto-rejected `SALE_CANCELED`; pos-settings `botCancelMode` (INSTANT / APPROVAL_ABOVE_THRESHOLD / ALWAYS_APPROVAL), `botCancelApprovalThresholdCents` (approval when paid ≥ threshold), `botCancelApprovalReminderHours`, `refundDeductionPolicy` (NONE / SHIPPING / PERCENT); approvals as chatbot request subtype `CANCELLATION` (`APPROVE_CANCELLATION` / `REJECT_CANCELLATION`, `approve:SaleCancellation`, never expires, reminder notice); `GET /sales/refunds` (filters `status` / `destination` / `canceledVia` / `q`, `counts`), detail + history, CLABE reveal (`read:RefundBankDetails`, no default role), `PATCH …/deductions` and `…/destination` (`expectedVersion` + reason), `bank_transfer` settlements, `SETTLEMENT_EXCEEDS_REFUND {remainingCents}`; customer store credit (`storeCreditBalanceCents`, movements, adjustments, payout to bank transfer, fixed `store_credit` tender, `read`/`update:CustomerStoreCredit`); notices `refund.bot_cancel_pending`, `sale.cancel_approval_pending` / `_reminder`; phases T1–T4. Bot side: `docs/chatbot-handoff/sale-cancel-bot-contract.md` | **Contract only**, not implemented (branch `feat/bot-sale-cancel`, task `odd/tasks/bot-sale-cancel.md`) | [74-cancelaciones-y-reembolsos.md](74-cancelaciones-y-reembolsos.md) |
| 75 | Linked products across branches (phases 1-4 implemented on feat/linked-products): `ProductLinkGroup` (max one product per branch), variant links by `variantLinkKey`; `GET /product-links/branches`, `linkedBranchCount` on list rows, `GET /products/:id/linked` (access EDIT / READ / NONE); `POST /products` `alsoCreateIn` (SAME / CUSTOM overrides, per-branch and per-variant initial stock) and `POST /product-links/copies`; `POST /products/:id/linked/preview` (per-branch values, `sameAsSource`, token) and `/apply` (`excludeChanges`, APPLIED / UNCHANGED / SKIPPED / FAILED); stock never propagates (`LINKED_STOCK_NOT_PROPAGATED`); suggestions by SKU / barcode, `POST /product-links`, `PUT /products/:id/linked/variants`, `DELETE /products/:id/link`; preference `GET/PUT /me/preferences/linked-products` (ASK / ALL_EXCEPT_OWN / ALL / NEVER); no new permission keys | Contract proposed | [75-productos-vinculados.md](75-productos-vinculados.md) |
| 76 | Linked customers across branches (phases 1-5 implemented on feat/linked-customers, on top of feat/linked-products): `CustomerLinkGroup` (max one customer per branch), `CustomerPairDecision` (PENDING / DISTINCT); `GET /customer-links/branches`, `linkedBranchCount` on customer lists, `GET /customers/:id/linked` (NONE shows customer name + branch); `POST /customer-links/copies` (`include` groups, `onDuplicate` ASK / LINK / CREATE); `POST /customers/duplicate-check` (phone E.164 / email), `POST /customer-links/decisions` (SAME / DISTINCT / LATER), possible-duplicates inbox, prefill; preview/apply of customer keys (never credit, store credit, isTrusted: `LINKED_MONEY_NOT_PROPAGATED`); link history; phase 5 shared credit / store credit (owner decided §9.5: use other branch balance with inter-branch payable + report, total debt vs each branch limit), new key `update:LinkedCustomerMoneySettings` | Contract proposed | [76-clientes-vinculados.md](76-clientes-vinculados.md) |
| 77 | CFDI 4.0 invoicing via Facturapi (design, not implemented): prerequisite tax snapshot on sale lines (§1); two business-wide issuers (CEDIS 601, IKAAN 626) with a branch default and per-sale choice (`create:InvoiceOtherIssuer`); `POST /sales/:id/invoice` (PUE when fully paid, else PPD; async QUEUED → STAMPED/FAILED); automatic payment complements on collections; `POST /invoices/:id/cancel` (SAT motive); global or per-sale público en general per issuer (`publicSalesMode`, pending accountant); `POST /sales/:id/external-invoice` (XML validated by UUID and total) and `marketplace` on sales; SAT payment form per payment method; 7 new permission keys | Design proposed | [77-facturacion.md](77-facturacion.md) |
| 78 | Computed price lists, wholesale by amount and resellers (design, not implemented): per-branch default sale list (replaces Público as fallback); lists MANUAL or COMPUTED over a base list with % and rounding plus per-product own price; wholesale list applied when the default-list subtotal reaches a per-branch threshold; resellers with portal (only their assigned list prices, configurable stock visibility), orders reviewed by staff by default (configurable), commission % on product subtotal without shipping, payable when collected, settled per period; tags later | Design proposed | [78-listas-calculadas-y-comisionistas.md](78-listas-calculadas-y-comisionistas.md) |
| 79 | Move a sale to another branch (design, not implemented): origin sale becomes MOVED and a new CONFIRMED sale is created at target with a target folio, same prices and payments; `GET /sales/:id/move/eligibility` (sale and per-target blockers), `POST /sales/:id/move/preview` (product/customer/payment-method resolutions, stock with negative warning, target tills, token), `POST /sales/:id/move` (all-or-nothing, Idempotency-Key, reason required); stock SALE_MOVE_RETURN / SALE_MOVE_SALE (target may go negative); cash SALE_MOVED_OUT / SALE_MOVED_IN, closed origin till gets a post-close correction; `movedTo`/`movedFrom` on sale detail; new key `move:Sale` in both branches | Design proposed | [79-mover-venta.md](79-mover-venta.md) |

Operations: [deploy/inventory-journal-o1-rollout.md](../deploy/inventory-journal-o1-rollout.md) is the rollout runbook for the O1 migration (stop writers, pre-flight queries, rollback, permissions). It is for whoever deploys, not for the FE.

Already delivered before this index (O3, implemented by the FE): suppliers, purchase-order drafts, confirm/cancel, and per-tax-basis list totals.

## Conventions shared by every feature

- **Auth:** JWT plus the tenant context. A sucursal is a tenant, so switching sucursal means switching tenant. The tenant and the actor are never sent in the body.
- **Lists:** `Page<T> = { items, nextCursor }`. The cursor is opaque and newest-first. `limit` defaults to 25, with a maximum of 100. `nextCursor: null` marks the last page.
- **Writes:**
  - Send an `Idempotency-Key` header. Use one key per user submission and reuse it only to retry the same body.
  - Send an `expectedVersion` for optimistic concurrency. A `409 *_VERSION_CONFLICT` means: reload, show the new state, and let the user retry with a new key.
- **Errors:** new modules return `{ "statusCode": <n>, "error": "<CODE>" }` with `Cache-Control: no-store`. The products and sales modules keep their existing body, `{ statusCode, error, message, timestamp }`. Switch on `error`, never on `message`.
- **Permissions:** granular subjects, assigned per user. There are no default grants and no second approval.

## 7. Test data (dev DB)

**Full demo data for every screen:** run `pnpm seed:showcase` (see the root `README.md`, section "Demo data (dev showcase)", for what it creates and the demo users). The O1 inventory test data below is still valid.

The dev database is disposable by human decision, so the FE can change this data freely. The data below was created through the real API by `scripts/inventory-runtime/seed.cjs` and checked by the runtime probe on 2026-11-04 (85 probes over real HTTP against the built app, all passing).

### Who logs in

| What | Value |
| --- | --- |
| Sucursal (tenant) | **Sucursal Centro** (`slug: centro`, id `ced6cc10-a037-4f41-92af-ee69bbb51c8b`) |
| Dev user | `manager@houndfe.com` (display name «Manager Centro», role `Manager` in Centro) |
| Password | Not repeated here. It is the seeded dev password the FE already uses to log in (the `manager@houndfe.com` login example in [multi-tenant-api.md](../multi-tenant-api.md)). |
| User without inventory permissions | `cashier@houndfe.com` (role `Cashier`). Use it to see `403 FORBIDDEN` on the three inventory endpoints. |
| Super admin | `admin@houndfe.com`. It has no tenant until `POST /auth/switch-tenant`, and it can switch to Sucursal Norte or Sur to see that stock is per sucursal. |

In development (`NODE_ENV=development`) the password login returns the tokens directly, with no email code.

### Permissions granted

The seed grants these two permissions to the `Manager` role of Sucursal Centro, and so to `manager@houndfe.com`:

- `InventoryJournal:read`
- `InventoryAdjustment:create`

No other role has them (`Cashier` has neither). In production an admin assigns them per user.

### Showcase products (Sucursal Centro)

Today is 2026-11-04 in the business timezone. Versions start as shown and grow with every movement, so they are the values right after seeding.

**Croquetas Adulto 15 kg** · id `c89a04e8-c39f-430b-b570-e8556a2993d2` · total 72, sellable 64. A product with an expired lot, two valid lots and untracked units.

| Bucket | id | Quantity | Version | State |
| --- | --- | --- | --- | --- |
| Untracked (`PRODUCT_UNTRACKED`) | the product id | 12 | 1 | Added with a «Conteo físico» adjustment, because a product with lots ignores the `quantity` sent on create. |
| Lot `L-2026-08` | `3a3cff07-995c-4593-921a-b6811f8f63e5` | 8 | 1 | **Expired** (expires 2026-10-15), not sellable. |
| Lot `L-2027-01` | `f8464207-45cd-483d-b8c3-9d037f111ce3` | 22 | 1 | Valid, expires 2027-01-15. Sold first (FEFO). |
| Lot `L-2027-06` | `bbad7d88-0aa4-449a-be71-8f6132f55ad1` | 30 | 1 | Valid, expires 2027-06-30. |

A sale of 60 units takes 22 from `L-2027-01`, 30 from `L-2027-06` and 8 from the untracked units. The expired lot is never touched.

**Desparasitante Canino 10 ml** · id `35971296-03f3-4e3b-b4fd-a85f3a1cbcd0` · total 40, sellable 40. A product without lots: one untracked bucket with quantity 40, version 1.

**Collar ajustable** · id `511634d0-5b59-4dfc-86f2-a43c3a59baf7` · total 24, sellable 24. A product with variants (`untracked` is 0, `lots` is empty):

| Variant | id | Quantity | Version |
| --- | --- | --- | --- |
| Chico · Azul | `bf93e080-17ab-426f-8b7c-84b89f8a1bf5` | 15 | 1 |
| Mediano · Rojo | `23b184a9-57d0-454c-aa8d-13218ef16665` | 9 | 1 |

**Placa de identificación grabada** · id `e3e603c0-a84f-4bf8-8591-4b1ccc1c01e3` · `useStock: false`, `sellable: null`. Adjusting it returns `409 STOCK_NOT_TRACKED`.

Each product's kardex starts with its `INITIAL` rows. The older products that existed before the journal was switched on have `OPENING` rows («Sistema») instead (76 in the dev DB).

### Ignore these leftovers

A product that has sale history cannot be deleted (`400 Invalid relation reference`, existing behavior). The runtime proof charged and cancelled sales on throwaway products, so these stay in Sucursal Centro: `zz sale probe` and every `Prueba T8 Croquetas …`. They are not part of the showcase.

### Re-running

Run from the backend repo, against the dev DB in `.env`. Start the app in the background and wait until it answers:

```sh
pnpm build
PORT=3917 nohup node dist/main > /tmp/app.log 2>&1 &
export INVENTORY_BASE_URL=http://127.0.0.1:3917
```

Then set `INVENTORY_DEV_PASSWORD` (manager), `INVENTORY_NOPERM_PASSWORD` (cashier) and `INVENTORY_ADMIN_PASSWORD` (admin) in the shell. Never commit them.

```sh
node scripts/inventory-runtime/seed.cjs   # idempotent: creates only what is missing
node scripts/inventory-runtime/probe.cjs  # runtime proof; evidence in /tmp/inventory-evidence.json
```

- The seed matches products by name inside the tenant, grants the two permissions, and prints the ids and buckets as JSON. It does not reset quantities of products that already exist. To restore one, `DELETE /products/:id` it (this writes `REMOVAL` rows) and run the seed again.
- The probe changes stock only on its own `Prueba T8 …` products and only reads the showcase products. Each run leaves one more undeletable `Prueba T8 Croquetas …` (see above).
