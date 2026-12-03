# Bot shipping quotes: new carrier / service VALUES (no contract change)

From: backend, pos-orders-shipping T6 (contract `docs/proposals/pos-orders-shipping-contract.md` §7, §11.1 Q7). Owner Q7: «se usa la que sea más barata, punto».

## What changes

`POST /chatbot-api/shipping/quotes` still returns the single cheapest carrier rate, with **exactly the same response shape** (`quoteId`, `expiresAt`, `zoneStatus`, `option { carrier, service, etaDays }`, `eta`, money fields, `currency`). Checkouts, `BotSaleResponse`, order history and the pickup feed are unchanged.

The cheapest is now chosen among **Skydropx and Envíos Perros** (when the backend has the Envíos Perros token). So only the **values** may differ:

| Field            | Before                                             | Now, when Envíos Perros is the cheapest                                                                                             |
| ---------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `option.carrier` | `Skydropx/<paquetería>` (e.g. `Skydropx/Estafeta`) | `EnviosPerros/<paquetería>` (e.g. `EnviosPerros/Estafeta`, `EnviosPerros/DHL`, `EnviosPerros/FedEx`, `EnviosPerros/PaqueteExpress`) |
| `option.service` | Skydropx service names                             | Envíos Perros service names (e.g. `Económica`, `Express`, `Económica con Recolección`)                                              |
| `option.etaDays` | Skydropx days                                      | the largest number of the Envíos Perros commitment («2 a 5 días hábiles» → 5), or `null`                                            |

`zoneStatus`, the charge / credit fields, the quote TTL and every error code keep their meaning.

## What the bot must do

Nothing to deploy first. If the bot parses `option.carrier` (e.g. splits on `/` or matches `Skydropx/`), accept any `<provider>/<paquetería>` value and show it as text; do not validate it against a fixed list. Treat `option.service` as free text.

## Notes

- If Envíos Perros fails or is slow, the quote still answers with Skydropx alone (it is skipped like any failing carrier).
- Envíos Perros prices for the bot never include insurance.
- In dev/staging a production Envíos Perros account is never called (production read guard); the bot then sees Skydropx only.

> **Update 2026-12-03 (shipping support policy T4):** the quote response now also carries `review` and `support` (always present, null when not applicable) and an optional `freeShippingRemainingCents`. Shapes and rules: [shipping-support-fields.md](shipping-support-fields.md). Requires chatbot main 6212304 or later for `review`/`support`, and **6655db7 or later** for `freeShippingRemainingCents` (6212304 rejected it with `support: null`).
