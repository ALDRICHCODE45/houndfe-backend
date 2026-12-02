# 37 — POS orders («Pasar a pedido»), slice 4: carrier labels (buy, reconcile, PDFs)

Contract: `docs/proposals/pos-orders-shipping-contract.md` v1 (§4.1–§4.4, §10.3–§10.5, §11.1 Q4, §11.2, §11.3, §11.6). Previous slice: [36-pos-orders-slice3-charge.md](36-pos-orders-slice3-charge.md). Everything is additive: counter sales, own route, store pickup and the bot are unchanged.

**Nothing in this slice has been called live against a provider.** Both adapters are built from the public docs (Envíos Perros v3 `createlabelv3` / `downloadlabelv3` / `downloadinsurancepolicyv3`; Skydropx OpenAPI `sb-pro.skydropx.com/es-MX/api-docs.json`, read 2026-12-02) and tested with fakes / mocked HTTP only, because a label spends money. §9 lists what must be confirmed on the first staging/sandbox purchase.

After this slice the sale `deliveryStatus` stays `PENDING` after a purchase: tracking (→ `SHIPPED` / `DELIVERED`) is slice 5. Cancel and pickup request are slice 6.

## 1. Flow

1. Order charged (slice 3) with a CARRIER selection.
2. Collect the whole balance (`openDebtCents` must be 0, owner D2).
3. `POST /sales/:id/shipments` with an `Idempotency-Key` → `201` (bought) or `202` (`PURCHASE_UNKNOWN`).
4. Print: `GET /shipments/:id/label` (PDF, needs the JWT; fetch as a blob).
5. Uncertain purchase → a manager reconciles: `POST /shipments/:id/reconcile`.

Use `order.actions` (§6) to decide which buttons to show; it already combines state and permissions.

## 2. `POST /sales/:id/shipments` — `create:Shipment`, header `Idempotency-Key` required

```json
{
  "labelFormat": "thermal_4x6",
  "cartaPorte": {
    "satProductCode": "10121800",
    "satUnitCode": "H87",
    "packageType": "4G"
  },
  "insurance": {
    "commodityId": 1669,
    "commodityDescription": "Alimento para perro",
    "beneficiary": "sender",
    "condition": "new",
    "nationality": "Mexicana"
  },
  "pickup": { "date": "2026-12-03" },
  "acceptCostCents": null
}
```

- `labelFormat` (required): `thermal_4x6` (thermal 4×6 in) or `letter` (carta). Per purchase (Q9); remember the last choice per branch locally.
- `cartaPorte` (optional): overrides the shipping-origin defaults (`defaultSatProductCode`, `defaultSatUnitCode`, `defaultSkydropxPackageType`) field by field. Codes are never guessed: when the provider needs one that is missing in both → `422 CARTA_PORTE_REQUIRED { missing }`. Envíos Perros: all optional (sent when present). Skydropx: `satProductCode` (sent as `consignment_note`) and `packageType` (`package_type`) required. Shapes: `satProductCode` 8 digits, `satUnitCode` 1–3 `A–Z0–9`, `packageType` 1–10 `A–Z0–9`.
- `insurance` (§11.3): **only provider data**. Whether the order is insured, and its declared value, come from the selection (`PUT /sales/:id/shipping-selection { insurance: { enabled: true, … } }`) and its quote; the body cannot change them. When the order is insured: `commodityId` + `commodityDescription` (exact values of `GET /shipping/insurance/commodities`) and `beneficiary` (`sender` | `recipient`) are required (`422 INSURANCE_DETAILS_REQUIRED { missing }`); `condition` defaults to `new`; `nationality` optional. The beneficiary needs a real RFC: `sender` → the shipping origin `rfc`; `recipient` → the customer `rfc` (`422 INSURANCE_RFC_REQUIRED { beneficiary }`). When the order is not insured the `insurance` body is ignored.
- `pickup`: see §2.3.
- `acceptCostCents`: see §2.2.
- Contact (owner Q3, §11.2): sender email = shipping origin `contactEmail` (required: `422 CONTACT_EMAIL_REQUIRED { party: "sender" }`); recipient email = the customer email, else the store email. Recipient name/phone/address come from the order (the address copied at charge time; phone = address carrier phone, else customer phone).

### 2.1 Responses

`201` — bought (`status: "PURCHASED"`). `202` — **uncertain** (`status: "PURCHASE_UNKNOWN"`), same body. Body = the shipment (§5).

**PURCHASE_UNKNOWN UX (§10.5):** show «No pudimos confirmar si la guía se generó. No la vuelvas a generar: la estamos verificando.» Do **not** retry automatically and do not offer «comprar guía» again: the order is blocked (`409 SHIPMENT_ALREADY_ACTIVE`) until a manager reconciles it (§4). The same request with the same key returns the stored shipment (`202` while uncertain, `201` once purchased) and never calls the provider again.

### 2.2 Price check (owner Q4)

Right before buying, the backend re-quotes the selected option with the same provider. Compared amount = shipping cost (+ insurance when the order is insured), quoted vs current:

- Current **higher** → `409 SHIPPING_COST_CHANGED { quotedCostCents, currentCostCents }`, nothing bought. Show both and, if the cashier confirms, resend **the same body with `acceptCostCents: currentCostCents`** and a **new** `Idempotency-Key` (the body changed). Any other `acceptCostCents` value → the same `409` again.
- Current equal or **lower** → buys without asking.
- The customer charge never changes (the store absorbs the difference); the shipment records `quotedCostCents` and the real `costCents`.
- The service is no longer offered → `409 SHIPPING_OPTION_UNAVAILABLE`. **Open gap:** the quote/selection routes only work on drafts, so a confirmed order cannot pick another option in v1; the backend will propose a route if this happens in practice (reported to the backend session).

### 2.3 Pickup required at purchase

Options with `pickup.requiredAtPurchase: true` (Envíos Perros PaqueteExpress / TresGuerras «Económica con Recolección») → `422 PICKUP_REQUIRED_AT_PURCHASE { earliestDate, latestDate, windows, supportedAtPurchase: false }`. Envíos Perros `POST /v3/labels` has **no pickup field** (the docs say to buy the label directly with that service), so this slice cannot buy those services: choose another option before charging the order. The `pickup` body is validated (`date` YYYY-MM-DD) but no provider takes it in the label call today. Skydropx options never require it.

### 2.4 Never buy twice (§4.3)

- Same key + same body → the stored result (no provider call). Same key + different body → `409 IDEMPOTENCY_KEY_CONFLICT`. Same key while the first request is still running → `409 IDEMPOTENCY_KEY_IN_FLIGHT`.
- One active shipment per sale (anything but `CANCELLED` / `FAILED`, so `PURCHASING` and `PURCHASE_UNKNOWN` count) → `409 SHIPMENT_ALREADY_ACTIVE { shipmentId, status }`. Two simultaneous purchases of the same order make exactly one provider call.
- The shipment row is saved as `PURCHASING` before the provider is called. Definite provider rejection → the shipment becomes `FAILED` (kept for history, with `failure`) and the order may buy again (same key allowed). Timeout / 5xx / network → `PURCHASE_UNKNOWN` (`202`).
- Skydropx: every purchase is also sent with `unique_shipment: true` (provider-side replay for the same rate).

### 2.5 Purchase guard (§11.6, S10)

Outside production (`NODE_ENV` ≠ `production`), buying with a provider whose base URL is its **production** host (or any non-sandbox host) is refused with `403 PRODUCTION_PURCHASE_BLOCKED { provider, environment }` — before any row is written and before any provider call — unless the server sets `SHIPPING_ALLOW_PRODUCTION_PURCHASES=true` (owner authorization only). Dev uses Skydropx `https://sb-pro.skydropx.com` and Envíos Perros `https://staging-app.enviosperros.com/api`. In production nothing changes. Show it as «Este ambiente no puede comprar guías reales».

## 3. Label and policy PDFs — `read:Shipment`

- `GET /shipments/:id/label[?format=thermal_4x6|letter]` → `application/pdf` (`Content-Disposition: inline; filename="guia-<tracking>-<format>.pdf"`, `Cache-Control: private, no-store`). Default format = the one bought. After the purchase the backend downloads the PDF and stores it privately; if that download failed, the purchase still succeeded (`labelAvailable: false`) and this route retries the provider and stores it.
- **Label format finding (L6, verified in the docs):** Skydropx chooses the format **per shipment at creation** (`POST /api/v1/shipments` → `shipment.printing_format`: `standard` | `thermal`); `PATCH /api/v1/settings/printing_formats` is only the account default and is **never** called by the backend. A Skydropx label is a single `label_url`, so it can only be reprinted in the format it was bought in: another `format` → `422 LABEL_FORMAT_NOT_SUPPORTED { provider: "SKYDROPX", supported: ["<bought format>"] }`. Envíos Perros downloads any size of a bought label (`GET /v3/labels/{tn}/download?documentSize=thermal|letter`), so the other format is fetched on demand (not stored). `GET /shipping/providers` now returns, per provider, `labelFormats: { purchase: ["thermal_4x6","letter"], reprint: "any" | "purchased_only" }` (Envíos Perros `any`, Skydropx `purchased_only`), next to `capabilities`.
- `GET /shipments/:id/insurance-policy` → the policy PDF (Envíos Perros `GET /v3/insurance/{tn}/policy`; stored after the purchase when a policy number exists). Skydropx: none in v1 (insurance not available there).
- Errors: `404 SHIPMENT_NOT_FOUND` (also another tenant, non-UUID id), `404 LABEL_NOT_AVAILABLE` (not bought — `PURCHASING`, `PURCHASE_UNKNOWN`, `FAILED`, `CANCELLED` — or the provider has no document yet), `404 POLICY_NOT_AVAILABLE`, `422 LABEL_FORMAT_NOT_SUPPORTED`, `502 PROVIDER_ERROR` (provider download failed; retry), `503 PROVIDER_NOT_CONNECTED`.

## 4. `POST /shipments/:id/reconcile` — `manage:Shipment`

For a `PURCHASE_UNKNOWN` shipment (or a `PURCHASING` one older than 10 minutes: a request that died mid-purchase).

- `{}` → ask the provider. Skydropx: by its shipment id when the uncertain answer included one (`GET /api/v1/shipments/{id}`); found with tracking → `PURCHASED` (`reconciliation.resolution: "provider_found"`); failed → `FAILED` (`provider_absent`). Envíos Perros has **no label listing** in v3, and Skydropx cannot search by our reference: when the provider cannot tell → `409 RECONCILE_RESOLUTION_REQUIRED { provider }` → show the manual choice. **Reconcile never buys.**
- Manual (check the provider panel first): `{ "resolution": "purchased", "trackingNumber": "0010000000112720015435", "reason": "Visto en el panel" }` → `PURCHASED` (then the label can be downloaded); `{ "resolution": "not_purchased", "reason": "No aparece en el panel" }` → `FAILED` (the order may buy again). `reason` 3–200 chars (`422 RECONCILE_REASON_REQUIRED`); `trackingNumber` 3–64 letters/digits/dashes (`422 TRACKING_NUMBER_REQUIRED`). Audited: `reconciliation { resolution, reason, userId, at }`.
- `200` → the shipment (all events). Errors: `404 SHIPMENT_NOT_FOUND`, `409 SHIPMENT_NOT_UNKNOWN { status }`, `409 RECONCILE_RESOLUTION_REQUIRED`.

## 5. Shipment body (`GET /shipments/:id`, `GET /sales/:id/shipments`, `order.shipments`)

```json
{
  "id": "…",
  "saleId": "…",
  "provider": "ENVIOS_PERROS",
  "carrier": "Estafeta",
  "service": "Económica",
  "trackingNumber": "0010000000112720015435",
  "trackingUrl": null,
  "status": "PURCHASED",
  "labelFormat": "thermal_4x6",
  "labelAvailable": true,
  "quotedCostCents": 17500,
  "costCents": 15000,
  "insurance": {
    "declaredValueCents": 150000,
    "costCents": 2500,
    "policyNumber": "POL-123456",
    "policyAvailable": true
  },
  "pickup": null,
  "refund": null,
  "failure": null,
  "reconciliation": null,
  "lastEvent": {
    "status": "PURCHASED",
    "description": "Guía generada",
    "occurredAt": "…"
  },
  "labelUrl": "/shipments/…/label",
  "insurancePolicyUrl": "/shipments/…/insurance-policy",
  "events": [
    {
      "status": "PURCHASED",
      "description": "Guía generada",
      "location": null,
      "occurredAt": "…",
      "source": "SYSTEM"
    }
  ],
  "purchasedAt": "…",
  "createdAt": "…",
  "updatedAt": "…"
}
```

- `status`: `PURCHASING`, `PURCHASED`, `PURCHASE_UNKNOWN`, `FAILED` in this slice (`PICKUP_REQUESTED`, `IN_TRANSIT`, `OUT_FOR_DELIVERY`, `DELIVERED`, `EXCEPTION`, `RETURNED`, `CANCEL_REQUESTED`, `CANCELLED` arrive with slices 5–6).
- `quotedCostCents` = option cost at quote time (+ insurance when insured); `costCents` = real shipping cost charged by the provider (insurance apart, in `insurance.costCents`). `null` when unknown (e.g. manual reconcile).
- `labelUrl` / `insurancePolicyUrl`: backend-relative, need the JWT; `null` when there is nothing to download.
- `failure { code, message }` on `FAILED`: the provider code (`PROVIDER_VALIDATION`, `PROVIDER_INSUFFICIENT_BALANCE`, …, or `RECONCILED_NOT_PURCHASED`) and the provider text (Spanish from Envíos Perros), `null` message when none.
- `events`: newest first; `source` `SYSTEM` (this backend), `POLL` / `WEBHOOK` from slice 5. Capped at 50 in `GET /sales/:id/shipments` and `order.shipments`; all in `GET /shipments/:id`.
- `GET /sales/:id/shipments` → `{ "shipments": [ … ] }`, newest first, failed/cancelled included (`404 SALE_NOT_FOUND`).

## 6. Sale reads

- `GET /sales/:id` → `order.shipments` (CARRIER orders): every shipment, newest first (§5 body). Draft reads keep `[]`.
- `GET /sales` row → `order.shipment`: the current (newest) shipment `{ id, status, provider, carrier, trackingNumber, lastEvent }`, `null` when none.
- `GET /sales?shipmentStatus=` (CARRIER orders; repeatable / CSV, OR-ed): `NONE` (no active shipment: none, or only cancelled/failed ones), `PURCHASING`, `PURCHASE_UNKNOWN`, `ACTIVE` (`PURCHASED`, `PICKUP_REQUESTED`, `IN_TRANSIT`, `OUT_FOR_DELIVERY`, `EXCEPTION`, `RETURNED`, `CANCEL_REQUESTED`), `DELIVERED`, `CANCELLED` (has a cancelled shipment and none active; also matches `NONE`). Unknown values → `400`.
- `order.actions` (detail and rows), CARRIER and `CONFIRMED` only:
  - `buy_label` — no active shipment, `openDebtCents = 0`, caller has `create:Shipment`.
  - `reprint_label` — active shipment with a label (`PURCHASED` … `RETURNED`), `read:Shipment`.
  - `reconcile` — `PURCHASE_UNKNOWN` (or `PURCHASING` older than 10 min), `manage:Shipment`.
  - `handover` / `collect_balance` unchanged (`update:Sale`). Note: `buy_label` no longer requires `update:Sale`.

## 7. Errors of the slice-4 routes

Envelope `{ statusCode, error, code, message, details? }` (`error` = `code`). Malformed bodies are the standard `400` validation error. The permission guard answers `403` with `error: "INSUFFICIENT_PERMISSIONS"` (no `code`).

| Route                                           | HTTP      | `code`                                                   | `details`                                                                                                                       |
| ----------------------------------------------- | --------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `POST /sales/:id/shipments`                     | 400       | `IDEMPOTENCY_KEY_REQUIRED`                               | —                                                                                                                               |
| 〃                                              | 404       | `SALE_NOT_FOUND`                                         | — (also another tenant, non-UUID)                                                                                               |
| 〃                                              | 409       | `IDEMPOTENCY_KEY_CONFLICT` / `IDEMPOTENCY_KEY_IN_FLIGHT` | —                                                                                                                               |
| 〃                                              | 409       | `SALE_NOT_CONFIRMED`                                     | `{ status }`                                                                                                                    |
| 〃                                              | 422       | `ORDER_NOT_CARRIER`                                      | `{ deliveryMethod }`                                                                                                            |
| 〃                                              | 422       | `ORDER_BALANCE_DUE`                                      | `{ openDebtCents }`                                                                                                             |
| 〃                                              | 409       | `SHIPMENT_ALREADY_ACTIVE`                                | `{ shipmentId, status }`                                                                                                        |
| 〃                                              | 422       | `SHIPPING_SELECTION_REQUIRED`                            | — (no carrier option selected)                                                                                                  |
| 〃                                              | 503       | `PROVIDER_NOT_CONNECTED`                                 | `{ provider }`                                                                                                                  |
| 〃                                              | 403       | `PRODUCTION_PURCHASE_BLOCKED`                            | `{ provider, environment }`                                                                                                     |
| 〃                                              | 422       | `LABEL_FORMAT_NOT_SUPPORTED`                             | `{ provider, supported }`                                                                                                       |
| 〃                                              | 422       | `SHIPPING_ORIGIN_NOT_CONFIGURED`                         | —                                                                                                                               |
| 〃                                              | 422       | `CONTACT_EMAIL_REQUIRED`                                 | `{ party: "sender" }` (the recipient falls back to the store email)                                                             |
| 〃                                              | 422       | `CARTA_PORTE_REQUIRED`                                   | `{ missing: ["satProductCode" \| "satUnitCode" \| "packageType"] }`                                                             |
| 〃                                              | 422       | `INSURANCE_NOT_AVAILABLE`                                | `{ provider }`                                                                                                                  |
| 〃                                              | 422       | `INSURANCE_DETAILS_REQUIRED`                             | `{ missing: ["commodityId" \| "commodityDescription" \| "beneficiary"] }` (**new**, not in the contract table)                  |
| 〃                                              | 422       | `INSURANCE_RFC_REQUIRED`                                 | `{ beneficiary }` (+ `shipmentId` when the provider refused it)                                                                 |
| 〃                                              | 422       | `PICKUP_REQUIRED_AT_PURCHASE`                            | `{ earliestDate, latestDate, windows, supportedAtPurchase }`                                                                    |
| 〃                                              | 422       | `SHIPPING_ADDRESS_INCOMPLETE`                            | `{ missing: ["street" \| "zipCode" \| "state" \| "municipality" \| "neighborhood"] }`                                           |
| 〃                                              | 409       | `SHIPPING_COST_CHANGED`                                  | `{ quotedCostCents, currentCostCents }`                                                                                         |
| 〃                                              | 409       | `SHIPPING_OPTION_UNAVAILABLE`                            | —                                                                                                                               |
| 〃                                              | 422       | `PROVIDER_INSUFFICIENT_BALANCE`                          | `{ provider, message, shipmentId }` (Envíos Perros saldo / Skydropx credits)                                                    |
| 〃                                              | 422       | `PROVIDER_VALIDATION`                                    | `{ provider, fields: { "destination.name": ["…"] }, message, shipmentId }` (provider texts verbatim)                            |
| 〃                                              | 502       | `PROVIDER_ERROR`                                         | `{ provider }` (+ `shipmentId` when refused at purchase) — definite failure, nothing bought (also the price-check call failing) |
| 〃                                              | 503       | `PROVIDER_AUTH_FAILED`                                   | `{ provider }`                                                                                                                  |
| 〃                                              | 202       | (not an error) `status: "PURCHASE_UNKNOWN"`              | body = shipment; text in §2.1                                                                                                   |
| `GET /sales/:id/shipments`                      | 404       | `SALE_NOT_FOUND`                                         | —                                                                                                                               |
| `GET /shipments/:id[/…]`, reconcile             | 404       | `SHIPMENT_NOT_FOUND`                                     | — (also another tenant, non-UUID)                                                                                               |
| `GET /shipments/:id/label`                      | 404       | `LABEL_NOT_AVAILABLE`                                    | —                                                                                                                               |
| 〃                                              | 422       | `LABEL_FORMAT_NOT_SUPPORTED`                             | `{ provider, supported }`                                                                                                       |
| `GET /shipments/:id/label`, `/insurance-policy` | 502 / 503 | `PROVIDER_ERROR` / `PROVIDER_NOT_CONNECTED`              | `{ provider }`                                                                                                                  |
| `GET /shipments/:id/insurance-policy`           | 404       | `POLICY_NOT_AVAILABLE`                                   | —                                                                                                                               |
| `POST /shipments/:id/reconcile`                 | 409       | `SHIPMENT_NOT_UNKNOWN`                                   | `{ status }`                                                                                                                    |
| 〃                                              | 409       | `RECONCILE_RESOLUTION_REQUIRED`                          | `{ provider }` (**new**)                                                                                                        |
| 〃                                              | 422       | `RECONCILE_REASON_REQUIRED`                              | `{ minLength: 3, maxLength: 200 }` (**new**)                                                                                    |
| 〃                                              | 422       | `TRACKING_NUMBER_REQUIRED`                               | — (**new**)                                                                                                                     |

`FAILED` shipments created by a provider rejection carry `details.shipmentId` so the POS can show the failure in the order history.

## 8. Environment (server)

| Variable                              | Notes                                                                                                                                                                                                                                                |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHIPPING_ALLOW_PRODUCTION_PURCHASES` | Only the exact value `true`. Lets a non-production backend buy with production provider accounts (label now; pickup / insurance in slice 6). Owner authorization only; never needed in production. Independent of `SHIPPING_ALLOW_PRODUCTION_READS`. |

Label / policy PDFs use the receipts' private Spaces bucket (`RECEIPTS_SPACES_BUCKET`, else `SPACES_BUCKET`), keys `pos-shipments/<tenantId>/<shipmentId>/label-<format>.pdf` and `policy.pdf`; never public.

## 9. To confirm on the first staging / sandbox purchase (not verified live)

Envíos Perros: `201` body keys (`trackingNumber`, `shippingTotal`, `insuranceTotal`, `insurancePolicy`); the 422 texts mapped (`Saldo insuficiente …` → balance, `rfc` fields → RFC, others → validation); 403 «limitación de seguridad»; truncation to the documented limits (company/name 30, phone 10 digits, references 25 — «Sin referencias» when the address has none —, colonia 35, description 25 = the first item name); origin exterior number sent as `S/N` (the origin has a single address line); `documentSize=thermal|letter`; the policy route. Skydropx: `202` with tracking immediately or after polling `GET /api/v1/shipments/{id}`; `workflow_status` failure values; `label_url` downloadable without the API token; `street1` = street + number (+ «Int. x») ≤ 45; `consignment_note` / `package_type` validation; `unique_shipment` replay. Both: the price re-check matches the option by carrier + service names.
