# 57 — Audit fixes: «Nueva zona» never replaces (ENVIOS-04)

Source: `odd/audit-input/findings/envios.md` (ENVIOS-04) and frontend addendum item 6 in `odd/tasks/audit-fixes-backend.md` (L3): «409 on creating a delivery zone whose zip exists (FE now confirms before replacing)».

**Status:** built on branch `feat/audit-fixes-backend`. **Not committed, not pushed, not deployed.** No migration. Code: `src/delivery-zones/**`.

## 1. `POST /delivery-zones` (new): create only

- Permission: `manage:DeliveryZone` (the same as `PUT`). Without it: `403`.
- Body: the `PUT /delivery-zones/:zipCode` body plus `zipCode` (exactly 5 digits).

```json
{
  "zipCode": "06700",
  "type": "SURCHARGE",
  "surchargeCents": 4500,
  "etaDays": 2,
  "state": "Ciudad de México",
  "municipality": "Cuauhtémoc",
  "neighborhood": "Roma Norte"
}
```

- `201`: the same body as the `PUT` response (`DeliveryZoneResponse`).
- If the zip code already has an **active** zone, the response is `409` and nothing changes. The existing zone keeps its data and its «Guardada por».

```json
{
  "statusCode": 409,
  "code": "DELIVERY_ZONE_ALREADY_EXISTS",
  "message": "This postal code already has a delivery zone; edit it instead"
}
```

- A **deactivated** zone (after `DELETE`) does not block. `POST` reactivates it with the new data, like `PUT` does.
- Other errors work as they do for `PUT`:
  - an inconsistent shape: `400 INVALID_DELIVERY_ZONE`;
  - a bad or missing `zipCode`, or unknown keys: `400` (validation envelope);
  - an open validation for the zip: `409 DELIVERY_ZONE_VALIDATION_PENDING` with `validationId`. This check runs before the already-exists check.
- The check runs under the same per-zip lock as `PUT`, so two concurrent creates cannot both succeed.
- Zones are per branch: the same zip in another branch does not conflict.

## 2. `PUT /delivery-zones/:zipCode` (unchanged): explicit replace

`PUT` still creates or overwrites, then activates. Use it for «Editar» and after the user confirms «Reemplazar».

## 3. Suggested UI flow

1. «Nueva zona» → `POST /delivery-zones`.
2. On `409 DELIVERY_ZONE_ALREADY_EXISTS`, tell the user «Este CP ya tiene zona». Offer «Editar» (`GET /delivery-zones/:zipCode` → form → `PUT`), or «Reemplazar» after a confirmation (`PUT` with the new data).
