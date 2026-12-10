# Simulador del chatbot: seed local

Datos para correr el **chatbot real** contra un **houndfe-backend local**: una credencial del bot con todas sus scopes, un cajero técnico, sucursal con horario y ubicación, cuenta de transferencia, catálogo con todos los casos, un cliente de prueba con mascotas, ventas en cada estado y pedidos por reposición `WAITING` y `RESERVED`. Además, un CLI para los pasos del personal.

Solo para la base de desarrollo local. El seed se niega con `NODE_ENV=production` o contra un host de base que no sea local (`localhost`, `127.0.0.1`, `::1`, `postgres`, `db`), igual que `pnpm seed:showcase`.

## Decisión: sucursal Centro (no una sucursal aparte)

Todo vive en **Sucursal Centro** (slug `centro`), encima del showcase. Ahí ya existen las zonas de envío (03100 es FREE el mismo día), cajas, empaque, origen, horario de la tienda, listas de precios y los usuarios `manager@houndfe.com` / `admin@houndfe.com`. Una sucursal dedicada obligaría a duplicar todo eso (roles, permisos, zonas, cajas, precios) sin ganar nada para la simulación. Lo propio del simulador se reconoce por nombre: SKUs `SIM-*`, productos con «(sim)», credencial `chatbot-sim`, claves de idempotencia `chatbot-sim:<…>`.

## 1. Prerrequisitos

```bash
docker compose up -d postgres            # base de desarrollo en :5434
pnpm prisma migrate deploy
pnpm prisma db seed                      # seed base (sucursales, usuarios)
pnpm build                               # el showcase y este seed levantan dist/main.js
pnpm seed:showcase                       # catálogo, zonas, cajas, origen, horario…
```

### Almacenamiento local (MinIO) para comprobantes y media

Los comprobantes de transferencia y la media privada de las conversaciones se guardan en S3. **El seed nunca sube a un bucket remoto**: usa el MinIO local del perfil `chatbot-sim` si responde; si no, se salta el escenario «comprobante en revisión» con un aviso.

```bash
mkdir -p .tmp/chatbot-sim/minio-certs    # antes del primer up (lo escribe tu usuario, no root)
docker compose --profile chatbot-sim up -d --build minio-sim-certs minio-sim
```

- Nombra los servicios: así no se tocan los contenedores de Postgres. Un `docker compose up` sin perfil no levanta MinIO.
- `minio-sim-certs` genera un certificado autofirmado en `.tmp/chatbot-sim/minio-certs/` (gitignored). Corre con UID/GID 1000; si tu usuario tiene otro: `CHATBOT_SIM_UID=$(id -u) CHATBOT_SIM_GID=$(id -g) docker compose …`.
- MinIO va por **HTTPS** porque el backend exige `PRIVATE_MEDIA_ENDPOINT` con `https:`. El backend confía en el certificado con `NODE_EXTRA_CA_CERTS`.
- **MinIO se compila desde el código fuente** (`scripts/chatbot-sim/minio/Dockerfile`, release fija `RELEASE.2025-10-15T17-29-55Z`): al 2026-12-10 las imágenes oficiales ya no se pueden descargar (`docker.io/minio/minio` responde «repository does not exist»; `quay.io/minio/minio` y `quay.io/minio/mc`, 401). La primera vez el build baja los módulos de Go.
- Puertos: `9010` (API S3) y `9011` (consola web, usuario `houndfe-sim`, contraseña `houndfe-sim-secret`).
- Los buckets (`houndfe-sim` público, `houndfe-sim-receipts` y `houndfe-sim-private` privados) los crea `pnpm seed:chatbot-sim` (`minio-buckets.cjs`, con `@aws-sdk/client-s3`); no hace falta `mc`.
- Parar: `docker compose --profile chatbot-sim stop minio-sim`. Borrar contenedores: `docker compose --profile chatbot-sim rm -sf minio-sim minio-sim-certs`. Borrar los datos: `docker volume rm houndfe-backend_minio_sim_data`.

## 2. Correr el seed

```bash
pnpm seed:chatbot-sim
```

- Levanta su propia API (`dist/main.js`) en un puerto libre, con `SHIPPING_FAKE_CARRIER_ENABLED=true` y, si MinIO responde, con las variables de MinIO. No usa ni toca el servidor de `:3003`. Log: `.tmp/chatbot-sim/app.log`.
- **Idempotente.** Una segunda corrida no crea nada mientras los escenarios sigan vigentes. Si un escenario cambió (el bot pagó, el apartado venció, el personal confirmó el comprobante, llegó mercancía), la corrida lo **repone**: cancela lo que siga activo y crea uno nuevo con la siguiente clave (`chatbot-sim:sale:<escenario>:<n>`, `chatbot-sim:backorder:<escenario>:<n>`). Sirve para «reiniciar» la simulación.
- Variables opcionales: `CHATBOT_SIM_KEY` (llave `svc_…` propia; por defecto una llave fija de desarrollo), `CHATBOT_SIM_STORAGE=off` (no subir comprobantes), `CHATBOT_SIM_MINIO_PORT` (por defecto `9010`).
- Imprime la llave en claro de la credencial (es local y a propósito) y escribe `.tmp/chatbot-sim.json` (permisos `0600`).

## 3. Correr el backend para el chatbot

El seed no deja ninguna API corriendo. Para el chatbot, levantá la tuya, por ejemplo en `:3010`. **No escribas estos valores en `.env`**; pasalos en la línea de comandos (valores de ejemplo, solo locales):

```bash
NODE_ENV=development PORT=3010 \
SHIPPING_FAKE_CARRIER_ENABLED=true INNGEST_DEV=1 \
SPACES_ENDPOINT=https://localhost:9010 SPACES_REGION=us-east-1 \
SPACES_BUCKET=houndfe-sim SPACES_PUBLIC_BASE_URL=https://houndfe-sim.localhost:9010 \
SPACES_ACCESS_KEY_ID=houndfe-sim SPACES_SECRET_ACCESS_KEY=houndfe-sim-secret \
RECEIPTS_SPACES_BUCKET=houndfe-sim-receipts \
PRIVATE_MEDIA_ENDPOINT=https://localhost:9010 PRIVATE_MEDIA_REGION=us-east-1 \
PRIVATE_MEDIA_BUCKET=houndfe-sim-private \
PRIVATE_MEDIA_ACCESS_KEY_ID=houndfe-sim PRIVATE_MEDIA_SECRET_ACCESS_KEY=houndfe-sim-secret \
NODE_EXTRA_CA_CERTS=$PWD/.tmp/chatbot-sim/minio-certs/public.crt \
node dist/main.js
```

- `NODE_ENV=development`: el login del personal no pide OTP.
- `SHIPPING_FAKE_CARRIER_ENABLED=true`: cotizaciones CARRIER_ONLY sin Skydropx.
- `INNGEST_DEV=1`: Inngest en modo dev (sin llaves de la nube).
- Los buckets se resuelven como `<bucket>.localhost:9010` (estilo virtual host); el certificado los incluye y `*.localhost` resuelve a tu máquina.
- En el chatbot: base URL `http://127.0.0.1:3010` y `Authorization: Bearer <credential.rawKey>` de `.tmp/chatbot-sim.json`.

## 4. Qué deja el seed

| Qué | Detalle |
| --- | --- |
| Credencial | `chatbot-sim` en Centro, las 26 scopes del bot (sección 5), `rateLimit` 300/min. Se actualiza (hash y scopes) si cambia `CHATBOT_SIM_KEY`; otras credenciales con ese nombre se revocan. |
| Cajero del bot | `bot.chatbot-sim@houndfe.com` («Bot WhatsApp (simulador)»), rol `Bot cajero` en Centro (solo `read:Sale`), contraseña aleatoria (nadie inicia sesión con él). Es el `sale.cashierUserId` del bot. |
| Sucursal | Origen de envíos con pin (19.37461, −99.17817) → `GET /chatbot-api/branch` trae `location`; horario de la tienda del showcase (lun–vie 09:00–14:00 y 16:00–19:30, sáb 09:00–14:00, dom cerrado). |
| Atención del chatbot | `PUT /chatbot-settings`: todos los días 08:00–22:00, todos los subtipos activos, agenda (scheduling) activa. El resto de los ajustes se respeta. |
| Cuenta de transferencia | `BBVA México (prueba)`, CLABE `012180001234567897`, cuenta `0123456789`, «HoundFe Mascotas SA de CV (cuenta de prueba)» (`/admin/payment-details`). |
| Producto sin presentaciones | `SIM-CROQ-4KG` «Croquetas Adulto Pollo 4 kg (sim)», $459.00, stock 40 (se rellena a 40 cuando baja de 10). Es el de las ventas sembradas. |
| Producto con variantes | `SIM-ARNES` «Arnés Reflejante Ajustable (sim)», $289.00: Chico 8, **Mediano 0**, Grande 5 (para el bot las variantes son las «presentaciones» del catálogo). |
| Granel con presentaciones | `SIM-GRANEL` «Croqueta a Granel Cachorro (sim)», $85.00/kg, stock **3 kg**; presentaciones «Bolsa 1 kg» (calculada), «Bolsa 2 kg» (precio fijo $165.00) y **«Costal 5 kg» (no alcanza el stock)**. Nota: hoy el bot no vende presentaciones (doc 73 §10.5); las ve en el POS / búsqueda. |
| Agotado completo | `SIM-SHAMPOO-AGOTADO` «Shampoo Hipoalergénico 500 ml (sim)», $159.00, stock 0, sin pedidos: para probar «solicitar reposición». |
| Promoción | `SIM-SNACK-PROMO` «Snack Dental Mediano 7 piezas (sim)», $129.00, stock 25; promoción «Simulador chatbot: 20% en Snack Dental» (PRODUCT_DISCOUNT automática, `botEligible`, sin fin). `evaluate-cart` da $103.20. |
| Imágenes | Cada producto `SIM-*` tiene imagen principal (`https://placehold.co/…`). |
| Cliente | «Mariana Simulación Robles», **+52 5590017701** (el seed verifica que ningún otro cliente, empleado, contacto, proveedor, sucursal u origen use ese número), dirección «Calle Pilares 1120 int. 3, Del Valle Centro, 03100» (zona FREE), mascotas Canela (perro, Beagle) y Michi (gato). |
| Ventas del bot | `POST /chatbot-api/checkouts` con la credencial del simulador: **envío sin pagar** (DELIVERY, cotización FREE), **recoger sin pagar** (PICKUP, sin intención), **recoger y pagar en tienda** (PICKUP + `payment-intent IN_STORE`, apartado vigente), **pagada pendiente de entrega** (DELIVERY, cobrada por el gerente con `POST /sales/:id/payments`) y **comprobante en revisión** (PICKUP + comprobante PNG `PENDING`; solo con MinIO). |
| Pedidos por reposición | Flujo real: el bot pide la estimación (`POST /chatbot-api/human-decisions`, RESTOCK), el gerente la responde (7 días), el bot agenda el pedido. `SIM-BO-HUMEDO` «Alimento Húmedo Gato Salmón 12 latas (sim)» ×3 queda **WAITING**; `SIM-BO-ARENA` «Arena Aglomerante Lavanda 10 kg (sim)» ×2 queda **RESERVED** (llega exactamente esa mercancía y el asignador la aparta: 24 h para confirmar, el estante queda en 0). |

**Avisos en el feed.** Lo que el seed hace genera avisos reales para el bot (`backorder.reserved`, eventos de ventas y comprobantes, etc.). Al conectarse, el chatbot puede encontrar esos avisos pendientes; respondelos con su outcome normal (o `STALE`).

## 5. Scopes de la credencial

`SIM_BOT_SCOPES` (en `config.cjs`) son exactamente las 26 que confirmó el chatbot. Cada una existe en un `@RequiredScopes` de `src/` y ninguna ruta del bot pide otra (lo comprueba `config.test.cjs` leyendo `src/`):

| Scope | Dónde se exige |
| --- | --- |
| `catalog:read` | `src/chatbot-api/presentation/chatbot-api.controller.ts:66` (clase: branch, catálogo, stock) |
| `pricing:evaluate` | `chatbot-api.controller.ts:94` |
| `shipping:quote` | `src/chatbot-api/presentation/shipping-quotes.controller.ts:97` |
| `customers:read` | `chatbot-api.controller.ts:109`, `:136`, `:291` |
| `customers:write` | `chatbot-api.controller.ts:155`; `checkout.controller.ts:186` (con `sales:create`) |
| `sales:create` | `chatbot-api.controller.ts:163`; `checkout.controller.ts:186` |
| `sales:read` | `chatbot-api.controller.ts:266` |
| `sales:write` | `chatbot-api.controller.ts:205`, `:274`, `:318`; `pay-in-store.controller.ts:37` |
| `payment-details:read` | `chatbot-api.controller.ts:339` |
| `media:read` / `media:write` | `src/conversations/presentation/bot-media.controller.ts:103` / `:71` |
| `conversation:write` | `bot-conversation.controller.ts:43`; `src/chatbot-requests/presentation/live-conversation.controller.ts:264` |
| `feed:read` / `feed:ack` | `src/chatbot-requests/presentation/bot-feed.controller.ts:61`, `:93` / `:111` |
| `requests:create` | `bot-requests.controller.ts:58`; `bot-scheduling.controller.ts:63` |
| `requests:read` | `bot-scheduling.controller.ts:51`; `live-conversation.controller.ts:287`, `:309`; `bot-recovery.controller.ts:35` |
| `requests:cancel` | `bot-requests.controller.ts:78` |
| `human-decisions:create` / `:read` / `:ack` | `src/human-decisions/presentation/bot-restock-intake.controller.ts:181` / `bot-restock-poll.controller.ts:150` / `bot-application-outcome.controller.ts:146` |
| `pets:read` / `pets:write` / `pets:delete` | `src/customer-pets/presentation/bot/customer-pets-bot.controller.ts:72` / `:87`, `:106`, `:123`, `:144` / `:161` |
| `backorders:create` / `:read` / `:cancel` | `src/backorders/presentation/backorders-bot.controller.ts:59` / `:90`, `:112` / `:128` |

## 6. `.tmp/chatbot-sim.json`

```jsonc
{
  "tenantId": "…", "tenantSlug": "centro", "branchName": "Sucursal Centro",
  "credential": { "id": "…", "name": "chatbot-sim", "rawKey": "svc_…", "scopes": ["…26…"] },
  "cashierUserId": "…", "cashierEmail": "bot.chatbot-sim@houndfe.com",
  "customer": { "id": "…", "phoneCountryCode": "52", "phone": "5590017701",
                "address": { "id": "…", "version": "…", "zipCode": "03100" },
                "pets": [{ "id": "…", "name": "Canela", "species": "DOG" }, …] },
  "products": { "simple": {…}, "variants": { "variants": [{ "id", "name", "quantity" }] },
                "bulk": { "presentations": [{ "id", "name", "baseQuantity", "priceCents" }], "stock": 3000 },
                "outOfStock": {…}, "promo": {…}, "backorderWaiting": {…}, "backorderReserved": {…} },
  "promotion": { "id": "…", "title": "…" },
  "paymentDetailId": "…",
  "backorders": { "waiting": { "id", "folio", "status", "decisionId", "productId" },
                  "reserved": { …, "reservedUntil": "…" } },
  "sales": { "delivery-unpaid": { "id", "folio", … }, "pickup-unpaid": {…},
             "pickup-pay-in-store": { …, "holdExpiresAt": "…" }, "paid-pending-delivery": {…},
             "receipt-under-review": { …, "receiptId": "…" } },
  "storage": { "kind": "minio", "port": 9010 }
}
```

## 7. Pasos del personal (CLI)

Sí hay endpoints de personal (JWT) para todo lo que preguntó el chatbot; el CLI los llama como `manager@houndfe.com` contra **la API local que usa el chatbot** (por defecto `http://127.0.0.1:${PORT:-3000}`; cambiala con `CHATBOT_SIM_API_URL`, solo hosts locales). El login se guarda en `.tmp/chatbot-sim/staff-token.json` (0600) para no chocar con el límite de logins.

```bash
CHATBOT_SIM_API_URL=http://127.0.0.1:3010 pnpm chatbot-sim:staff <comando> …
# backend del simulador del chatbot en :3013
export CHATBOT_SIM_API_URL=http://localhost:3013
```

Sin `CHATBOT_SIM_API_URL` el CLI usa `http://127.0.0.1:${PORT:-3000}`: si tu backend del simulador corre en `:3013`, exportá la variable como arriba.

| Comando | Endpoint | Para |
| --- | --- | --- |
| `resolve-restock <decisionId> [días\|unavailable]` | `POST /human-decisions/:id/resolve` | Responder una solicitud de reposición (por defecto 7 días). El bot la ve con `GET /chatbot-api/human-decisions/:id` y, si la creó por `POST /chatbot-api/requests`, como `request.answered` en el feed. |
| `arrive <productId> <cantidad> [--variant <id>]` | `POST /inventory/adjustments` | Llegada de mercancía: el asignador aparta los pedidos `WAITING` que alcancen (`backorder.reserved`). En granel la cantidad va en kg. |
| `confirm-receipt <saleId> <receiptId> [centavos]` | `POST /sales/:id/receipts/:receiptId/confirm` | Confirmar un comprobante (por defecto, el saldo de la venta). |
| `reject-receipt <saleId> <receiptId> [motivo…]` | `POST /sales/:id/receipts/:receiptId/reject` | Rechazarlo con un motivo para el cliente. |
| `show <requestId>` | `GET /chatbot-requests/:id` | Ver una solicitud (versión, sesión en vivo). |
| `claim <requestId>` | `POST /chatbot-requests/:id/claim` | Tomar una solicitud; en una conversación abre la sesión en vivo (`conversation.started`). |
| `release <requestId>` | `POST /chatbot-requests/:id/release` | Soltarla. No aplica a una conversación en vivo (el backend responde `422 ACTION_NOT_ALLOWED`; se cierra con `finish`). |
| `message <requestId> <texto…>` | `POST /chatbot-requests/:id/messages` | Mensaje del personal en la conversación; requiere que el bot haya confirmado la sesión (`session-ack STARTED`). |
| `reply <requestId> <texto…>` | `POST /chatbot-requests/:id/reply` | Responder una duda (`UNKNOWN_QUESTION`). |
| `finish <requestId> <nota…>` | `POST /chatbot-requests/:id/finish` | Cerrar una conversación o queja (`conversation.ended`). |
| `set-cancel-mode <modo> [umbralCentavos\|null] [--reminder-hours N]` | `GET` + `PUT /tenants/:id/pos-settings` | Modo de cancelación del bot en Centro: `INSTANT` (alias `IMMEDIATE`), `ALWAYS_APPROVAL` o `APPROVAL_ABOVE_THRESHOLD` (pide umbral; lo pagado ≥ umbral pide aprobación). `null` quita el umbral; `--reminder-hours` 1–168. Imprime los valores previos y **el comando listo para restaurarlos**. Solo las ventas **con pagos** piden aprobación. |
| `approve-cancellation <requestId\|S-folio\|folioVenta> [--reason <nota>]` | `POST /chatbot-requests/:id/resolve` (`APPROVE_CANCELLATION`) | Aprueba una solicitud `CANCELLATION`: la venta se cancela (`canceledVia: BOT`) y el bot recibe `sale.cancel_approved`. |
| `reject-cancellation <requestId\|S-folio\|folioVenta> "<motivo cliente>" [--reason <nota>]` | `POST /chatbot-requests/:id/resolve` (`REJECT_CANCELLATION`) | La rechaza: la venta sigue y el bot recibe `sale.cancel_rejected` con `customerReason` (1–300). `--reason` es la nota interna (por defecto «Rechazado desde el simulador del chatbot»). |
| `remind-cancellation <requestId\|S-folio>` | `GET /chatbot-requests/…` + **BD local** (no hay ruta) | Fuerza el recordatorio sin esperar las horas: pone `sale_cancellation_requests."nextReminderAt"` en el pasado. El barrido de la API (cada 30 s, con el de apartados) lo manda en su siguiente ciclo: aviso al equipo y, **solo con el primer recordatorio**, `sale.cancel_still_pending` al bot. |
| `settle-refund <refundId\|folioVenta> [--amount <centavos>] [--method <método>] [--reference <texto>]` | `GET /sales/refunds?q=…` + `POST /sales/refunds/:id/settlements` | Liquida un reembolso. Con folio de venta busca su reembolso abierto (`q`); por defecto paga **todo lo pendiente** (`remainingCents`) con `bank_transfer` (también `cash`, `card_credit`, `card_debit`, `transfer`, `voucher`, `other`, `credit`; `store_credit` no). Manda `Idempotency-Key` y `settledAt` = ahora, e imprime el estado antes/después. En una venta del bot, cuando el pendiente llega a 0 el bot recibe `refund.settled` (una vez por reembolso; los pagos parciales no lo mandan). |
| `cancel-sale <saleId\|folio> [--reason <motivo>] [--note <nota>]` | `POST /sales/:id/cancel` | Cancelación del personal desde el POS (`canceledVia: POS`). Motivo por defecto `CUSTOMER_REQUEST` (también `ORDER_ERROR`, `OUT_OF_STOCK`, `DUPLICATE_SALE`, `OTHER`). En una venta del bot (o con una solicitud `CANCELLATION` abierta) el bot recibe `sale.canceled_by_staff`. |

**Cancelaciones (doc 74, contrato `sale-cancel-bot-contract.md`).**

- **Folios.** `S-000123` es el folio de la solicitud (búsqueda `q` de la bandeja). Cualquier otro texto se toma como folio de la venta (`A-202612-000044`): se busca la solicitud `CANCELLATION` **abierta** de esa venta (`decision.saleFolio`). En `cancel-sale` el folio se resuelve con `GET /sales?folio=…`.
- **Resolver** lee `expectedVersion` de `GET /chatbot-requests/:id`, manda `Idempotency-Key` y reclama implícitamente una solicitud `NEW` (doc 12); no hace falta `claim`.
- **Permiso `approve:SaleCancellation`.** Una base sembrada antes de T2 no se lo da al Manager y el resolve responde `403 INSUFFICIENT_PERMISSIONS`. Opciones: correr con `CHATBOT_SIM_MANAGER_EMAIL=admin@houndfe.com`, o darle el permiso con `node scripts/ops/grant-sale-cancel-permissions.cjs` (sin `--apply` solo muestra el plan) y volver a iniciar sesión (borrá `.tmp/chatbot-sim/staff-token.json` si el token guardado no lo trae).
- **`remind-cancellation`** busca la solicitud por la API (id / `S-folio`) y escribe en la base local con el mismo candado del seed (`assertSafeTarget`: rechaza `NODE_ENV=production` y hosts que no sean locales). La base es la `DATABASE_URL` del `.env` del repo (la que lee la API; local `:5434`): una `DATABASE_URL` heredada del shell **se ignora** con un aviso (p. ej. la del Postgres propio del chatbot, `:55432`, que provocaba `relation "chatbot_requests" does not exist`). Para otra base usá `CHATBOT_SIM_DATABASE_URL=…`. Antes de escribir comprueba que la fila de la base coincide con la de la API (id y folio); si no, se detiene con `la base host:puerto/bd no es la de la API …` (nunca imprime credenciales). Solo sirve con la solicitud `NEW` / `IN_PROGRESS`; requiere la API levantada.
- **No dejes la sucursal en otro modo:** al terminar, corré el comando de restauración que imprime `set-cancel-mode` (por defecto `set-cancel-mode INSTANT null --reminder-hours 24`).

Flujo de prueba completo (venta pagada `paid-pending-delivery`):

```bash
export CHATBOT_SIM_API_URL=http://localhost:3013
pnpm chatbot-sim:staff set-cancel-mode ALWAYS_APPROVAL --reminder-hours 1
# el bot pide cancelar → 202 con requestId / requestFolio (S-000059)
pnpm chatbot-sim:staff remind-cancellation S-000059          # ≤ 30 s: sale.cancel_still_pending
pnpm chatbot-sim:staff reject-cancellation S-000059 "Tu pedido ya sale hoy."   # sale.cancel_rejected
# el bot vuelve a pedirla → S-000060
pnpm chatbot-sim:staff approve-cancellation A-202612-000044  # sale.cancel_approved
pnpm chatbot-sim:staff settle-refund A-202612-000044 --reference SPEI-123   # refund.settled
pnpm chatbot-sim:staff cancel-sale A-202612-000041           # sale.canceled_by_staff
pnpm chatbot-sim:staff set-cancel-mode INSTANT null --reminder-hours 24
```

Las cancelaciones consumen escenarios del seed: `pnpm seed:chatbot-sim` los repone.

Otros pasos del personal sin comando: recepción de compras `POST /procurement/goods-receipts`, cancelar un pedido por reposición `POST /backorders/:id/cancel`, mover/vencer un apartado `PATCH /sales/:id/hold` y `POST /sales/:id/hold/expire`, cobrar `POST /sales/:id/payments`.

## 8. Pruebas

```bash
node --test 'scripts/chatbot-sim/*.test.cjs'
```

Sin base ni red: scopes (contra `src/`), claves de idempotencia, planes de credencial / ajustes / origen / stock, cuerpos de producto, cuándo un escenario sigue vigente y el parser del CLI (incluidos los comandos de cancelación: modos y alias, folios, cuerpo del `PUT` de `pos-settings`, comando de restauración y cuerpo del resolve; `settle-refund`: opciones, elección del reembolso por folio, cuerpo de la liquidación; y qué base usa `remind-cancellation`).
