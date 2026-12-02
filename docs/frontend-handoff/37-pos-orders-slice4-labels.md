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
- `cartaPorte` (optional): overrides the shipping-origin defaults (`defaultSatProductCode`, `defaultSatUnitCode`, `defaultSkydropxPackageType`) field by field. Codes are never guessed: when the provider needs one that is missing in both → `422 CARTA_PORTE_REQUIRED { missing }`. Envíos Perros: all optional (sent when present). Skydropx: `satProductCode` (sent as `consignment_note`) and `packageType` (`package_type`) required. Shapes: `satProductCode` 8 digits, `satUnitCode` 1–3 `A–Z0–9`, `packageType` 1–10 `A–Z0–9`. Pick them with the Carta Porte selectors (§10), never a free-text box.
- `insurance` (§11.3): **only provider data**. Whether the order is insured, and its declared value, come from the selection (`PUT /sales/:id/shipping-selection { insurance: { enabled: true, … } }`) and its quote; the body cannot change them. When the order is insured: `commodityId` + `commodityDescription` (exact values of `GET /shipping/insurance/commodities`) and `beneficiary` (`sender` | `recipient`) are required (`422 INSURANCE_DETAILS_REQUIRED { missing }`); `condition` defaults to `new`; `nationality` optional. The beneficiary needs a real RFC: `sender` → the shipping origin `rfc`; `recipient` → the customer `rfc` (`422 INSURANCE_RFC_REQUIRED { beneficiary }`). When the order is not insured the `insurance` body is ignored.
- `pickup`: see §2.3.
- `acceptCostCents`: see §2.2.
- Contact (owner Q3, §11.2): sender email = shipping origin `contactEmail` (required: `422 CONTACT_EMAIL_REQUIRED { party: "sender" }`); recipient email = the customer email, else the store email. Recipient name/phone/address come from the order (the address copied at charge time; phone = address carrier phone, else customer phone).
- **Envíos Perros label limits (EP audit 2026-12-02)** — checked **before** the price check, before any shipment row and before any provider call (nothing is written, nothing is bought; fix the data and buy again with the same key):
  - phones must be a 10-digit Mexican number; `+52`, `+52 1`, `0052`, spaces, dashes, brackets and dots are removed. Anything else → `422 CONTACT_PHONE_INVALID { party: "sender" | "recipient", field: "phone" }` (sender = shipping origin `contactPhone`; recipient = address carrier phone, else customer phone). Ask the cashier to correct the customer / address phone (or the store phone in the shipping settings).
  - `422 LABEL_FIELD_INVALID { party, field, rule, limit? }` where truncating would change the address: `street` shorter than 3 (`MIN_LENGTH`, 3), `exteriorNumber` / `interiorNumber` longer than 16 (`MAX_LENGTH`, 16), the Sepomex colonia longer than 35 (`MAX_LENGTH`, 35; it must be sent verbatim), a postal code that is not 4–5 digits (`FORMAT`).
  - Truncated silently (still right): company / name to 30 characters (company `Particular` when none), references to 25 (`Sin referencias` when empty), package description to 25 (the first item name; `Mercancía` when empty).
  - Also sent: postal codes always 5 digits (leading zero added), `holdAtLocation: false` (home delivery, never ocurre), package weight `max(1 kg, real)` with 2 decimals.

### 2.1 Responses

`201` — bought (`status: "PURCHASED"`). `202` — **uncertain** (`status: "PURCHASE_UNKNOWN"`), same body. Body = the shipment (§5).

**PURCHASE_UNKNOWN UX (§10.5):** show «No pudimos confirmar si la guía se generó. No la vuelvas a generar: la estamos verificando.» Do **not** retry automatically and do not offer «comprar guía» again: the order is blocked (`409 SHIPMENT_ALREADY_ACTIVE`) until a manager reconciles it (§4). The same request with the same key returns the stored shipment (`202` while uncertain, `201` once purchased) and never calls the provider again.

### 2.1.1 Label pending (Skydropx, **new**, Log L45)

Skydropx generates the label **after** answering and charges right away; in sandbox it took 5+ minutes. When the purchase was confirmed and paid but the label is not ready yet, the answer is still `202` with `status: "PURCHASE_UNKNOWN"` **plus** `pendingReason: "LABEL_PENDING"` (every shipment body, §5):

- Show «Generando guía en Skydropx. Ya está pagada; aparecerá en unos minutos.» instead of «Resultado incierto». Same blocking rules as `PURCHASE_UNKNOWN`: never offer «comprar guía» again (`409 SHIPMENT_ALREADY_ACTIVE`), never «no se generó».
- **Resolved automatically**: the backend asks Skydropx every ~3 minutes (for 7 days). Label ready → the shipment becomes `PURCHASED` (tracking number, real cost, label stored; event «Guía generada por Skydropx», `reconciliation: { resolution: "provider_found", userId: null }`). Skydropx reports a failure → `FAILED` (event «Skydropx no generó la guía», `failure.code: "RECONCILED_NOT_PURCHASED"`, `failure.message` = Skydropx text, `failure.providerPaymentStatus` = what Skydropx says about the charge, §5; the order may buy again). Refresh the order (or `GET /shipments/:id`) every 30–60 s while `pendingReason` is `LABEL_PENDING`; `lastTrackedAt` shows the last time Skydropx was asked.
- `pendingReason` is `null` for every other state (a `PURCHASE_UNKNOWN` without it is the real «Resultado incierto»). It is not in the `GET /sales` row summary (`order.shipment`): use `GET /sales/:id` / `GET /shipments/:id`.
- **Refund follow-up (new):** Skydropx charges when the purchase is accepted and refunds by itself when generation fails (sandbox L49: `payment_status: refunded`, credits back). When it reported the failure while still `paid` (here, or already during the purchase request — §5, Log L51), the shipment stays `FAILED` with `failure.providerPaymentStatus: "paid"` and the backend asks Skydropx again every ~10 minutes (for 7 days after the purchase) until it reports `refunded`; then `failure.providerPaymentStatus` becomes `"refunded"` and the event «Skydropx reembolsó el cobro» is added (`source: "SYSTEM"`, `status: "FAILED"`). The shipment status, `failure.code` / `failure.message` and the `Idempotency-Key` never change in this follow-up.
- Reconcile (§4) with `{}` while the label is still being generated → `409 SHIPMENT_LABEL_PENDING { providerShipmentId, workflowStatus }`: show «Skydropx sigue generando la guía; ya está pagada. Esperá unos minutos.» Do not offer `not_purchased` for it.

### 2.2 Price check (owner Q4)

Right before buying, the backend re-quotes the selected option with the same provider. Compared amount = shipping cost (+ insurance when the order is insured), quoted vs current:

- Current **higher** → `409 SHIPPING_COST_CHANGED { quotedCostCents, currentCostCents }`, nothing bought. Show both and, if the cashier confirms, resend **the same body with `acceptCostCents: currentCostCents`** and a **new** `Idempotency-Key` (the body changed). Any other `acceptCostCents` value → the same `409` again.
- Current equal or **lower** → buys without asking.
- The customer charge never changes (the store absorbs the difference); the shipment records `quotedCostCents` and the real `costCents`.
- The service is no longer offered → `409 SHIPPING_OPTION_UNAVAILABLE`. **Resolved (owner L18, «Re-cotizar y elegir otra tarifa sin cambiar el cobro»):** re-quote and choose another option on the confirmed order (§2.6), then buy.
- After an option change (§2.6) the compared «quoted» amount is the **original** one: the cost of the selection the order had when it was charged (+ its insurance when it was insured). So choosing a more expensive service always ends in `409 SHIPPING_COST_CHANGED { quotedCostCents: <original>, currentCostCents }` → confirm with `acceptCostCents`. The shipment records that original `quotedCostCents`.
- If the selection changes while a purchase is running (another cashier re-selected between the price check and the purchase lock) → `409 SHIPPING_SELECTION_CHANGED`, nothing bought: reload the order and buy again.

### 2.3 Pickup required at purchase

Options with `pickup.requiredAtPurchase: true` (Envíos Perros PaqueteExpress / TresGuerras «Económica con Recolección») → `422 PICKUP_REQUIRED_AT_PURCHASE { earliestDate, latestDate, windows, supportedAtPurchase: false }`. Envíos Perros `POST /v3/labels` has **no pickup field** (the docs say to buy the label directly with that service), so this slice cannot buy those services: choose another option before charging the order. The `pickup` body is validated (`date` YYYY-MM-DD) but no provider takes it in the label call today. Skydropx options never require it.

### 2.4 Never buy twice (§4.3)

- Same key + same body → the stored result (no provider call). Same key + different body → `409 IDEMPOTENCY_KEY_CONFLICT`. Same key while the first request is still running → `409 IDEMPOTENCY_KEY_IN_FLIGHT`.
- One active shipment per sale (anything but `CANCELLED` / `FAILED`, so `PURCHASING` and `PURCHASE_UNKNOWN` count) → `409 SHIPMENT_ALREADY_ACTIVE { shipmentId, status }`. Two simultaneous purchases of the same order make exactly one provider call.
- The shipment row is saved as `PURCHASING` before the provider is called. Definite provider rejection → the shipment becomes `FAILED` (kept for history, with `failure`) and the order may buy again (same key allowed). Timeout / 5xx / network → `PURCHASE_UNKNOWN` (`202`). A provider `408` (both providers) or `409` (Envíos Perros; Skydropx already) is also `PURCHASE_UNKNOWN`, never `FAILED`: the label may exist.
- Skydropx: every purchase is also sent with `unique_shipment: true` (provider-side replay for the same rate).

### 2.5 Purchase guard (§11.6, S10)

Outside production (`NODE_ENV` ≠ `production`), buying with a provider whose base URL is its **production** host (or any non-sandbox host) is refused with `403 PRODUCTION_PURCHASE_BLOCKED { provider, environment }` — before any row is written and before any provider call — unless the server sets `SHIPPING_ALLOW_PRODUCTION_PURCHASES=true` (owner authorization only). Dev uses Skydropx `https://sb-pro.skydropx.com` and Envíos Perros `https://staging-app.enviosperros.com/api`. In production nothing changes. Show it as «Este ambiente no puede comprar guías reales».

### 2.6 Choosing another option on a charged order (owner L18)

Case: the order is charged (`CONFIRMED`, `deliveryMethod: CARRIER`), has no label, and the chosen service is no longer offered (`409 SHIPPING_OPTION_UNAVAILABLE`) or the store prefers another one. The same two routes as the draft work on it:

1. `POST /sales/:id/shipping-quotes` (`{}` or `{ declaredValueCents }`; `packageOverride` keeps its `update:ShippingCharge` rule) → `201`, same body as on a draft, with `ownRoute: null` (the method cannot change).
2. `PUT /sales/:id/shipping-selection` `{ quoteId, optionId, insurance?, reason }` → `200`.

Rules:

- **Permissions:** the route permission (`update:Sale`) **plus** `create:Shipment` (checked by the backend; without it → `403` with `error: "INSUFFICIENT_PERMISSIONS"`). The draft-owner rule does not apply to a charged order. Show the action only when the caller can buy labels.
- **Only without an active shipment:** a shipment in `PURCHASING`, `PURCHASE_UNKNOWN`, `PURCHASED` or later → `409 SHIPMENT_ALREADY_ACTIVE { shipmentId, status }` on both routes. `FAILED` / `CANCELLED` shipments do not block.
- **Destination fixed:** the address copied at charge time is used; a later change of the customer address is ignored (no refresh, unlike drafts). The quote is bound to the charged lines.
- **The charge never changes:** `shippingChargeCents`, `shippingChargeComputedCents` and the sale totals stay as charged (the store absorbs any difference, like Q4). The selection response shows them unchanged, with `adjustment: { kind: "OPTION_CHANGE", reason, userId, previous, new }`.
- **`reason` required** (3–200 chars) → else `422 ADJUSTMENT_REASON_REQUIRED { minLength, maxLength }`. Ignored on drafts.
- **Carrier options only:** `ownRoute: true` → `422 DELIVERY_METHOD_LOCKED { deliveryMethod: "CARRIER" }`.
- **Insurance** may change only if the customer charge would not: insurance absorbed by the store (`chargeToCustomer: false`) is allowed; `chargeToCustomer: true` when the customer did not pay insurance → `422 INSURANCE_CHARGE_LOCKED { insuranceChargedToCustomer }`. If the customer **did** pay insurance at charge, the new selection must keep `insurance: { enabled: true, chargeToCustomer: true }` (dropping it or switching to absorbed → the same `422`). The other draft codes apply (`DECLARED_VALUE_REQUIRED`, `INSURANCE_NOT_AVAILABLE`, `SHIPPING_QUOTE_NOT_FOUND`, `SHIPPING_QUOTE_EXPIRED`, `SHIPPING_QUOTE_STALE`, `SHIPPING_OPTION_NOT_FOUND`).
- **Audit:** every change adds an `OPTION_CHANGE` row to the order adjustments (`order.shipping.adjustments[]`, `kind: "OPTION_CHANGE"`, `previousCents = newCents =` the unchanged charge, with `reason`, `userId`, `userName`); the backend also stores the previous and new option (quote ids, provider, carrier, service, costs).
- **Then buy** (§2): the price check compares against the original quoted cost (§2.2).
- Drafts are unchanged (no `reason`, no `create:Shipment`, charge recomputed on selection, address refreshed on quote). `PUT /fulfillment`, `DELETE /fulfillment` and `PUT /shipping-charge` stay draft-only (`409 SALE_NOT_DRAFT`).

## 3. Label and policy PDFs — `read:Shipment`

- `GET /shipments/:id/label[?format=thermal_4x6|letter]` → `application/pdf` (`Content-Disposition: inline; filename="guia-<tracking>-<format>.pdf"`, `Cache-Control: private, no-store`). Provider strings in file names (tracking, policy number) keep only `A–Z a–z 0–9 _ -` (quotes, spaces, CR/LF and other characters are dropped), so the name may differ from the displayed tracking number. Default format = the one bought. After the purchase the backend downloads the PDF and stores it privately; if that download failed, the purchase still succeeded (`labelAvailable: false`) and this route retries the provider and stores it.
- **Label format finding (L6, verified in the docs):** Skydropx chooses the format **per shipment at creation** (`POST /api/v1/shipments` → `shipment.printing_format`: `standard` | `thermal`); `PATCH /api/v1/settings/printing_formats` is only the account default and is **never** called by the backend. A Skydropx label is a single `label_url`, so it can only be reprinted in the format it was bought in: another `format` → `422 LABEL_FORMAT_NOT_SUPPORTED { provider: "SKYDROPX", supported: ["<bought format>"] }`. Envíos Perros downloads any size of a bought label (`GET /v3/labels/{tn}/download?documentSize=thermal|letter`), so the other format is fetched on demand (not stored). `GET /shipping/providers` now returns, per provider, `labelFormats: { purchase: ["thermal_4x6","letter"], reprint: "any" | "purchased_only" }` (Envíos Perros `any`, Skydropx `purchased_only`), next to `capabilities`.
- `GET /shipments/:id/insurance-policy` → the policy PDF (Envíos Perros `GET /v3/insurance/{tn}/policy`; stored after the purchase when a policy number exists). Skydropx: none in v1 (insurance not available there).
- Skydropx `label_url` downloads are restricted (server side): `https` only, host allowlist (`SKYDROPX_LABEL_HOSTS`, §8), public addresses only, at most 3 checked redirects, 10 MB, 15 s, must be a PDF. A refused URL is a `502 PROVIDER_ERROR` for this route (the purchase itself still succeeds with `labelAvailable: false`).
- Errors: `404 SHIPMENT_NOT_FOUND` (also another tenant, non-UUID id), `404 LABEL_NOT_AVAILABLE` (not bought — `PURCHASING`, `PURCHASE_UNKNOWN`, `FAILED`, `CANCELLED` — or the provider has no document yet), `404 POLICY_NOT_AVAILABLE`, `422 LABEL_FORMAT_NOT_SUPPORTED`, `502 PROVIDER_ERROR` (provider download failed; retry), `503 PROVIDER_NOT_CONNECTED`.

## 4. `POST /shipments/:id/reconcile` — `manage:Shipment`

For a `PURCHASE_UNKNOWN` shipment (or a `PURCHASING` one older than 10 minutes: a request that died mid-purchase).

- `{}` → ask the provider. Skydropx: by its shipment id when the uncertain answer included one (`GET /api/v1/shipments/{id}`); label ready (tracking number + label) → `PURCHASED` (`reconciliation.resolution: "provider_found"`); failed → `FAILED` (`provider_absent`, Skydropx text in `failure.message`, `failure.providerPaymentStatus` from Skydropx, §5); bought but the label still being generated → `409 SHIPMENT_LABEL_PENDING { providerShipmentId, workflowStatus }` (nothing changes; it resolves automatically, §2.1.1). Envíos Perros has **no label listing** in v3, and Skydropx cannot search by our reference: when the provider cannot tell → `409 RECONCILE_RESOLUTION_REQUIRED { provider }` → show the manual choice. **Reconcile never buys.**
- Manual (check the provider panel first): `{ "resolution": "purchased", "trackingNumber": "0010000000112720015435", "reason": "Visto en el panel" }` → `PURCHASED` (then the label can be downloaded); `{ "resolution": "not_purchased", "reason": "No aparece en el panel" }` → `FAILED` (the order may buy again). `reason` 3–200 chars (`422 RECONCILE_REASON_REQUIRED`); `trackingNumber` 3–64 letters/digits/dashes (`422 TRACKING_NUMBER_REQUIRED`). Audited: `reconciliation { resolution, reason, userId, at }`.
- `200` → the shipment (all events). Errors: `404 SHIPMENT_NOT_FOUND`, `409 SHIPMENT_NOT_UNKNOWN { status }`, `409 RECONCILE_RESOLUTION_REQUIRED`, `409 SHIPMENT_LABEL_PENDING`.
- Skydropx uncertain purchases are also resolved **automatically** (§2.1.1); a reconcile racing with it gets `409 SHIPMENT_NOT_UNKNOWN { status }` when the shipment was resolved meanwhile.
- Reconciling a `PURCHASING` shipment (a request that died) also releases its `Idempotency-Key`: `purchased` → the key replays the shipment; `not_purchased` → the key may buy again. It is never left «in flight».
- If the provider answers the original request **after** a reconcile, the reconcile decision stands: nothing is overwritten, the late answer is added to the shipment `events` (`source: "SYSTEM"`, description starting «Respuesta tardía del proveedor…», with the tracking number when there is one) and logged for the manager. That original request then answers with the shipment as it is now (`201` if `PURCHASED`, else `202`). A late «guía generada» on a `FAILED` shipment means a label was bought: check the provider panel.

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
  "pendingReason": null,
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
- `pendingReason` (**new**, §2.1.1): `"LABEL_PENDING"` while a bought Skydropx label is still being generated (`PURCHASE_UNKNOWN` / `PURCHASING` only); else `null`.
- `failure { code, message, providerPaymentStatus }` on `FAILED` (else `failure: null`): the provider code (`PROVIDER_VALIDATION`, `PROVIDER_INSUFFICIENT_BALANCE`, …, or `RECONCILED_NOT_PURCHASED`) and the provider text (Spanish from Envíos Perros), `null` message when none.
- `failure.providerPaymentStatus` (**new**, additive; the key is always present on a `failure`): `"paid"` | `"refunded"` | `null`.
  - `"paid"` — the provider charged and has **not** refunded yet (Skydropx failed after accepting the purchase). Show «Reembolso pendiente en {proveedor}» (e.g. «Reembolso pendiente en Skydropx»). Re-checked automatically every ~10 min for 7 days (§2.1.1); it turns `"refunded"` by itself.
  - `"refunded"` — the provider charged and refunded it (balance back). Show «No se cobró» (optionally «Skydropx reembolsó el cobro»).
  - `null` — nothing was created / charged, or unknown: a definite rejection at purchase **before any provider shipment existed** (Envíos Perros or Skydropx `4xx` / `502`, `PRODUCTION_PURCHASE_BLOCKED`), a manual `not_purchased` reconcile, and any Skydropx `payment_status` other than `paid` / `refunded` (mapping: `refunded` → `"refunded"`, `paid` → `"paid"`, anything else → `null`, never guessed). Show «No se cobró».
  - Skydropx created then failed **during the purchase** (**new**, Log L51): Skydropx accepted the shipment (gave its id) and reported the failure while the purchase request was still waiting for the label. The answer is still the synchronous definite rejection (`422 PROVIDER_VALIDATION`, Skydropx text in `details.message` / `failure.message`, `FAILED`, the order may buy again), but `failure.providerPaymentStatus` now carries what Skydropx says about the charge (`"paid"` / `"refunded"` / `null`) instead of always `null`; a `"paid"` one gets the same automatic refund follow-up (§2.1.1).
  - The order may buy again in every case (a `"paid"` failure does not block a new purchase).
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

| Route                                                                                                        | HTTP      | `code`                                                   | `details`                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------ | --------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /sales/:id/shipments`                                                                                  | 400       | `IDEMPOTENCY_KEY_REQUIRED`                               | —                                                                                                                                                                                                    |
| 〃                                                                                                           | 404       | `SALE_NOT_FOUND`                                         | — (also another tenant, non-UUID)                                                                                                                                                                    |
| 〃                                                                                                           | 409       | `IDEMPOTENCY_KEY_CONFLICT` / `IDEMPOTENCY_KEY_IN_FLIGHT` | —                                                                                                                                                                                                    |
| 〃                                                                                                           | 409       | `SALE_NOT_CONFIRMED`                                     | `{ status }`                                                                                                                                                                                         |
| 〃                                                                                                           | 422       | `ORDER_NOT_CARRIER`                                      | `{ deliveryMethod }`                                                                                                                                                                                 |
| 〃                                                                                                           | 422       | `ORDER_BALANCE_DUE`                                      | `{ openDebtCents }`                                                                                                                                                                                  |
| 〃                                                                                                           | 409       | `SHIPMENT_ALREADY_ACTIVE`                                | `{ shipmentId, status }`                                                                                                                                                                             |
| 〃                                                                                                           | 422       | `SHIPPING_SELECTION_REQUIRED`                            | — (no carrier option selected)                                                                                                                                                                       |
| 〃                                                                                                           | 503       | `PROVIDER_NOT_CONNECTED`                                 | `{ provider }`                                                                                                                                                                                       |
| 〃                                                                                                           | 403       | `PRODUCTION_PURCHASE_BLOCKED`                            | `{ provider, environment }`                                                                                                                                                                          |
| 〃                                                                                                           | 422       | `LABEL_FORMAT_NOT_SUPPORTED`                             | `{ provider, supported }`                                                                                                                                                                            |
| 〃                                                                                                           | 422       | `SHIPPING_ORIGIN_NOT_CONFIGURED`                         | —                                                                                                                                                                                                    |
| 〃                                                                                                           | 422       | `CONTACT_EMAIL_REQUIRED`                                 | `{ party: "sender" }` (the recipient falls back to the store email)                                                                                                                                  |
| 〃                                                                                                           | 422       | `CONTACT_PHONE_INVALID`                                  | `{ party: "sender" \| "recipient", field: "phone" }` (**new**, EP audit: not a 10-digit Mexican number; nothing written)                                                                             |
| 〃                                                                                                           | 422       | `LABEL_FIELD_INVALID`                                    | `{ party, field, rule: "MIN_LENGTH" \| "MAX_LENGTH" \| "FORMAT", limit? }` (**new**, EP audit; nothing written)                                                                                      |
| 〃                                                                                                           | 422       | `CARTA_PORTE_REQUIRED`                                   | `{ missing: ["satProductCode" \| "satUnitCode" \| "packageType"] }`                                                                                                                                  |
| 〃                                                                                                           | 422       | `INSURANCE_NOT_AVAILABLE`                                | `{ provider }`                                                                                                                                                                                       |
| 〃                                                                                                           | 422       | `INSURANCE_DETAILS_REQUIRED`                             | `{ missing: ["commodityId" \| "commodityDescription" \| "beneficiary"] }` (**new**, not in the contract table)                                                                                       |
| 〃                                                                                                           | 422       | `INSURANCE_RFC_REQUIRED`                                 | `{ beneficiary }` (+ `shipmentId` when the provider refused it)                                                                                                                                      |
| 〃                                                                                                           | 422       | `PICKUP_REQUIRED_AT_PURCHASE`                            | `{ earliestDate, latestDate, windows, supportedAtPurchase }`                                                                                                                                         |
| 〃                                                                                                           | 422       | `SHIPPING_ADDRESS_INCOMPLETE`                            | `{ missing: ["street" \| "zipCode" \| "state" \| "municipality" \| "neighborhood"] }`                                                                                                                |
| 〃                                                                                                           | 409       | `SHIPPING_COST_CHANGED`                                  | `{ quotedCostCents, currentCostCents }`                                                                                                                                                              |
| 〃                                                                                                           | 409       | `SHIPPING_OPTION_UNAVAILABLE`                            | — (choose another option, §2.6)                                                                                                                                                                      |
| 〃                                                                                                           | 409       | `SHIPPING_SELECTION_CHANGED`                             | — (**new**, L18: the option changed during the purchase)                                                                                                                                             |
| 〃                                                                                                           | 422       | `PROVIDER_INSUFFICIENT_BALANCE`                          | `{ provider, message, shipmentId }` (Envíos Perros saldo / Skydropx credits)                                                                                                                         |
| 〃                                                                                                           | 422       | `PROVIDER_VALIDATION`                                    | `{ provider, fields: { "destination.name": ["…"] }, message, shipmentId }` (provider texts verbatim)                                                                                                 |
| 〃                                                                                                           | 502       | `PROVIDER_ERROR`                                         | `{ provider, message? }` (+ `shipmentId` when refused at purchase) — definite failure, nothing bought (also the price-check call failing); `message` = the provider text when it sent one (EP audit) |
| 〃                                                                                                           | 503       | `PROVIDER_AUTH_FAILED`                                   | `{ provider }`                                                                                                                                                                                       |
| 〃                                                                                                           | 202       | (not an error) `status: "PURCHASE_UNKNOWN"`              | body = shipment; text in §2.1                                                                                                                                                                        |
| `POST /sales/:id/shipping-quotes`, `PUT /sales/:id/shipping-selection` on a `CONFIRMED` carrier order (§2.6) | 403       | (`error: "INSUFFICIENT_PERMISSIONS"`)                    | — (no `create:Shipment`)                                                                                                                                                                             |
| 〃                                                                                                           | 409       | `SHIPMENT_ALREADY_ACTIVE`                                | `{ shipmentId, status }`                                                                                                                                                                             |
| `PUT /sales/:id/shipping-selection` (confirmed)                                                              | 422       | `ADJUSTMENT_REASON_REQUIRED`                             | `{ minLength: 3, maxLength: 200 }`                                                                                                                                                                   |
| 〃                                                                                                           | 422       | `INSURANCE_CHARGE_LOCKED`                                | `{ insuranceChargedToCustomer }` (**new**)                                                                                                                                                           |
| 〃                                                                                                           | 422       | `DELIVERY_METHOD_LOCKED`                                 | `{ deliveryMethod }` (**new**)                                                                                                                                                                       |
| `GET /sales/:id/shipments`                                                                                   | 404       | `SALE_NOT_FOUND`                                         | —                                                                                                                                                                                                    |
| `GET /shipments/:id[/…]`, reconcile                                                                          | 404       | `SHIPMENT_NOT_FOUND`                                     | — (also another tenant, non-UUID)                                                                                                                                                                    |
| `GET /shipments/:id/label`                                                                                   | 404       | `LABEL_NOT_AVAILABLE`                                    | —                                                                                                                                                                                                    |
| 〃                                                                                                           | 422       | `LABEL_FORMAT_NOT_SUPPORTED`                             | `{ provider, supported }`                                                                                                                                                                            |
| `GET /shipments/:id/label`, `/insurance-policy`                                                              | 502 / 503 | `PROVIDER_ERROR` / `PROVIDER_NOT_CONNECTED`              | `{ provider }`                                                                                                                                                                                       |
| `GET /shipments/:id/insurance-policy`                                                                        | 404       | `POLICY_NOT_AVAILABLE`                                   | —                                                                                                                                                                                                    |
| `POST /shipments/:id/reconcile`                                                                              | 409       | `SHIPMENT_NOT_UNKNOWN`                                   | `{ status }`                                                                                                                                                                                         |
| 〃                                                                                                           | 409       | `RECONCILE_RESOLUTION_REQUIRED`                          | `{ provider }` (**new**)                                                                                                                                                                             |
| 〃                                                                                                           | 409       | `SHIPMENT_LABEL_PENDING`                                 | `{ providerShipmentId, workflowStatus }` (**new**, L45: Skydropx bought it and is still generating the label; wait, it resolves automatically)                                                       |
| 〃                                                                                                           | 422       | `RECONCILE_REASON_REQUIRED`                              | `{ minLength: 3, maxLength: 200 }` (**new**)                                                                                                                                                         |
| 〃                                                                                                           | 422       | `TRACKING_NUMBER_REQUIRED`                               | — (**new**)                                                                                                                                                                                          |

`FAILED` shipments created by a provider rejection carry `details.shipmentId` so the POS can show the failure in the order history.

## 8. Environment (server)

| Variable                              | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SKYDROPX_LABEL_HOSTS`                | Optional. Comma-separated hosts allowed for Skydropx `label_url` downloads: exact hostnames (`files.skydropx.com`) or `*.suffix` patterns (subdomains only, e.g. `*.cloudfront.net`; bare `*` and single-label suffixes like `*.com` are ignored). Default when unset or invalid: `skydropx.com, *.skydropx.com, *.amazonaws.com, *.cloudfront.net` (**assumption**: Skydropx serves labels from its domain or S3 / CloudFront — confirm on the first sandbox purchase, §9). |
| `SHIPPING_ALLOW_PRODUCTION_PURCHASES` | Only the exact value `true`. Lets a non-production backend buy with production provider accounts (label now; pickup / insurance in slice 6). Owner authorization only; never needed in production. Independent of `SHIPPING_ALLOW_PRODUCTION_READS`.                                                                                                                                                                                                                         |

Label / policy PDFs use the receipts' private Spaces bucket (`RECEIPTS_SPACES_BUCKET`, else `SPACES_BUCKET`), keys `pos-shipments/<tenantId>/<shipmentId>/label-<format>.pdf` and `policy.pdf`; never public.

## 9. To confirm on the first staging / sandbox purchase (not verified live)

Envíos Perros: `201` body keys (`trackingNumber`, `shippingTotal`, `insuranceTotal`, `insurancePolicy`, `extendedZoneCost`); the 422 texts mapped (`Saldo insuficiente …` → balance, `rfc` fields → RFC, others → validation); 403 «limitación de seguridad»; the documented limits (§2: truncation of company/name 30, references 25 — «Sin referencias» when the address has none —, description 25 = the first item name; refusal for phone ≠ 10 digits, street < 3, numbers > 16, colonia > 35); origin exterior number sent as `S/N` (the origin has a single address line); `documentSize=thermal|letter` (required query, verified against the docs 2026-12-02); the policy route `GET /v3/insurance/{tn}/policy` (verified against the docs). Skydropx: `202` with tracking immediately or after polling `GET /api/v1/shipments/{id}` (**confirmed asynchronous**, L45: 5+ minutes in sandbox, §2.1.1); `workflow_status` failure values (only `pending`, `in_progress` seen so far); `label_url` downloadable without the API token and **its host** (must match `SKYDROPX_LABEL_HOSTS` or the default allowlist, §8; a refused host shows up in the log as `SafeDownloadError:HOST_NOT_ALLOWED`); `street1` = street + number (+ «Int. x») ≤ 45; `consignment_note` / `package_type` validation; `unique_shipment` replay. Both: the price re-check matches the option by carrier + service names.

## 10. Carta Porte selectors — `read:Shipment`

Searchable pickers for the `cartaPorte` codes (§2) and the shipping-origin defaults (`defaultSatProductCode`, `defaultSatUnitCode`, `defaultSkydropxPackageType`). Never ask the cashier to type a SAT code (Skydropx docs: «never ask the user for a code»). Show `description` / `name`, send `code`.

| Route                                             | Answer                                                                                                          | Notes                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /shipping/carta-porte/product-codes?q=perro` | `{ "items": [{ "code": "10121800", "description": "Alimento para perros y gatos" }, …], "source": "SKYDROPX" }` | Product / service key (SAT c_ClaveProdServCP) → `cartaPorte.satProductCode`. Valid for **both** providers. `q` required, ≥ 2 characters: 8 digits = exact code lookup (to show the label of a stored code), anything else = description search. At most 30 items, Skydropx order. Debounce (~300 ms) and search from 2 characters. |
| `GET /shipping/carta-porte/packagings`            | `{ "items": [{ "code": "4G", "name": "Caja de cartón" }, …], "source": "SKYDROPX" }`                            | Packaging type → `cartaPorte.packageType` (Skydropx `package_type`). Whole catalog in one answer: load once and filter locally.                                                                                                                                                                                                    |
| `GET /shipping/carta-porte/unit-codes`            | `{ "items": [{ "code": "H87", "name": "Pieza" }, …], "source": "SAT" }`                                         | Unit key (SAT c_ClaveUnidad) → `cartaPorte.satUnitCode` (Envíos Perros only; optional there). Short static list: `H87` Pieza, `XBX` Caja, `XPK` Paquete, `XBG` Bolsa, `XSA` Saco, `XUN` Unidad, `SET` Conjunto, `KT` Kit, `PR` Par, `KGM` Kilogramo, `GRM` Gramo, `LTR` Litro. Works without Skydropx.                             |

Suggested defaults for a pet store (offer them as presets in the origin settings; the owner confirms):

| Field                              | Code       | Label                                                                                 |
| ---------------------------------- | ---------- | ------------------------------------------------------------------------------------- |
| `satProductCode` (pet food)        | `10121800` | Alimento para perros y gatos                                                          |
| `satProductCode` (dry dog food)    | `10121801` | Comida seca para perros                                                               |
| `satProductCode` (bowls / feeders) | `10111304` | label not verified live: resolve it with `?q=10111304` and show what Skydropx answers |
| `packageType`                      | `4G`       | Caja de cartón                                                                        |
| `satUnitCode`                      | `H87`      | Pieza                                                                                 |

Errors (envelope of §7):

| HTTP | `code`                            | `details`                                                                                                                                                                                                                           |
| ---- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400  | `QUERY_TOO_SHORT`                 | — (`q` missing or under 2 characters)                                                                                                                                                                                               |
| 503  | `CARTA_PORTE_CATALOG_UNAVAILABLE` | `{ provider: "SKYDROPX", reason }`, `reason`: `PROVIDER_NOT_CONNECTED` (Skydropx not configured), `PRODUCTION_BLOCKED_IN_NON_PRODUCTION` (dev pointing at production), `PROVIDER_TIMEOUT`, `PROVIDER_AUTH_FAILED`, `PROVIDER_ERROR` |
| 403  | —                                 | `error: "INSUFFICIENT_PERMISSIONS"` without `read:Shipment`                                                                                                                                                                         |

On `503` keep the stored code and let the user retry; `unit-codes` never answers `503`. Answers are cached on the server for 24 h. Backend detail: `docs/shipping-quotes.md` §6.6.
