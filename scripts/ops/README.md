# Ops scripts

One-off operator scripts that run against the **compiled** app (`dist/`). Run
them from the app root (the directory holding `dist/`, `node_modules/` and
`prisma/`; `/app` inside the production container). Each one prints the
database target as `host:port/db` (never credentials) before doing anything.

## load-test-products.cjs

Creates six `[PRUEBA] ` pet products in one tenant through the application
services (`ProductsService.create`, `ProductPackagingService.putProduct`) with
the CLS context the HTTP guards would set, checked against the actor's CASL
permissions. Each product: type `PRODUCT`, default price-list price, 50 units of
`INITIAL` stock in the inventory journal, packaging, `includeInOnlineCatalog`.
That is enough for `GET /chatbot-api/catalog/search` and
`POST /chatbot-api/shipping/quotes`.

```sh
# dry run: reads only, prints the plan, does not boot Nest
node scripts/ops/load-test-products.cjs --tenant <slug> --actor-email <email>
# write
node scripts/ops/load-test-products.cjs --tenant <slug> --actor-email <email> --apply
```

| Flag                    | Effect                                                                                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `--tenant <slug>`       | Required. Active tenant.                                                                                                    |
| `--actor-email <email>` | Required. Active user with a membership in the tenant; needs create/update (and delete for deletions) on `Product`.         |
| `--apply`               | Write. Without it nothing is written.                                                                                       |
| `--delete-demo`         | Also delete the `prisma/seed.ts` demo products `Paracetamol 500mg` and `Ibuprofeno 400mg`, only if they have no sale items. |
| `--delete-test`         | Delete the six test products (if unsold) instead of loading them.                                                           |

- Idempotent: a product that already exists by name in the tenant is skipped;
  only its packaging is restored if missing.
- Deletion goes through `ProductsService.remove`, so the stock leaves through
  `REMOVAL` journal movements that outlive the product rows.
- Exits non-zero with `FAILED <code>: <message>` on any error.
- Needs `DATABASE_URL` plus the env the API itself validates at boot
  (`NODE_ENV`, JWT keys, …) for `--apply`. Without `DATABASE_URL` it loads
  `./.env` if present (dev convenience).
- `--apply` boots the full `AppModule`. That runs the permission seeder
  (idempotent upserts, same as an API start), and the script then stops the
  outbox pollers so they don't compete with the running API.

## grant-audit-wave1-permissions.cjs

Audit wave 1 (owner decisions D1, D2, D3, D5; ADMIN-SISTEMA-02, ROLES-18/19) for
databases whose roles predate them. It uses the same definitions as
`prisma/seed.ts` and new sucursales:
`src/auth/authorization/domain/default-roles.ts`, pinned by
`default-roles.spec.ts`. Contract: `docs/frontend-handoff/51-audit-auth-admin.md` §5–§6.

```sh
node scripts/ops/grant-audit-wave1-permissions.cjs [--tenant <slug>]          # dry run
node scripts/ops/grant-audit-wave1-permissions.cjs [--tenant <slug>] --apply
```

- It only adds grants, matching roles by name and ignoring case:
  - Manager: Analytics, User, open and operate a register, Shipment, ReceiptEvidence, SaleComment and (D3) read:ProductCost.
  - Cashier: SaleComment create/read.
  - Vendedor: Sale create/update.
- It removes the dead `Order:*` grants from sucursal roles.
- It marks the factory roles `isSystem`.
- It creates the four default roles in sucursales that have none.
- Super Admin is never touched. It fails closed if a Permission row is missing, so boot the API once first.
- Offline planning test: `node --test scripts/ops/grant-audit-wave1-permissions.test.cjs`.

## grant-audit-r2-permissions.cjs

Owner decisions round 2 (odd/tasks/audit-decisions-r2.md T1: S1, S3, S4, L12) for databases whose factory roles predate them. Same definitions as `prisma/seed.ts` and new sucursales (`AUDIT_R2_GRANTS` in `src/auth/authorization/domain/default-roles.ts`, pinned by `default-roles.spec.ts`). Contract: `docs/frontend-handoff/59-permisos-r2.md`. Run it after the API booted once with this release and after `grant-audit-wave1-permissions.cjs`.

```sh
node scripts/ops/grant-audit-r2-permissions.cjs [--tenant <slug>]          # dry run
node scripts/ops/grant-audit-r2-permissions.cjs [--tenant <slug>] --apply
```

- It only adds grants: Repartidor gets `start:DeliveryRoute` and `read:CustomerPhone`; Manager gets `start:DeliveryRoute` and `read`/`update:TenantCatalogSettings`; Vendedor gets `read:SaleComment`.
- Role matching: the system role (`isSystem`) with the exact name. Without one, a case-insensitive name match is used only when it is unique; several matches are printed as `AMBIGUOUS` and skipped.
- Rank preservation: any other role of the sucursal that already held **every** pre-r2 permission of Repartidor or Vendedor also gets the rows newly added to that role, so the strict rank rule (`account-rank.ts`) keeps letting it manage those users. `manage:<Subject>` and `manage:all` count as holding a row. A role missing any pre-r2 permission gets nothing. The dry run prints each of these extra grants under a `WARNING rank preservation` line. Manager rows never propagate: custom roles that held every pre-r2 Manager permission are only reported with a `WARNING`.
- Never revokes, never creates roles, never touches Super Admin. Fails closed if a Permission row is missing. Idempotent; `--apply` writes in one transaction.
- Offline planning test: `node --test scripts/ops/grant-audit-r2-permissions.test.cjs`.

## grant-barcode-permissions.cjs

Barcode assignment (odd/tasks/barcode-assignment.md T1, S1) for databases whose factory roles predate it: the new `update:ProductBarcode` «Asignar códigos de barras». Same definitions as `prisma/seed.ts` and new sucursales (`BARCODE_ASSIGNMENT_GRANTS` in `src/auth/authorization/domain/default-roles.ts`, pinned by `default-roles.spec.ts`). Contract: `docs/frontend-handoff/65-codigos-de-barras.md`. Run it after the API booted once with this release (the PermissionSeeder creates the row) and after `grant-audit-wave1-permissions.cjs` and `grant-audit-r2-permissions.cjs`.

```sh
node scripts/ops/grant-barcode-permissions.cjs [--tenant <slug>]          # dry run
node scripts/ops/grant-barcode-permissions.cjs [--tenant <slug>] --apply
```

- It only adds grants: Manager and Cashier get `update:ProductBarcode`.
- Role matching: the system role (`isSystem`) with the exact name. Without one, a case-insensitive name match is used only when it is unique; several matches are printed as `AMBIGUOUS` and skipped.
- Rank preservation: any other role of the sucursal that already held **every** pre-barcode permission of the Cashier (the factory pre-barcode Cashier set = wave-1 defaults + the r2 delta, plus what the tenant's Cashier holds) also gets `update:ProductBarcode`, printed under a `WARNING rank preservation` line. `manage:<Subject>` and `manage:all` count as holding a row. Manager rows never propagate: custom roles that held every pre-barcode Manager permission are only reported with a `WARNING`.
- Never revokes, never creates roles, never touches Super Admin. Fails closed if the Permission row is missing. Idempotent; `--apply` writes in one transaction.
- Offline planning test: `node --test scripts/ops/grant-barcode-permissions.test.cjs`.

## grant-procurement-receiving-permissions.cjs

Purchase receiving (po-receiving, doc 69 §6) for databases whose factory roles predate it. Owner: «Solo Manager (todos los de recepción)». Same definitions as `prisma/seed.ts` and new sucursales (`PROCUREMENT_RECEIVING_GRANTS` in `src/auth/authorization/domain/default-roles.ts`, pinned by `default-roles.spec.ts`). Run it after the API booted once with this release (the PermissionSeeder creates the rows) and after `grant-audit-wave1-permissions.cjs`, `grant-audit-r2-permissions.cjs` and `grant-barcode-permissions.cjs`.

```sh
node scripts/ops/grant-procurement-receiving-permissions.cjs [--tenant <slug>]          # dry run
node scripts/ops/grant-procurement-receiving-permissions.cjs [--tenant <slug>] --apply
```

- It only adds grants, to the Manager only: `read`/`create`/`update:ProcurementGoodsReceipt`, `create:ProcurementGoodsReceiptReversal`, `create:ProcurementOrderClosure`, `read`/`update:ProcurementReceivingSettings`. The Cashier and every other role get nothing (assign from Admin → Roles).
- Role matching: the system role (`isSystem`) with the exact name. Without one, a case-insensitive name match is used only when it is unique; several matches are printed as `AMBIGUOUS` and skipped.
- No rank propagation (the Manager is the top factory role): custom roles that held every pre-receiving Manager permission (the factory pre-receiving Manager set = wave-1 defaults + the r2 and barcode deltas, plus what the tenant's Manager holds) are only reported with a `WARNING`. `manage:<Subject>` and `manage:all` count as holding a row.
- Never revokes, never creates roles, never touches Super Admin. Fails closed (`PERMISSION_MISSING`) if any Permission row is missing. Idempotent; `--apply` writes in one transaction.
- Offline planning test: `node --test scripts/ops/grant-procurement-receiving-permissions.test.cjs`.

## grant-branch-transfer-permissions.cjs

Branch transfers (branch-transfers, doc 71 §7, S11) for databases whose factory roles predate them. Same definitions as `prisma/seed.ts` and new sucursales (`BRANCH_TRANSFER_GRANTS` in `src/auth/authorization/domain/default-roles.ts`, pinned by `default-roles.spec.ts`). Run it after the API booted once with this release (the PermissionSeeder creates the rows) and after `grant-audit-wave1-permissions.cjs`, `grant-audit-r2-permissions.cjs`, `grant-barcode-permissions.cjs` and `grant-procurement-receiving-permissions.cjs`.

```sh
node scripts/ops/grant-branch-transfer-permissions.cjs [--tenant <slug>]          # dry run
node scripts/ops/grant-branch-transfer-permissions.cjs [--tenant <slug>] --apply
```

- It only adds grants, to the Manager only: `read`/`create`/`send`/`receive`/`cancel`/`resolve:BranchTransfer` and `read`/`update:BranchTransferSettings`. The Cashier and every other role get nothing (assign from Admin → Roles).
- Role matching: the system role (`isSystem`) with the exact name. Without one, a case-insensitive name match is used only when it is unique; several matches are printed as `AMBIGUOUS` and skipped.
- No rank propagation (the Manager is the top factory role): custom roles that held every pre-transfer Manager permission (the factory pre-transfer Manager set = wave-1 defaults + the r2, barcode and receiving deltas, plus what the tenant's Manager holds) are only reported with a `WARNING`. `manage:<Subject>` and `manage:all` count as holding a row.
- Never revokes, never creates roles, never touches Super Admin. Fails closed (`PERMISSION_MISSING`) if any Permission row is missing. Idempotent; `--apply` writes in one transaction.
- Offline planning test: `node --test scripts/ops/grant-branch-transfer-permissions.test.cjs`.

## grant-customer-credit-permissions.cjs

Customer credit (customer-credit, doc 72 §7, S9) for databases whose factory roles predate it. Same definitions as `prisma/seed.ts` and new sucursales (`CUSTOMER_CREDIT_GRANTS` in `src/auth/authorization/domain/default-roles.ts`, pinned by `default-roles.spec.ts`). Run it after the API booted once with this release (the PermissionSeeder creates the rows) and after `grant-audit-wave1-permissions.cjs`, `grant-audit-r2-permissions.cjs`, `grant-barcode-permissions.cjs`, `grant-procurement-receiving-permissions.cjs` and `grant-branch-transfer-permissions.cjs`.

```sh
node scripts/ops/grant-customer-credit-permissions.cjs [--tenant <slug>]          # dry run
node scripts/ops/grant-customer-credit-permissions.cjs [--tenant <slug>] --apply
```

- It only adds grants, to the Manager only: `read`/`update:CustomerCredit` and `approve:CreditLimitOverride`. The Cashier and every other role get nothing (assign from Admin → Roles; a cashier who must see available credit already does with `read:Sale`).
- Role matching: the system role (`isSystem`) with the exact name. Without one, a case-insensitive name match is used only when it is unique; several matches are printed as `AMBIGUOUS` and skipped.
- No rank propagation (the Manager is the top factory role): custom roles that held every pre-credit Manager permission (the factory pre-credit Manager set = wave-1 defaults + the r2, barcode, receiving and transfer deltas, plus what the tenant's Manager holds) are only reported with a `WARNING`. `manage:<Subject>` and `manage:all` count as holding a row.
- Never revokes, never creates roles, never touches Super Admin. Fails closed (`PERMISSION_MISSING`) if any Permission row is missing. Idempotent; `--apply` writes in one transaction.
- Offline planning test: `node --test scripts/ops/grant-customer-credit-permissions.test.cjs`.

## grant-sale-cancel-permissions.cjs

Bot sale cancellations, refund deductions and the refunds screen (bot-sale-cancel / T2–T3, doc 74 §10, S9, S10, S12, S13, owner L6) for databases whose factory roles predate it. Same definitions as `prisma/seed.ts` and new sucursales (`BOT_SALE_CANCEL_GRANTS` in `src/auth/authorization/domain/default-roles.ts`, pinned by `default-roles.spec.ts`). Run it after the API booted once with this release and after `grant-customer-credit-permissions.cjs` (and the scripts that one requires first).

```sh
node scripts/ops/grant-sale-cancel-permissions.cjs [--tenant <slug>]          # dry run
node scripts/ops/grant-sale-cancel-permissions.cjs [--tenant <slug>] --apply
```

- It only adds grants, to the Manager only: `update:RefundDeduction`, `approve:SaleCancellation` (T2), `read:SaleRefund`, `update:SaleRefund` and `read:RefundBankDetails` (T3), `read:CustomerStoreCredit` and `update:CustomerStoreCredit` (T4). Same role matching, rank report, fail-closed and idempotency rules as the credit script.
- Offline planning test: `node --test scripts/ops/grant-sale-cancel-permissions.test.cjs`.

## check-barcode-duplicates.cjs

Barcode assignment (odd/tasks/barcode-assignment.md T1, S2). **Run it in production BEFORE deploying this release**: migration `20261219000000_product_barcode_assignment` makes a barcode unique per tenant and its pre-flight aborts the deploy (`BARCODE_DUPLICATES`) when a barcode is repeated inside `products` or inside `variants`. READ ONLY: it never writes and has no `--apply`. Contract: `docs/frontend-handoff/65-codigos-de-barras.md`.

```sh
node scripts/ops/check-barcode-duplicates.cjs [--tenant <slug>]
```

- Per tenant, with product / variant ids and names:
  - in-table duplicates: the same stored barcode on two products or on two variants. **These abort the migration**; fix them (another code, or none) before deploying;
  - cross-table duplicates: the same barcode on a product and on a variant;
  - UPC-A ↔ EAN-13 twins: `036000291452` and `0036000291452` (any table), the same code for `GET /search` exact.
  Cross-table and twin duplicates do not abort the migration, but the app now treats them as one code: neither holder can be saved with it again until one is changed, and `GET /search` exact returns only one of them. Fix them when convenient.
- Values are compared exactly as stored (like the unique index). Archived products count. UPC-E codes are not expanded (search does not expand them either).
- Exit code `2` when there is any in-table duplicate (the migration would abort), `0` otherwise, `1` on error.
- Dev on 2026-12-07: 0 / 0 / 0 across 4 tenants (exit 0).
- Offline test: `node --test scripts/ops/check-barcode-duplicates.test.cjs`.

## normalize-payment-methods-d11.cjs

Owner D11 «Efectivo, Tarjeta, Transferencia y Vales» (VENTAS-16), on the tenant catalog `payment_methods`. Contract: `docs/frontend-handoff/58-audit-schema.md` §D31/§D11. Run it after `prisma migrate deploy`, because it needs the `VOUCHER` category.

```sh
node scripts/ops/normalize-payment-methods-d11.cjs [--tenant <slug>]          # dry run
node scripts/ops/normalize-payment-methods-d11.cjs [--tenant <slug>] --apply
```

- Makes sure Efectivo (cash), Tarjeta (card_debit; card_credit is also accepted), Transferencia (transfer) and Vales (voucher) exist and are active. Names are matched ignoring case. Missing rows are created and inactive ones are reactivated.
- If a row has the right name but another category, it is reported as a conflict and left untouched.
- Deactivates (`isActive = false`, never deletes) «Efectivo en mostrador», «Tarjeta de débito y crédito» and «Transferencia SPEI», but only when the method that replaces them is active.
- Idempotent. Everything runs in one transaction with `--apply`.
- Offline planning test: `node --test scripts/ops/normalize-payment-methods-d11.test.cjs`.

## dedupe-brands-categories.cjs

Owner S10 (odd/tasks/audit-decisions-r2.md): merge duplicate brands and categories such as Kong/KONG, Nupec/NUPEC and Acuario/Acuarios without losing data. Brands and categories are global (they have no tenant), so duplicates are grouped across the whole database.

```sh
node scripts/ops/dedupe-brands-categories.cjs           # dry run
node scripts/ops/dedupe-brands-categories.cjs --apply
```

- Duplicates are names that match after trimming, collapsing spaces, folding case and folding accents. «ñ» is kept, so «Piña» and «Pina» stay apart. Singular/plural pairs merge only when they are in the explicit `ALIASES` list (today only Acuario/Acuarios). Other near-duplicates are listed as candidates and never merged.
- The survivor is the record with the most products, then the oldest, then the lowest id. It keeps its own name.
- Moves `products.brandId`/`categoryId` and `promotion_target_items` (BRANDS/CATEGORIES) to the survivor. Promotion targets that would collide with the survivor are dropped, and the promotion still covers the same products. Duplicates are then hard-deleted.
- With `--apply`, everything runs in one Serializable transaction. It refuses to run (`FK_UNKNOWN`) if an unexpected foreign key points at brands or categories, and it rolls back (`STILL_REFERENCED`) if a duplicate is still referenced right before it is deleted. Idempotent.
- Production: take a backup first. Applied on dev on 2026-12-06: 3 empty duplicates deleted.
- Offline tests: `node --test scripts/ops/dedupe-brands-categories.test.cjs`.

## backfill-quotation-totals.cjs

Owner S14 (odd/tasks/audit-decisions-r2.md T9): `quotations.subtotalCents` / `discountCents` / `totalCents` were never written after aad6e4dd, so they were always 0. That broke the list min/max total filter, the sort by total and the totals in global search. The app now writes them on every save from `Quotation.recomputeTotals()`, the same function the API response uses. This script fills in the rows saved before the fix.

```sh
node scripts/ops/backfill-quotation-totals.cjs           # dry run
node scripts/ops/backfill-quotation-totals.cjs --apply
```

- It computes the totals from the stored line values: unit price, quantity, per-line `discountAmountCents`, `rewardKind`, and the applied ORDER promotion's `discountAmountCents`. It never re-prices. SENT and converted quotations keep their frozen lines, and a DRAFT keeps the lines from its last save.
- Parity: the script re-implements `recomputeTotals()` in plain Node. `src/quotations/infrastructure/quotation-totals-backfill.parity.spec.ts` (Jest, part of `pnpm test`) loads the script and checks that `computeTotals` returns exactly what the entity returns, on edge cases and on 2 000 generated rows. If someone changes the entity arithmetic, that spec fails until the script is updated too.
- It only updates rows whose stored totals differ. Each update is a compare-and-set on the old values, run as raw SQL so `updatedAt` (and the list sort by it) does not change. With `--apply` it re-reads and re-plans inside one Serializable transaction and rolls back (`CONCURRENT_CHANGE`) if a row changed in the meantime. It prints a report per tenant. Idempotent.
- Order: deploy the fix first, then run `--apply`. A pre-fix app does not update the columns when lines are edited. Running the script again after the deploy repairs any row that went stale.
- Production: take a backup first. Dev dry run on 2026-12-06: 19 of 22 quotations to update (tenant centro). Not applied yet.
- Offline tests: `node --test scripts/ops/backfill-quotation-totals.test.cjs`.
