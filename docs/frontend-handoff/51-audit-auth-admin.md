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

`APP_WEB_URL` is required in production (boot validation). If it is unset elsewhere (dev/staging), the API logs one warning at boot and the link is relative (`/reset-password?token=…`), which a mail client cannot open. Set it in staging.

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

`DELETE /admin/users/:id` (deactivate) now has these rules, needed because the Manager has `delete:User` (§5):

- The target must be a member of the current sucursal (`404` otherwise).
- Only a super admin can deactivate a global super admin (`403`).
- Nobody can deactivate themselves: `400` `CANNOT_DEACTIVATE_SELF`, the same as PATCH.
- The account-takeover rules of §4e apply.

## 4b. Reactivate, set a password, inactive login (ADMIN-SISTEMA-03) — changed

`PATCH /admin/users/:id` accepts two new optional fields. `name` is still required, as before.

| Field                | Rules                                                                                                                                                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `isActive` (boolean) | `true` reactivates the user and `false` deactivates it. Changing it also needs **`delete:User`** (otherwise `403`). Deactivating revokes that user's refresh token and pending login codes. An admin cannot deactivate themselves: `400` `CANNOT_DEACTIVATE_SELF`. |
| `password` (string)  | Sets a new password for the user. At least 8 characters, the same rule as «Crear usuario» (otherwise `400`). It revokes that user's refresh token and pending login codes, and is never echoed back.                                                               |

The response is the same user object as before, with `isActive` updated.

**Login of a deactivated account:** only when the password is **correct**, `POST /auth/login` now answers `401` `{ "error": "USER_INACTIVE", "message": "User account is inactive" }`. The frontend already maps this to «Tu cuenta está desactivada…». An unknown email or a wrong password stays `401` `INVALID_CREDENTIALS`, so a wrong guess learns nothing.

The rules of §4e apply to `password`, `isActive`, `email`, `name` and `roleIds` on another person. On yourself, `password` and `email` are refused (§4e).

## 4c. Bank accounts: reactivate (ADMIN-SISTEMA-07) — changed

`PATCH /admin/payment-details/:id` accepts `isActive` (boolean). `true` reactivates a deactivated account and bumps `updatedAt`, so the bot uses it again as the newest active account. `false` deactivates it, the same as `DELETE`. Same permission as before (`update:PaymentDetail`). Show «Reactivar» on inactive rows and hide «Desactivar…» there.

## 4d. Assignable users carry the email (ADMIN-SISTEMA-09) — changed

`GET /users/assignable` items are now `{ id, name, email }`. Before, they were `{ id, name }`. Notifications can show the email and search by it. `GET /users/assignable-drivers` is unchanged.

## 4e. Account takeover and privilege escalation guards (security fixes D-1 and re-verification) — changed

Code: `src/auth/authorization/account-rank.ts`. Real-PostgreSQL proof: `src/admin/admin-user.security.integration.spec.ts`. **Global super admins bypass every rule below.**

### Changing another person

A tenant admin gets `403` when, on **another** person, they:

- change `password`, `email`, `isActive`, `name` or `roleIds` in `PATCH /admin/users/:id`;
- call `DELETE /admin/users/:id`;
- call `PATCH` or `DELETE /tenants/:tenantId/members/:membershipId`.

| `message`                   | When                                                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACCOUNT_MANAGED_ELSEWHERE` | The person is also a member of **another** sucursal. Accounts are global, so only a global super admin can change them. This now covers their roles here too. |
| `INSUFFICIENT_RANK`         | **Strict rank.** The person's permissions in this sucursal must be a **strict subset** of the actor's: the actor holds all of them **and** at least one more. |

**Peer Managers can no longer reset, rename, deactivate, demote or remove each other.** Only someone with strictly more permissions, or a global super admin, can. The owner can relax this later.

### Assigning a role (escalation guard; applies to yourself too)

These answer `403` `INSUFFICIENT_RANK` when the role carries any permission the actor does not hold:

- `POST /admin/users` (`roleId`);
- `PATCH /admin/users/:id` (`roleIds`), including on yourself;
- `POST` / `PATCH /tenants/:tenantId/members` (`roleId`).

Nothing is written.

### Your own account

In `PATCH /admin/users/{yourself}`:

- `password` → `400` `USE_PASSWORD_CHANGE`. Use `POST /auth/password/change`, which proves the current password.
- Changing `email` → `400` `SELF_EMAIL_CHANGE_FORBIDDEN`. Ask a super admin.
- `isActive: false` → `400` `CANNOT_DEACTIVATE_SELF`.
- `name` can still be edited. Role changes on yourself pass only the escalation guard.

### Role editor (`/admin/roles`)

- A tenant admin only sees and edits roles of their **own** sucursal. `GET`, `PATCH`, `PATCH /permissions` and `DELETE` on a global role (Super Admin) or on another sucursal's role answer `404`.
- Name uniqueness is checked inside the sucursal.
- `PATCH /admin/roles/:id/permissions`: every permission granted must be held by the actor (`403` `INSUFFICIENT_RANK`).
- Editing, renaming or deleting a role that **currently** holds a permission the actor lacks is also `403` `INSUFFICIENT_RANK`.
- System roles still cannot be deleted.

### Role editor holders, orphan accounts, member search (L9)

- **Role holders.** In `PATCH /admin/roles/:id/permissions`, removing any permission from a role answers `403` `INSUFFICIENT_RANK` if **any other** holder of that role in this sucursal is not strictly outranked by the actor. The same applies to `PATCH /admin/roles/:id` with a new `name` and to `DELETE /admin/roles/:id`. Each holder is checked against their current full permission set in the sucursal. **Adding** permissions the actor holds stays allowed.
- **Orphan accounts.** `POST /tenants/:tenantId/members` with an account that has **no membership anywhere** answers `403` `ACCOUNT_UNASSIGNED` (new code). Only a super admin can claim such an account. `POST /admin/users` never attaches existing accounts: an existing email is `409` `EMAIL_ALREADY_EXISTS` (§4).
- **Member search.** `GET /tenants/:tenantId/eligible-users`: for a tenant admin, `search` must be a **full email**, matched exactly and ignoring case. Anything else returns an empty page (`data: []`, `total: 0`). Super admins keep the searchable list. UI: «Escribe el correo completo de la persona».
- **Concurrency.** Membership `PATCH`/`DELETE` run the rank check and the write in one transaction that locks the target user's row.
- **Known limitation.** The strict rank compares permission **rows** (`action:subject`), not their effective meaning. Example: a target holding `manage:X` counts as outranking an actor with `create/read/update/delete:X`. The rule errs on the safe side (refuses). Comparing effective abilities is a later improvement.

### Suggested copy

| Code                        | Copy                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| `ACCOUNT_MANAGED_ELSEWHERE` | «Esta persona también trabaja en otra sucursal; solo un administrador general puede cambiar su cuenta.» |
| `INSUFFICIENT_RANK`         | «No puedes cambiar a alguien con los mismos o más permisos que tú, ni dar permisos que no tienes.»      |
| `USE_PASSWORD_CHANGE`       | «Cambia tu contraseña desde Mi perfil.»                                                                 |
| `ACCOUNT_UNASSIGNED`        | «Esta cuenta no pertenece a ninguna sucursal; pide a un administrador general que la asigne.»           |

## 5. Default roles and permissions (ADMIN-SISTEMA-02, D1, D2, D3, D5, VENTAS-12, ROLES-18/19/22)

**A new sucursal** (`POST /tenants`) is now created **with four roles**: `Manager`, `Cashier`, `Vendedor`, `Repartidor`. «Agregar miembro» therefore lists roles right away. The roles come with `isSystem: true`, so the list shows «Sistema» and hides «Eliminar…». Their permissions stay editable.

Wave-1 grant delta per role. This is exactly «new defaults − pre-wave-1 seed», pinned by `default-roles.spec.ts`; existing databases get it from §6:

| Role       | Added                                                                                                                                   | Why                                                                                                                                                                                                                           |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Manager    | `read:Analytics`                                                                                                                        | D1 Resumen                                                                                                                                                                                                                    |
| Manager    | `create/read/update/delete:User`                                                                                                        | D1 Usuarios                                                                                                                                                                                                                   |
| Manager    | `read:CashRegister`, `create/read:CashSession`, `create:CashCount`                                                                      | D1 abrir caja                                                                                                                                                                                                                 |
| Manager    | `create/update:CashRegister`, `read/update:CashHandover`, `create:CashVerification`, `create/read:CashClosing`, `read:CashSessionAudit` | cash supervision that production Managers already have («cortes, verificación y auditoría»)                                                                                                                                   |
| Manager    | `create:CashIn`, `create:CashOut`, `create:CashHandover`, `create/read/update/delete:DeliveryRoute`                                     | D-1 rank: the Manager must hold every permission of the roles it manages (Cashier, Repartidor), otherwise D1 «Usuarios» can't manage them. Production Managers already run routes. **Owner may revisit Manager cash in/out.** |
| Manager    | `read/create/delete/manage:Shipment`                                                                                                    | D1 guías (in the old seed, missing in production)                                                                                                                                                                             |
| Manager    | `read/update:ReceiptEvidence`                                                                                                           | D1 comprobantes                                                                                                                                                                                                               |
| Manager    | `create/read/update/delete:SaleComment`                                                                                                 | D5, VENTAS-12                                                                                                                                                                                                                 |
| Manager    | `read:ProductCost`                                                                                                                      | D3 «solo inventario o gerencia»: product cost and margins (see §5 D3 below)                                                                                                                                                   |
| Cashier    | `update:Sale`                                                                                                                           | needed to add lines and charge; production Cashiers already have it                                                                                                                                                           |
| Cashier    | `read:CashRegister`, `create/read:CashSession`, `create:CashCount`, `create:CashIn`, `create:CashOut`, `create/read:CashHandover`       | register operation; production Cashiers already have it                                                                                                                                                                       |
| Cashier    | `create/read:SaleComment`                                                                                                               | D5, VENTAS-12                                                                                                                                                                                                                 |
| Vendedor   | `create:Sale`, `update:Sale`                                                                                                            | D2                                                                                                                                                                                                                            |
| Repartidor | —                                                                                                                                       | unchanged (`read/update:DeliveryRoute`)                                                                                                                                                                                       |

Owner to decide (not granted): Manager `ShippingSupport`, the editorial product sheet (PRODUCTOS-13), procurement, quotations. Seeds never had these; production Managers got them by hand.

- **ROLES-19:** the dead `Order` permissions (`create/read/update/delete/manage:Order`) are no longer granted, and the ops script removes them from every sucursal role. That is the subject the role editor hides. After the script runs, the Manager's counter matches what the editor shows.
- **ROLES-22:** `read:HumanDecision` / `update:HumanDecision` are **still enforced**. `update` is what resolves «reposición» and «caducidad» chatbot requests (`src/chatbot-requests/domain/resolve-permissions.ts`), and `read` gates `GET /human-decisions*`. Keep them in the editor. Their backend descriptions are unchanged, because a registry hash pin in `src/procurement` would break. Suggested label: «Solicitudes de reposición y caducidad» (not «Decisiones pendientes»).
- **ROLES-18:** role names stay as stored (`Manager`, `Cashier`, `Vendedor`, `Repartidor`). Renaming them is an owner decision (see the report). Show Spanish labels in the UI if wanted. Never gate anything on the name.
- **VENTAS-02 (not fixed here):** the Cashier still cannot delete its own drafts. `DELETE /sales/drafts/:id` requires `delete:Sale`, and that same permission cancels confirmed sales, so it was **not** granted. It needs a change in `src/sales` (gate draft deletion with `update:Sale`; ownership is already enforced). Until then, hide «Cerrar y descartar» without `delete:Sale`.
- **D3 (cost / margin) — built (W3b2b).** New permission **`read:ProductCost`** (subject `ProductCost`, action `read`; backend description «View product purchase cost and margins»). Default grant: **Manager only** (new sucursales, `prisma/seed.ts`, and the §6 ops delta for existing databases). Cashier, Vendedor and Repartidor do not get it; the Manager stays a strict superset of them. No inventory role exists among the defaults: give it by hand in the role editor to whoever does inventory/purchasing («solo inventario o gerencia»). `manage:Product` does **not** imply it (separate subject); Super Admin (`manage:all`) does. Without it, every `/products` response drops the cost and margin keys — contract in `50-audit-productos.md` §11. Role editor: list it under Productos, suggested label «Ver costo y margen». **Rollout:** run the §6 script right after deploying, otherwise existing Managers stop seeing cost until it runs.

## 6. Ops — existing databases

```
node scripts/ops/grant-audit-wave1-permissions.cjs [--tenant <slug>]          # dry run (default)
node scripts/ops/grant-audit-wave1-permissions.cjs [--tenant <slug>] --apply
```

Run it after the API has booted once with this release. Roles are matched by name, ignoring case. The script:

1. Adds the §5 grants (including D3 `read:ProductCost` to the Manager). It only adds and is idempotent.
2. Removes the `Order:*` grants from sucursal roles.
3. Marks the four factory roles `isSystem`.
4. Creates the four default roles in any sucursal that has **no** roles, such as «Audit Sucursal» and «Integration Baseline Tenant».

It never touches Super Admin.

## 7. Multi-role members (ROLES-08) — changed

A user with two roles in one sucursal has two membership rows. Each sucursal is now listed **once**, in `tenants` of `POST /auth/login` / `POST /auth/login/otp/verify` and in `memberships` of `GET /auth/me`. If those rows are the only sucursal, login goes straight in (`requiresTenantSelection: false`) and no longer shows `/select-tenant` with two identical rows. Permissions are still the sum of all the roles. The «Hola, equipo» greeting can use `user.name`, which every login response already includes.

## 8. Branch members with several roles (D6, ADMIN-SISTEMA-16) — changed

Owner decision D6: «¿Un miembro de sucursal puede tener varios roles?» → «Sí, igual que en Usuarios.»

Code: `src/tenants/tenants-membership.service.ts`, `src/tenants/dto/membership-roles.ts`. Real-PostgreSQL proof: `src/admin/admin-user.security.integration.spec.ts` (D6 test). **No migration:** the database already allows one membership row per role (`@@unique([userId, tenantId, roleId])`), the same rows «Usuarios» writes.

The routes are the ones the members screen already calls (`/admin/tenants/:tenantId/members`; earlier sections write them as `/tenants/:tenantId/members`).

### Request

`POST /admin/tenants/:tenantId/members` and `PATCH /admin/tenants/:tenantId/members/:membershipId` accept:

| Field     | Rules                                                                                    |
| --------- | ---------------------------------------------------------------------------------------- |
| `roleIds` | **New, preferred.** Array of 1..n unique UUIDs. Every role must belong to this sucursal. |
| `roleId`  | **Kept for compatibility** (deprecated). One UUID; same as `roleIds: [roleId]`.          |

Send exactly one of the two. Both, neither, an empty array or duplicates → `400` (validation, or `INVALID_TENANT_ROLE_SET`, the code `PATCH /admin/users/:id` uses).

- **POST** creates the member with all those roles. A person who is **already** a member of this sucursal now answers `409` `TENANT_MEMBERSHIP_EXISTS` (before, POST could add a second role row without the rank check). To change roles use PATCH.
- **PATCH** **replaces** the whole role set of the person in this sucursal (roles not listed are removed, new ones added) in one transaction. Any membership id of the person works.
- **DELETE** removes the person from the sucursal: **every** role row there. Other sucursales are untouched.

Every rule of §4e applies to **each** role, unchanged: roles of another sucursal or the global Super Admin role → `400` `ROLE_TENANT_MISMATCH`; any role with a permission the actor lacks → `403` `INSUFFICIENT_RANK`; PATCH/DELETE on someone not strictly outranked → `403` `INSUFFICIENT_RANK`, or someone who also works elsewhere → `403` `ACCOUNT_MANAGED_ELSEWHERE`; POST of an account with no membership anywhere → `403` `ACCOUNT_UNASSIGNED`. POST, PATCH and DELETE all run under the target user's row lock. On any error nothing is written.

### Response

POST and PATCH return the member; `GET /admin/tenants/:tenantId/members` returns `{ data: [...] }` with **one entry per person** (before: one per role row), newest member first:

```json
{
  "id": "…membership id…",
  "userId": "…",
  "tenantId": "…",
  "roleId": "…first role…",
  "createdAt": "…",
  "role": { "id": "…", "name": "Cashier" },
  "roles": [
    { "id": "…", "name": "Cashier" },
    { "id": "…", "name": "Repartidor" }
  ],
  "user": { "id": "…", "email": "…", "name": "…", "isActive": true }
}
```

- `roles` is new: every role of the person here, oldest first (ties by name). Show these in the table and preselect them in «Editar roles» (multi-select, like «Usuarios → Editar»).
- `role`, `roleId`, `id` and `createdAt` are kept for compatibility and describe the **first** entry of `roles`.
- `user` is only in the list (as before).
- **Use the `id` from the latest response.** PATCH keeps the id when possible, but removing the role of that row can retire it; a stale id answers `404` `TENANT_MEMBERSHIP_NOT_FOUND`. Refetching the list after each change is enough.

Login, `/auth/me` and the sucursal picker still show each sucursal once (§7).

Frontend action: «Editar rol del miembro» becomes «Editar roles» with a multi-select sending `roleIds`; «Agregar miembro» can send `roleIds` too. The delete confirmation can name the person with `user.name` (ADMIN-SISTEMA-16, second half).

## 9. Refresh returns current permissions (SMOKE-02) — changed

`POST /auth/refresh` (body `{ "refreshToken": "…" }`) now also returns, **additively**, the caller's current permissions for the sucursal in the token — read fresh from the database on every refresh — plus the user:

```json
{
  "accessToken": "…",
  "refreshToken": "…",
  "user": {
    "id": "…",
    "email": "…",
    "name": "…",
    "isActive": true,
    "createdAt": "…"
  },
  "permissions": [
    { "action": "read", "subject": "Product" },
    { "action": "read", "subject": "ProductCost" }
  ],
  "permissionCodes": ["read:Product", "read:ProductCost"]
}
```

- `permissions` / `permissionCodes` have exactly the shape and order of `GET /auth/me/permissions` (sorted by action, then subject). Global Super Admin (no sucursal) → `["manage:all"]`.
- A permission granted to (or removed from) the user's role after login now shows up on the next refresh — no re-login needed. Frontend action: on every successful refresh, replace the stored `permissionCodes` (and `user`) with the response values, then re-evaluate guards / menus.
- Unchanged: token lifetimes, rotation (the old refresh token stops working), and the `401` for an invalid / revoked refresh token or a deactivated user.
- Membership removed from the token's sucursal: refresh **still succeeds** (as before; it does not re-check membership) but returns `permissions: []` and `permissionCodes: []`. Every guarded endpoint already answers `403` for that sucursal, so treat an empty list as "no access here" and send the user to the sucursal picker / login.
