# 51 — Audit wave 1: password, users, sucursales and default roles

Source: `odd/tasks/audit-fixes-backend.md` U4 (owner decisions D1, D2, D3, D5 and D23; findings AUTH-RRHH-15, ADMIN-SISTEMA-01/02/03, ROLES-08/18/19/22, VENTAS-02/12).

**Status:** built on branch `feat/audit-fixes-backend`. **Not merged, not pushed, not deployed.** No migration. Existing databases need the ops script in §6 after the API has booted once with this release.

Code: `src/auth/password.service.ts`, `src/auth/password-reset-token.ts`, `src/auth/auth.controller.ts`, `src/auth/guards/login-rate-limit.guard.ts`, `src/admin/admin-user.service.ts`, `src/tenants/infrastructure/prisma-tenant.repository.ts`, `src/auth/authorization/domain/default-roles.ts`. Real-PostgreSQL specs: `src/auth/password.integration.spec.ts` and `src/tenants/tenant-default-roles.integration.spec.ts`.

## 1. Change your own password (D23) — new

```
POST /auth/password/change
Authorization: Bearer <access token>
{ "currentPassword": "…", "newPassword": "…" }
```

| Result                           | Body                                                                                                                                                                                   |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`                            | `{ "accessToken": "…", "refreshToken": "…" }`. These are fresh tokens for the **same session** (same sucursal). Store both. Every refresh token issued before this call stops working. |
| `400` `CURRENT_PASSWORD_INVALID` | The current password is wrong. Nothing changed. The session stays valid. Suggested copy: «La contraseña actual no es correcta».                                                        |
| `400` (validation)               | `newPassword` is shorter than 8 characters, or `currentPassword` is missing. The rule is the same as «Crear usuario»: at least 8 characters.                                           |
| `429` `OTP_RATE_LIMITED`         | More than 10 attempts in 15 minutes for this user. The `retryAfter` field holds the seconds to wait.                                                                                   |
| `401`                            | The token is invalid or the account is deactivated.                                                                                                                                    |

The response is never `401` for a wrong current password, so the usual "401 means log out" handling does not fire. Access tokens already issued stay valid until they expire (15 min).

Screen: «Mi perfil» → «Cambiar contraseña» (current, new, confirm new; the confirm check is frontend-only).

## 2. Forgot password (D23) — new

```
POST /auth/password/forgot
{ "email": "ana@ejemplo.com" }
```

- The answer is **always `202`** with this body, whether or not the address exists or is active: `{ "message": "Si el correo está registrado, te enviaremos un enlace para restablecer la contraseña." }`. Show that text as is. Do not hint whether the account exists.
- `400` only when `email` is not a valid address.
- `429` `OTP_RATE_LIMITED` (+ `Retry-After` header and `retryAfter` field): at most 10 requests per 15 min from one network address, and 5 per 15 min for one email address. Unknown addresses count the same way.
- An active account gets an email «Restablece tu contraseña de Houndfe» with the button «Elegir nueva contraseña». It links to:

```
${APP_WEB_URL}/reset-password?token=<token>
```

**Frontend action:** add a public route `/reset-password` (no session). It reads `token` from the query string and should remove it from the address bar with `history.replaceState` right away. Add «¿Olvidaste tu contraseña?» on `/login`, pointing to a page that asks for the email.

## 3. Reset password (D23) — new

```
POST /auth/password/reset
{ "token": "<from the link>", "newPassword": "…" }
```

| Result                               | Meaning                                                                                                                                                                                                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `204`                                | Password changed. Every refresh token of the account is revoked. Send the user to `/login` with «Tu contraseña se cambió. Inicia sesión.».                                                                                                                                                             |
| `400` `PASSWORD_RESET_TOKEN_INVALID` | The link is expired (30 min), already used, tampered with, for a deactivated account, or older than a later password or email change. It is one code for every case, on purpose. Suggested copy: «El enlace no es válido o ya venció. Solicita uno nuevo.» plus a link to «¿Olvidaste tu contraseña?». |
| `400` (validation)                   | `newPassword` shorter than 8, or a missing or overlong `token`. The token is **not** used up by this error, so the user can retry.                                                                                                                                                                     |
| `429` `OTP_RATE_LIMITED`             | More than 30 attempts per 15 min from one network address.                                                                                                                                                                                                                                             |

A link works only once. After a successful reset, the same link answers `PASSWORD_RESET_TOKEN_INVALID`.

## 4. Create user with an email that already exists (ADMIN-SISTEMA-01) — changed

`POST /admin/users` no longer attaches the role to the existing person.

| Before                                                       | Now                                                                                                        |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `201` with the **existing** user, and the role added to them | `409` `{ "statusCode": 409, "message": "EMAIL_ALREADY_EXISTS", "error": "Conflict" }`. Nothing is written. |

- This is the same `message` code `PATCH /admin/users/:id` already uses. Suggested copy next to the email field: «Ya existe un usuario con ese correo». Keep the panel open and keep what was typed.
- To give an **existing** person access to a sucursal, use the existing members flow: `POST /tenants/:tenantId/members`.
- New: `roleId` must be a role **of the current sucursal**. A role from another sucursal, or the global Super Admin role, answers `400` `INVALID_TENANT_ROLE_SET`. That is the same code as `PATCH /admin/users/:id`.

`DELETE /admin/users/:id` (deactivate) is now limited to members of the current sucursal (`404` otherwise). Only a super admin can deactivate a global super admin (`403` otherwise). This was needed because the Manager now has `delete:User` (§5).

## 4b. Reactivate, set a password, inactive login (ADMIN-SISTEMA-03) — changed

`PATCH /admin/users/:id` accepts two new optional fields. `name` is still required, as before.

| Field                | Rules                                                                                                                                                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `isActive` (boolean) | `true` reactivates the user and `false` deactivates it. Changing it also needs **`delete:User`** (otherwise `403`). Deactivating revokes that user's refresh token and pending login codes. An admin cannot deactivate themselves: `400` `CANNOT_DEACTIVATE_SELF`. |
| `password` (string)  | Sets a new password for the user. At least 8 characters, the same rule as «Crear usuario» (otherwise `400`). It revokes that user's refresh token and pending login codes, and is never echoed back.                                                               |

The response is the same user object as before, with `isActive` updated.

**Login of a deactivated account:** only when the password is **correct**, `POST /auth/login` now answers `401` `{ "error": "USER_INACTIVE", "message": "User account is inactive" }`. The frontend already maps this to «Tu cuenta está desactivada…». An unknown email or a wrong password stays `401` `INVALID_CREDENTIALS`, so a wrong guess learns nothing.

## 4c. Bank accounts: reactivate (ADMIN-SISTEMA-07) — changed

`PATCH /admin/payment-details/:id` accepts `isActive` (boolean). `true` reactivates a deactivated account and bumps `updatedAt`, so the bot uses it again as the newest active account. `false` deactivates it, the same as `DELETE`. Same permission as before (`update:PaymentDetail`). Show «Reactivar» on inactive rows and hide «Desactivar…» there.

## 4d. Assignable users carry the email (ADMIN-SISTEMA-09) — changed

`GET /users/assignable` items are now `{ id, name, email }`. Before, they were `{ id, name }`. Notifications can show the email and search by it. `GET /users/assignable-drivers` is unchanged.

## 5. Default roles and permissions (ADMIN-SISTEMA-02, D1, D2, D5, VENTAS-12, ROLES-18/19/22)

**A new sucursal** (`POST /tenants`) is now created **with four roles**: `Manager`, `Cashier`, `Vendedor`, `Repartidor`. «Agregar miembro» therefore lists roles right away. The roles come with `isSystem: true`, so the list shows «Sistema» and hides «Eliminar…». Their permissions stay editable.

Default grants added by owner decision (existing databases get them from §6):

| Role     | Added                                                                                                                       | Decision      |
| -------- | --------------------------------------------------------------------------------------------------------------------------- | ------------- |
| Manager  | `read:Analytics` (Resumen)                                                                                                  | D1            |
| Manager  | `create/read/update/delete:User` (Usuarios)                                                                                 | D1            |
| Manager  | `read:CashRegister`, `create/read:CashSession`, `create:CashCount`, `create:CashIn`, `create:CashOut` (abrir y operar caja) | D1            |
| Manager  | `read/create/delete/manage:Shipment` (guías)                                                                                | D1            |
| Manager  | `read/update:ReceiptEvidence` (comprobantes)                                                                                | D1            |
| Manager  | `create/read/update/delete:SaleComment`                                                                                     | D5, VENTAS-12 |
| Cashier  | `create/read:SaleComment`                                                                                                   | D5, VENTAS-12 |
| Vendedor | `create:Sale`, `update:Sale` (vender: crear borrador, agregar productos, cobrar)                                            | D2            |

- **ROLES-19:** the dead `Order` permissions (`create/read/update/delete/manage:Order`) are no longer granted, and the ops script removes them from every sucursal role. That is the subject the role editor hides. After the script runs, the Manager's counter matches what the editor shows.
- **ROLES-22:** `read:HumanDecision` / `update:HumanDecision` are **still enforced**. `update` is what resolves «reposición» and «caducidad» chatbot requests (`src/chatbot-requests/domain/resolve-permissions.ts`), and `read` gates `GET /human-decisions*`. Keep them in the editor. Their backend descriptions are unchanged, because a registry hash pin in `src/procurement` would break. Suggested label: «Solicitudes de reposición y caducidad» (not «Decisiones pendientes»).
- **ROLES-18:** role names stay as stored (`Manager`, `Cashier`, `Vendedor`, `Repartidor`). Renaming them is an owner decision (see the report). Show Spanish labels in the UI if wanted. Never gate anything on the name.
- **VENTAS-02 (not fixed here):** the Cashier still cannot delete its own drafts. `DELETE /sales/drafts/:id` requires `delete:Sale`, and that same permission cancels confirmed sales, so it was **not** granted. It needs a change in `src/sales` (gate draft deletion with `update:Sale`; ownership is already enforced). Until then, hide «Cerrar y descartar» without `delete:Sale`.
- **D3 (cost / margin):** no cost permission exists yet. Product responses carry the cost in `purchaseCost` (`mode`, `netCents`, `grossCents`, `netDecimal`, `grossDecimal`) and in each variant's `purchaseNetCostCents`. Margin and profit are computed by the frontend from those. Proposal: a new `read:ProductCost` permission (Manager by default; not Cashier or Vendedor). The backend would leave those fields out of product responses without it, and the frontend would hide Costo, Margen and Ganancia. Not built tonight. Until then, the closest gate is `create:InventoryAdjustment` or `update:Product`.

## 6. Ops — existing databases

```
node scripts/ops/grant-audit-wave1-permissions.cjs [--tenant <slug>]          # dry run (default)
node scripts/ops/grant-audit-wave1-permissions.cjs [--tenant <slug>] --apply
```

Run it after the API has booted once with this release. Roles are matched by name, ignoring case. The script:

1. Adds the §5 grants. It only adds and is idempotent.
2. Removes the `Order:*` grants from sucursal roles.
3. Marks the four factory roles `isSystem`.
4. Creates the four default roles in any sucursal that has **no** roles, such as «Audit Sucursal» and «Integration Baseline Tenant».

It never touches Super Admin.

## 7. Multi-role members (ROLES-08) — changed

A user with two roles in one sucursal has two membership rows. Each sucursal is now listed **once**, in `tenants` of `POST /auth/login` / `POST /auth/login/otp/verify` and in `memberships` of `GET /auth/me`. If those rows are the only sucursal, login goes straight in (`requiresTenantSelection: false`) and no longer shows `/select-tenant` with two identical rows. Permissions are still the sum of all the roles. The «Hola, equipo» greeting can use `user.name`, which every login response already includes.
