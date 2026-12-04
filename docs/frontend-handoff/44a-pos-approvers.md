# 44a — POS approver list (S8)

Source: frontend request (`odd/tasks/pos-manager-approval.md`, S8 / L11). This will be merged into handoff 44 (§3/§4, "UI flow" step 2: the approver selector).

## `GET /pos-settings/approvers` — `update:Sale`

Lists the people who can approve a manual price or discount **in the caller's branch** (the JWT tenant; there is no tenant in the path). The permission is `update:Sale`, the same one the price and discount routes use, so any cashier who can get `APPROVAL_REQUIRED` can load the selector.

Response `200`, header `Cache-Control: no-store`:

```json
[
  { "id": "0b7c…", "name": "Ana Admin", "hasPin": false, "lockedUntil": null },
  {
    "id": "4b1f…",
    "name": "Beto Gerente",
    "hasPin": true,
    "lockedUntil": "2026-12-05T16:45:00.000Z"
  },
  {
    "id": "9e2a…",
    "name": "Mario Gerente",
    "hasPin": true,
    "lockedUntil": null
  }
]
```

| Field         | Meaning                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------- |
| `id`          | send it as `approval.approverUserId`                                                              |
| `name`        | the user's name                                                                                   |
| `hasPin`      | `false` → that person never set a PIN; choosing them returns `422 APPROVAL_PIN_NOT_SET`           |
| `lockedUntil` | ISO date while their PIN is locked (choosing them returns `422 APPROVAL_PIN_LOCKED`), else `null` |

- Sorted by `name` (case- and accent-insensitive, Spanish collation), then by `id`.
- An empty array `[]` means nobody in this branch can approve.
- Nothing else is returned: no PIN, no hash, no failed-attempt count, no `pinSetAt`.
- The list can change at any time (roles edited, a PIN locked or unlocked). Load it when you open the approval prompt and don't cache it. A user might lose the permission between loading the list and sending: you then get `422 APPROVAL_NOT_ALLOWED` as before.

### Who is listed

Exactly the users the approval check on the price routes accepts (§4 `APPROVAL_NOT_ALLOWED`), so the list and the check always agree:

1. An **active** user with a membership in the caller's branch, **and**
2. holding `validate:PriceOverride` there through any of their roles in that branch. A role with `manage:all` counts (so the default Super Admin role, which has `manage:all`, is listed when assigned in that branch).

Not listed: inactive users, members without the permission (for example cashiers), and approvers of **other** branches (even when they also have a membership here without the permission).

**Super admins:** the platform super-admin flag on its own **does not** make someone an approver, either in this list or in the approval check. Only their roles in the branch count. A super admin calling the route without a branch in the token gets `200 []`.

The caller may appear in the list (self-approval works only when they hold `validate:PriceOverride`, and they still type their own PIN, see §4).

### Errors

| Case                                           | Status | Body     |
| ---------------------------------------------- | ------ | -------- |
| caller lacks `update:Sale` (even an approver)  | 403    | standard |
| no branch in the token (and not a super admin) | 401    | standard |
| not authenticated                              | 401    | standard |
