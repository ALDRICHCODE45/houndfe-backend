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
