# 34 — POS orders («Pasar a pedido»), slice 1: provider status, colonias, origin fields

Contract: `docs/proposals/pos-orders-shipping-contract.md` v1 (§10.1, §10.2, §10.7, §11.2, §11.6). Commits `504246b6` (feature), `6257d4cb` (production read guard). All changes are additive: no existing route or field changed shape.

## 1. `GET /shipping/providers[?withBalance=true]` — `read:Shipment`

Never quotes. Without `withBalance`, no provider is called.

```json
{
  "providers": [
    {
      "provider": "SKYDROPX",
      "status": "connected",
      "environment": "staging",
      "capabilities": { "quote": true, "label": true, "track": true, "cancel": true, "pickup": true, "insurance": true, "webhooks": true },
      "webhookConfigured": false,
      "balance": { "amountCents": 100000, "currency": "MXN" },
      "balanceError": null
    },
    {
      "provider": "ENVIOS_PERROS",
      "status": "not_configured",
      "environment": null,
      "capabilities": { "quote": true, "label": true, "track": true, "cancel": true, "pickup": true, "insurance": true, "webhooks": false },
      "webhookConfigured": false,
      "balance": null,
      "balanceError": null
    }
  ],
  "warnings": ["ORIGIN_CONTACT_EMAIL_MISSING"]
}
```

- `status`: `connected` (credentials present; not probed) | `not_configured`.
- `environment`: `staging` | `production` | `custom` | `null`. Skydropx: `sb-pro.skydropx.com` → staging; `api-pro.skydropx.com`, `pro.skydropx.com` → production. Envíos Perros: `staging-app.enviosperros.com` → staging; `app.enviosperros.com` → production. Any other host → custom (treated as production by the guards).
- `withBalance=true` (also `1`): asks each connected provider, 5 s timeout. Failure → `balance: null` + `balanceError` code (e.g. `PROVIDER_TIMEOUT`, `PROVIDER_AUTH_FAILED`, `PROVIDER_ERROR`, `PRODUCTION_BLOCKED_IN_NON_PRODUCTION`).
- `warnings` (top level):
  - `ORIGIN_CONTACT_EMAIL_MISSING`: the tenant origin has no `contactEmail` (needed on labels, owner Q3). Show it in shipping settings.
  - `PRODUCTION_PROVIDER_IN_NON_PRODUCTION`: a connected provider points at a production account in a non-production backend (dev). Its balance/locations are not called unless `SHIPPING_ALLOW_PRODUCTION_READS=true` (owner-authorized only).

## 2. `GET /shipping/locations?zipCode=44630` — `read:Shipment`

Colonias as Envíos Perros spells them (its labels need the exact Sepomex text).

```json
{ "zipCode": "44630", "state": "Jalisco", "municipality": "Guadalajara", "neighborhoods": ["Providencia 1a Secc", "Providencia 2a Secc"], "source": "ENVIOS_PERROS" }
```

| HTTP | `code` | When |
|---|---|---|
| 400 | `ZIP_CODE_INVALID` | not exactly 5 digits |
| 503 | `LOCATIONS_UNAVAILABLE` | Envíos Perros not connected or failing; `details.reason: "PRODUCTION_BLOCKED_IN_NON_PRODUCTION"` when blocked by the guard |
| 200 | — | unknown CP → `neighborhoods: []` |

## 3. Shipping origin fields — `/tenants/:tenantId/shipping-origin`

`GET` returns six new keys (null when unset); `PUT` accepts them, all optional:

| Field | Validation |
|---|---|
| `contactName` | ≤ 120 chars |
| `contactEmail` | email, ≤ 254 |
| `rfc` | 12–13 uppercase letters/digits (Ñ, & allowed); lowercase is rejected |
| `defaultSatProductCode` | exactly 8 digits (SAT product/service key) |
| `defaultSatUnitCode` | 1–3 uppercase letters/digits (SAT unit key, e.g. `H87`) |
| `defaultSkydropxPackageType` | 1–10 uppercase letters/digits (Skydropx packaging code, e.g. `4G`) |

Omitting a key keeps the stored value; `null` or blank clears it (an older screen never erases them). Invalid → standard 400 validation error.

## 4. Permissions

New, seeded on boot: `read:Shipment`, `create:Shipment`, `delete:Shipment`, `manage:Shipment`, `update:ShippingCharge`. Default grants in a fresh seed: Manager all five; Cashier `read` + `create:Shipment`. **Existing tenants**: assign them to the roles from Admin → Roles; until then Manager/Cashier get 403 on the new routes.

## 5. Not yet

Quote, selection, orders, labels, tracking, cancel and pickup arrive in slices 2–6. Provider response shapes are built from the public docs; first live checks happen against Skydropx sandbox / Envíos Perros staging once their env is set.
