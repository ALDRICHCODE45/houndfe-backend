# 66 — Recordatorios de pago de pedidos del bot (S1–S5)

Fuente: `odd/tasks/payment-reminders.md` T1 (S1–S5). Contrato con el chatbot: `docs/proposals/chatbot-s24-s25-expiration-link-payment-reminders.md`, sección «Exact wire contract (v0.3)» (manda sobre las secciones anteriores). Decisiones del dueño (2026-12-08): D1 «Plazo corto por sucursal», D2 «Apagados; los prendo yo», D3 «Solo los nuevos».

**Estado:** hecho en la rama local `feat/payment-reminders`. **Sin push, sin deploy.**
Hay una migración nueva (`20261220000000_payment_reminders`), solo aditiva. Los recordatorios nacen **apagados** en todas las sucursales.

---

## 1. Resumen

| # | Qué | Para quién |
|---|---|---|
| 1 | Cada venta confirmada por el bot guarda un **plazo de pago** (`paymentDueAt`) = confirmación + `paymentDeadlineHours` de la sucursal (48 h por defecto). El `dueDate` de crédito de 15 días **no cambia**. | Backend / bot |
| 2 | Un barrido emite el ítem de feed **`sale.payment_reminder`** (máximo 2 por venta: `AFTER_ORDER` y `BEFORE_DUE`). | Bot |
| 3 | `GET /chatbot-api/checkouts/status` (succeeded) y el historial de pedidos traen `paymentDueAt` y `paymentState` (lectura en vivo). | Bot |
| 4 | Dos campos nuevos en la configuración de «Atención del chatbot»: `paymentDeadlineHours` y `paymentRemindersEnabled`. | POS (pantalla de configuración) |

---

## 2. POS: pantalla de configuración «Atención del chatbot»

Mismos endpoints y mismos permisos que hoy. **No hay endpoint nuevo ni permiso nuevo.**

| Endpoint | Permiso | Cambio |
|---|---|---|
| `GET /chatbot-settings` | `read:ChatbotSettings` | Responde además `paymentDeadlineHours` y `paymentRemindersEnabled`. |
| `PUT /chatbot-settings` | `read:ChatbotSettings` + `update:ChatbotSettings` | Acepta los dos campos (opcionales). |
| `POST /chatbot-settings/apply-to-all-tenants` | sin cambio | **No copia** estos dos campos: son por sucursal (D1, D2). |

### 2.1 Campos

| Campo | Tipo | Default | Regla |
|---|---|---|---|
| `paymentDeadlineHours` | entero | `48` | De **1 a 720** (30 días). Horas que tiene el cliente para pagar un pedido del bot. |
| `paymentRemindersEnabled` | booleano | `false` | Interruptor de la sucursal. Apagado: no se manda ningún recordatorio de pago. |

- Sin fila de configuración (sucursal en defaults, `version: 0`), el `GET` responde `48` y `false`.
- En el `PUT` los dos son **opcionales**: si no vienen (o vienen `null`) se **conserva** lo guardado. Un cliente viejo que no los conoce no los resetea.
- Cambiar cualquiera de los dos es un cambio real: sube `version` (CAS de `expectedVersion`, igual que los demás campos) y queda en la auditoría (`changed` lista el campo).
- El cambio de `paymentDeadlineHours` aplica **solo a ventas que se confirmen después**. Las ventas ya confirmadas conservan su `paymentDueAt`.

### 2.2 Errores (forma de siempre)

| Caso | Respuesta |
|---|---|
| `paymentDeadlineHours` fuera de 1..720 (p. ej. `0`, `721`) | **400** `VALIDATION_ERROR`, `reason: "INVALID_CHATBOT_SETTINGS"`, `fieldErrors` contiene `{ "path": "paymentDeadlineHours", "code": "OUT_OF_RANGE" }`. No se guarda nada. |
| `paymentDeadlineHours` no entero (`1.5`, `"48"`) | **400** de forma (DTO), con `fieldErrors` en `paymentDeadlineHours`. |
| `paymentRemindersEnabled` no booleano (`"yes"`) | **400** de forma (DTO), con `fieldErrors` en `paymentRemindersEnabled`. |
| Sin `update:ChatbotSettings` | **403** `INSUFFICIENT_PERMISSIONS`. |

### 2.3 Sugerencia de UI

- Sección «Recordatorios de pago» con un interruptor («Enviar recordatorios de pago por WhatsApp») y un número «Plazo para pagar (horas)».
- Texto de ayuda: «Se manda un recordatorio 3 horas después del pedido y otro 24 horas antes del plazo (este último solo si el plazo es de más de 24 horas; con plazos de hasta 27 horas se manda uno solo, a las 3 horas). Ningún recordatorio sale antes de las 3 horas, y con un plazo de 3 horas o menos no sale ninguno. No aplica a pedidos de pago en tienda.»

---

## 3. Bot: contrato

### 3.1 Qué ventas reciben recordatorio

Una venta es candidata si cumple **todo**:

- `channel ONLINE`, `status CONFIRMED`, `paymentStatus CREDIT`, `paidCents = 0`;
- sin comprobante `PENDING` (`receipt_evidences`);
- **no** es pago en tienda (sin `paymentIntent`, sin `holdExpiresAt`);
- tiene cliente;
- tiene `paymentDueAt` (D3: solo ventas confirmadas después del release; las pendientes de antes nunca reciben recordatorio);
- la sucursal tiene `paymentRemindersEnabled = true`.

### 3.2 Cuándo

| `kind` | Se emite | Condición |
|---|---|---|
| `AFTER_ORDER` | confirmación + 3 h | todavía no se mandó ninguno |
| `BEFORE_DUE` | `paymentDueAt` − 24 h, **pero nunca antes de confirmación + 3 h** | solo si el plazo de la venta es **mayor a 24 h** |

- **Ningún recordatorio sale antes de las 3 h** de confirmado el pedido.
- Máximo **dos** por venta, nunca una ráfaga: si cuando toca `BEFORE_DUE` el `AFTER_ORDER` no salió (por ejemplo, el interruptor estaba apagado), sale **solo** `BEFORE_DUE`.
- Plazo de **más de 24 h y hasta 27 h** (p. ej. 25 h): `paymentDueAt − 24 h` caería antes de las 3 h. En ese caso sale **un solo** recordatorio, `BEFORE_DUE`, a las **3 h**; `AFTER_ORDER` no sale. Con 28 h o más salen los dos (con 48 h: `AFTER_ORDER` a las 3 h y `BEFORE_DUE` a las 24 h, sin cambios).
- Pasado `paymentDueAt` ya no sale ninguno. El barrido cierra esas ventas (etapa 2) **con el interruptor prendido o apagado**: prenderlo después del plazo no manda nada para ellas.
- Con el interruptor apagado no sale nada y no se avanza nada **antes del plazo**: si se prende antes de `paymentDueAt`, se manda lo que toque **desde ese momento**.
- Un comprobante `PENDING` pausa los recordatorios; si se rechaza, la venta vuelve a ser candidata.
- Un ítem ya encolado **no se retira** aunque la venta se pague o se cancele después: el bot re-verifica antes de mandar (§3.5).

### 3.3 Ítem de feed `sale.payment_reminder`

Mismo sobre que `sale.pickup_*`: `requestId: null`, `saleId` arriba, `type`, `deliveryId`, campos de cursor, `notBefore: null`, `expiresAt: null`.

```ts
payload: {
  saleId: string;                 // uuid, igual al saleId de arriba
  folio: string | null;           // null solo si la venta no tiene folio
  totalCents: number;             // entero
  dueAt: string;                  // ISO-8601 UTC = Sale.paymentDueAt; nunca null
  conversationRef: string | null; // resuelto al encolar, como en pickup
  kind: 'AFTER_ORDER' | 'BEFORE_DUE';
}
```

- Sin campo de versión: hay **a lo más un ítem por venta y `kind`** (índice único `(tenantId, saleId, type, payload->>'kind')`).
- `conversationRef` es el chat del teléfono del cliente; `null` cuando no tiene chat o tiene más de uno (el bot usa su propio mapeo o ACKea `STALE`).
- Se re-sirve por `saleUndeliveredResumeAfter` después de un `410`, como los demás ítems de venta. No aparece en `pending-deliveries`.

### 3.4 ACK (`POST /chatbot-api/deliveries/:id/outcome`)

| Outcome | ¿Permitido? |
|---|---|
| `PROVIDER_ACCEPTED` (con `providerMessageId`) | sí |
| `DELIVERY_UNKNOWN` | sí |
| `STALE` | sí |
| `DEFERRED_WINDOW_CLOSED`, `DEFERRED_HUMAN_SESSION` | **no**: `422 OUTCOME_NOT_ALLOWED`, igual que todos los ítems de venta (`sale.pickup_*`) |
| `PROVIDER_REJECTED` | no: `422 OUTCOME_NOT_ALLOWED` (solo para ítems de backorder) |

> **Nota de versión:** el texto v0.3 enviado al chatbot dice «rejected with 400, as for every sale item». Lo que hace el backend para **todos** los ítems de venta, desde pay-in-store, es **422 `OUTCOME_NOT_ALLOWED`** (contrato `docs/chatbot-handoff/pay-in-store-hold-bot-contract.md`). Este tipo sigue esa misma regla. Un ítem rechazado no queda grabado: el bot puede mandar después un ACK válido.

Fuera de la ventana de 24 h, `AFTER_ORDER` se ACKea `STALE`. `BEFORE_DUE` usa la plantilla aprobada (su `{{3}}` = `dueAt`), así que no necesita diferirse.

### 3.5 Re-verificación antes de mandar

El bot manda el recordatorio **solo si `paymentState` es `PENDING`**; si no, ACKea `STALE`.

**`GET /chatbot-api/checkouts/status`** (con `X-Idempotency-Key` del checkout), solo en `status: "succeeded"`, dos campos nuevos arriba, junto a `hold`:

```json
{
  "status": "succeeded",
  "checkout": { "...": "recibo de creación, idéntico byte a byte" },
  "hold": null,
  "paymentDueAt": "2026-12-12T15:00:00.000Z",
  "paymentState": "PENDING"
}
```

**Historial de pedidos** `GET /chatbot-api/customers/by-phone/:phone/orders?phoneCountryCode=52` (scope `customers:read`): cada pedido gana los mismos dos campos arriba, con los mismos tipos. Todos los demás campos quedan igual (después se sumó, aditivo, `fulfillmentMode: 'DELIVERY' | 'PICKUP' | null`; ver `docs/chatbot-handoff/customer-pets-bot-contract.md` §6.1). Es la lectura que usa el bot para los pedidos a domicilio (que no guardan `checkoutKey`).

| Campo | Tipo | Notas |
|---|---|---|
| `paymentDueAt` | `string \| null` | ISO. `null` para ventas confirmadas antes del release o de pago en tienda. |
| `paymentState` | `'PENDING' \| 'RECEIPT_PENDING' \| 'PARTIALLY_PAID' \| 'PAID' \| 'CANCELED'` | Lectura en vivo, en cada llamada. |

Precedencia de `paymentState`: `CANCELED` > `PAID` > `PARTIALLY_PAID` > `RECEIPT_PENDING` > `PENDING`.

- `CANCELED`: venta cancelada.
- `PAID`: `paymentStatus PAID`.
- `PARTIALLY_PAID`: algo pagado sin completar.
- `RECEIPT_PENDING`: sin pagos y con un comprobante `PENDING`.
- `PENDING`: lo demás (sin pagos, sin comprobante pendiente).

**Ojo con el historial:** sigue listando solo pedidos `CONFIRMED`, los 5 más recientes (como antes). Un pedido **cancelado ya no aparece** y uno viejo puede quedar fuera de los 5. Si el pedido del recordatorio no está en el historial, el bot debe tratarlo como «ya no `PENDING`» y ACKear `STALE`.

### 3.6 Pago en tienda

El pago en tienda se declara **después** de confirmar (`PATCH /chatbot-api/sales/:saleId/payment-intent`). Ese PATCH ahora **borra** `paymentDueAt`, y el barrido además re-verifica el apartado. Una venta de pago en tienda solo recibe `sale.pickup_reminder`, nunca `sale.payment_reminder`. Si el bot marca pago en tienda después de que ya salió un `AFTER_ORDER` (más de 3 h tarde), el ítem ya encolado no se retira: `paymentDueAt` vuelve `null` en las lecturas.

**Regla del re-chequeo (verificación M1):** el bot manda un `sale.payment_reminder` solo si, en la lectura en vivo, `paymentState === 'PENDING'` **y** `paymentDueAt !== null`. Si cualquiera de las dos falla (incluido el caso de pago en tienda, donde `paymentState` sigue en `PENDING` pero `paymentDueAt` es `null`), el bot hace ACK `STALE`.

---

## 4. Orden de deploy

1. El bot acepta `sale.payment_reminder` y despliega su re-verificación (`STALE`).
2. El backend despliega columnas, índices, barrido y campos de lectura, con el interruptor apagado. **Desplegar en horario de poco tráfico:** el `CREATE INDEX` sobre `sales` toma un candado `SHARE` durante toda la construcción (recorre la tabla completa) y mientras tanto **toda escritura de ventas espera** (cobros, pagos, cancelaciones, checkouts del bot); las lecturas siguen. No se puede usar `CREATE INDEX CONCURRENTLY` porque Prisma corre cada migración dentro de una transacción y `CONCURRENTLY` no se permite ahí. `lock_timeout` (5 s) solo limita la espera para tomar el candado, no la construcción.
3. El dueño prende el interruptor por sucursal desde la pantalla de configuración.
