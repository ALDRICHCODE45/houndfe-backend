# 74 — Cancelaciones del bot, aprobaciones, reembolsos y saldo a favor

**Estado:** **T1, T2, T3 y T4 implementados** en la rama `feat/bot-sale-cancel` (sin publicar todavía; ver «Diferencias con el contrato (T1)», «(T2)», «(T3)» y «(T4)» al final), incluida la conversión de saldo a transferencia (§8.3). Tarea `odd/tasks/bot-sale-cancel.md` (S1–S13, decisiones L1–L4), rama `feat/bot-sale-cancel`, fases T1–T4 (§12). El lado del bot está en `docs/chatbot-handoff/sale-cancel-bot-contract.md`; los dos documentos usan los mismos nombres y valores. Parte de lo existente: reembolsos y pagos de reembolso (doc 06), bandeja de solicitudes (docs 11, 12, 14), avisos (doc 13), configuración del POS (docs 70, 72), clientes (doc 31).
**Por qué:** el cliente puede cancelar por WhatsApp pedidos sin pagar y pagados no enviados (L1); el equipo gestiona el reembolso desde el POS y el cliente recibe aviso cuando se le paga (L4).
**Criterio del dueño:** cancelación pagada, deducciones configurables por sucursal; el cliente elige el destino (cuenta o saldo a favor); pantalla en el POS y aviso al cliente. Con los valores por defecto **las cancelaciones del bot siguen como hoy** (al momento, sin deducciones).

Marcas: **(a confirmar en implementación)** = propuesta que el backend verifica al construir; **(abierto)** = falta una decisión del dueño o del frontend (lista en §13).

## 1. Conceptos

| Concepto | Qué es |
|---|---|
| **Reembolso** (`SaleRefund`) | Dinero que la sucursal le debe a un cliente. Desde T1 hay **uno por venta cancelada** (antes, uno por pago; los viejos se quedan como están). También lo crea una conversión de saldo a favor a transferencia (§8.5) |
| **Bruto / deducciones / neto** | Bruto = lo pagado. Deducciones = envío pagado, porcentaje o ajuste manual (§5.4). Neto = bruto − deducciones |
| **Deducción esperada / aplicada** | `expectedDeductions` = lo que **calcula** la política de la sucursal para una cancelación (sugerencia, se muestra prellenada: vista previa de la cancelación del POS §3.2, `refundPreview` de la solicitud `CANCELLATION` §4.1). `deductions` = lo **aplicado** (en el reembolso, y en la solicitud después de que el personal lo edite). Cambiar lo esperado pide `update:RefundDeduction` y un motivo (L6) |
| **Pagado / pendiente** | `settledCents` = lo ya devuelto (pagos de reembolso, append-only, doc 06). `remainingCents` = neto − pagado |
| **Destino** | Adónde va el dinero: `BANK_TRANSFER` (CLABE + titular) o `STORE_CREDIT` (saldo a favor). `null` = sin destino (cancelaciones del POS que se pagan en mostrador, reembolsos viejos) |
| **Saldo a favor** | Saldo por cliente, en un libro de movimientos. **No vence.** Se usa como forma de pago fija en el POS y en el bot; no en el catálogo público |
| **Canal de cancelación** (`Sale.canceledVia`) | `BOT` (el cliente por WhatsApp, también al aprobarse su solicitud), `POS` (el personal, incluido «Vencer apartado ahora»), `SYSTEM` (barrido del apartado). `null` en cancelaciones anteriores a T1 |
| **Aprobación** | Solicitud del chatbot de subtipo **`CANCELLATION`** en la bandeja «Solicitudes» cuando la sucursal exige aprobar la cancelación pagada del bot (§4) |

- **Motivo de la cancelación del bot:** `CUSTOMER_REQUEST` con `canceledVia: "BOT"`. **No** se agrega un motivo nuevo: el canal ya lo distingue (decisión).
- El dueño pidió llamarlas **deducciones**: en la API el campo es `deductions[]` (no `discounts[]`, para no confundirlas con los descuentos de la venta) (decisión).

## 2. Configuración por sucursal (T2)

Cuatro campos nuevos en la configuración del POS que ya existe (misma pantalla, mismos permisos):

| Método | Ruta | Permiso |
|---|---|---|
| GET | `/tenants/:tenantId/pos-settings` | `read:PosSettings` |
| PUT | `/tenants/:tenantId/pos-settings` | `update:PosSettings` |

```json
{
  "…": "campos de los docs 70 y 72",
  "botCancelMode": "INSTANT",
  "botCancelApprovalThresholdCents": null,
  "botCancelApprovalReminderHours": 24,
  "refundDeductionPolicy": { "type": "NONE", "percent": null },
  "updatedAt": null
}
```

| Campo | Valores | Por defecto |
|---|---|---|
| `botCancelMode` | `INSTANT` · `APPROVAL_ABOVE_THRESHOLD` · `ALWAYS_APPROVAL` | `INSTANT` (igual que hoy) |
| `botCancelApprovalThresholdCents` | entero ≥ 0, o `null` | `null` |
| `botCancelApprovalReminderHours` | entero 1–168 | `24` |
| `refundDeductionPolicy` | `{ "type": "NONE" \| "SHIPPING" \| "PERCENT", "percent": número 0.01–100 o null }` | `{ "type": "NONE", "percent": null }` |

- **Qué pide aprobación:** solo cancelaciones **del bot** de ventas **con pagos**. `INSTANT`: nunca. `ALWAYS_APPROVAL`: siempre. `APPROVAL_ABOVE_THRESHOLD`: cuando **lo pagado ≥ el umbral** (exactamente igual al umbral pide aprobación). Una venta sin pagos se cancela siempre al momento. Las cancelaciones del personal nunca piden aprobación.
- **Recordatorio:** una solicitud pendiente **nunca vence** ni se decide sola (dueño). Cada `botCancelApprovalReminderHours` sin decisión, un aviso al equipo (§9), **repetido** cada X horas hasta que se resuelva (L6). El bot le dice al cliente «sigue en revisión» **solo la primera vez**.
- **Deducciones (L6):** `NONE`, sin deducción; `SHIPPING`, se descuenta el envío cobrado en la venta (hasta lo pagado); `PERCENT`, se descuenta `percent` % de lo pagado (redondeo al centavo, mitad hacia arriba). La política calcula una **deducción esperada para toda cancelación, del bot y del POS** (T2): se muestra prellenada (vista previa del POS §3.2, solicitud `CANCELLATION` §4.1, reembolso §5.1) y se aplica tal cual salvo que alguien con `update:RefundDeduction` la cambie con motivo (al cancelar en el POS §3, al aprobar §4.2 o después en el reembolso §5.4). «Automático» = sin pedir autorización ni abrir solicitud; nunca «sin poder modificarla».
- **PUT:** los cuatro son opcionales; ausente = se conserva (como doc 72). `botCancelApprovalThresholdCents: null` quita el umbral. `botCancelMode: null`, `botCancelApprovalReminderHours: null` y `refundDeductionPolicy: null` → `400`. `APPROVAL_ABOVE_THRESHOLD` con umbral `null` (lo que quede guardado tras el PUT) → `400`. `percent` es obligatorio con `PERCENT` y debe ser `null` con los otros tipos (`400`).

Textos sugeridos (sección «Cancelaciones y reembolsos»): «Cancelaciones pagadas por WhatsApp: cancelar al momento / pedir aprobación desde un monto / pedir siempre aprobación», «Monto desde el que se pide aprobación (pagado)», «Recordar una aprobación pendiente después de (horas)», «Al reembolsar: no descontar / descontar el envío pagado / descontar un porcentaje».

## 3. Cancelación desde el POS (`POST /sales/:id/cancel`)

Misma ruta, mismo permiso (`delete:Sale`), mismo cuerpo (`reason`, `cancelNote`), más:

| Cambio | Fase |
|---|---|
| La venta guarda `canceledVia: "POS"` | T1 |
| **Venta a crédito con abonos:** se devuelve lo abonado (hoy se devolvía 0). Aplica a todo origen | T1 |
| **Un reembolso por venta** (antes uno por pago) | T1 |
| **Comprobantes pendientes** de la venta pasan a `REJECTED` con motivo `SALE_CANCELED` y su solicitud se cierra (§3.1) **(a confirmar en implementación)** | T1 |
| Si la venta la creó el bot, el cliente recibe aviso por WhatsApp | T1 |
| Si había una solicitud `CANCELLATION` abierta de esa venta, se cierra `CANCELLED` con motivo `SALE_CANCELED` **(abierto, §13-6)** | T2 |
| Campo opcional `refundDestination` (`{type: "BANK_TRANSFER", clabe, holderName}` o `{type: "STORE_CREDIT"}`, mismas reglas que §5.5). Sin él, el reembolso queda sin destino y se paga en mostrador como hoy | T3 (`STORE_CREDIT`: T4) |
| Campo opcional `deductions[]` (§3.2): sin él se aplican las `expectedDeductions` de la política tal cual | T2 |

- La respuesta de siempre gana `canceledVia` y `refund` (`refundId`, `grossCents`, `deductions`, `netCents`, `remainingCents`, `destination`). `refundedCents` se queda (= bruto).
- **Lecturas de la venta:** `GET /sales/:id` y las filas de `GET /sales` ganan `canceledVia` (`null` si no está cancelada o es anterior a T1). Etiquetas: `BOT` «Cancelada por el cliente (WhatsApp)», `POS` «Cancelada en el POS», `SYSTEM` «Cancelada por el sistema».

### 3.1 Comprobante pendiente en una venta cancelada (implementado en T1)

Al cancelar (POS, bot o sistema), cada comprobante `PENDING` pasa a `REJECTED` con `rejectionReason: "SALE_CANCELED"` (sin texto para el cliente). Si alguien estaba atendiendo su solicitud, recibe el aviso de solicitud cerrada (`REQUEST_CANCELLED`, doc 13). En la revisión de comprobantes (doc 08) aparece rechazado con ese motivo; su solicitud `TRANSFER_RECEIPT` se cierra `CANCELLED` (`SALE_CANCELED`) y sale de la bandeja. Ese dinero no cuenta como pagado: si el cliente sí transfirió, se resuelve con un ajuste de saldo a favor (§8.4) o un reembolso por conversión (§8.5) **(abierto, §13-7)**. Texto sugerido en la revisión: «Rechazado automáticamente: la venta se canceló».

### 3.2 Vista previa y deducciones al cancelar desde el POS (T2, L6)

**`GET /sales/:id/cancel-preview`** — permiso: el de cancelar en el POS (`delete:Sale`). Para prellenar el diálogo de cancelación:

```json
{
  "cancellable": true,
  "cancelBlockReason": null,
  "paidCents": 89800,
  "expectedDeductions": [ { "kind": "SHIPPING", "amountCents": 9900, "percent": null } ],
  "expectedNetCents": 79900,
  "policy": { "type": "SHIPPING", "percent": null }
}
```

| Campo | Qué es |
|---|---|
| `cancellable`, `cancelBlockReason` | si `POST /sales/:id/cancel` pasaría ahora. `cancelBlockReason`: `CANCELED`, `NOT_CONFIRMED`, `SHIPPED`, `DELIVERED` (pedidos; una venta de mostrador entregada **sí** se cancela en el POS), `SHIPMENT_ACTIVE` o `null` |
| `paidCents` | lo pagado (el bruto del reembolso) |
| `expectedDeductions[]` | `{kind: SHIPPING \| PERCENT, amountCents, percent?}` calculadas con la política vigente (§2); `[]` con `NONE` o sin pagos |
| `expectedNetCents` | `paidCents − Σ expectedDeductions` (nunca < 0) |
| `policy` | `{type: NONE \| SHIPPING \| PERCENT, percent?}` de la sucursal |

**`POST /sales/:id/cancel`** gana `deductions[]` opcional: `{kind: SHIPPING | PERCENT | MANUAL, amountCents, percent?, reason}` (máx. 5).

- **Omitido** → se aplican las `expectedDeductions` tal cual (sin permiso extra).
- **Distinto de las esperadas** (otro monto, otra lista, quitar o agregar) → pide **`update:RefundDeduction`** (`403 REFUND_DEDUCTION_FORBIDDEN` sin él) y un `reason` (1–500) en cada deducción cambiada o agregada (`400 REFUND_DEDUCTION_REASON_REQUIRED`). Mandar exactamente las esperadas equivale a omitirlo.
- Mismas reglas de monto que §5.4 (`422 DEDUCTIONS_EXCEED_GROSS`).
- La misma edición después, sobre el reembolso: `PATCH /sales/refunds/:id/deductions` (§5.4, mismo permiso).

Textos sugeridos: «Deducción sugerida por la sucursal: envío $99.00» · botón «Modificar» (solo con el permiso) · «Motivo del cambio».

## 4. Aprobaciones de cancelación: subtipo `CANCELLATION` en «Solicitudes» (T2)

Cuando la sucursal exige aprobación (§2), el `POST /chatbot-api/sales/:id/cancel` del bot **no cancela**: crea una solicitud del chatbot `kind: "DECISION"`, `subtype: "CANCELLATION"` y responde `202` al bot con su `requestId`. No hay pantalla nueva: es una fila más de la bandeja (doc 14), con reclamar / liberar / reasignar y los eventos en tiempo real de siempre (doc 17).

### 4.1 La solicitud

- `summary`: «Cancelación de A-2612-000031 · pagado $898.00».
- Cliente siempre vinculado (el de la venta). `conversationRef` del cliente cuando existe.
- En `GET /chatbot-requests/:id`, `decision` para este subtipo:

```json
{
  "subtype": "CANCELLATION",
  "saleId": "uuid",
  "saleFolio": "A-2612-000031",
  "reason": "CUSTOMER_REQUEST",
  "saleTotalCents": 89800,
  "salePaidCents": 89800,
  "saleStatus": "CONFIRMED",
  "deliveryStatus": "PENDING",
  "deliveryMethod": "OWN_ROUTE",
  "fulfillmentMode": "DELIVERY",
  "cancellable": true,
  "cancelBlockReason": null,
  "refundPreview": {
    "grossCents": 89800,
    "expectedDeductions": [ { "kind": "SHIPPING", "amountCents": 9900, "percent": null } ],
    "expectedNetCents": 79900,
    "deductions": null,
    "netCents": null,
    "destination": { "type": "BANK_TRANSFER", "holderName": "Juan Pérez López", "bankName": "BBVA MEXICO", "clabeLast4": "7899" }
  },
  "reminderSentAt": null,
  "resolution": null
}
```

- `refundPreview`, `cancellable` y `cancelBlockReason` se calculan **al leer** (pueden cambiar si entran abonos, se envía el pedido o cambia la política). `expectedDeductions` / `expectedNetCents` = la sugerencia de la política; `deductions` / `netCents` = lo que el personal fijó al editar (`null` mientras no se edite: al aprobar se aplican las esperadas). `cancelBlockReason`: `SHIPPED`, `DELIVERED`, `SHIPMENT_ACTIVE`, `CANCELED`, `NOT_CONFIRMED` o `null`. Con `cancellable: false` solo tiene sentido rechazar.
- **Sin reloj de vencimiento:** estas solicitudes no tienen `overdueAt` (nunca muestran `displayStatus: "EXPIRED"`) ni los avisos SLA de reclamo/escalamiento/vencida; el recordatorio de §2 los reemplaza **(a confirmar en implementación)**.
- Estados: los de siempre (`NEW`, `IN_PROGRESS`, `RESOLVED`, `CANCELLED`). **No hay `EXPIRED`.** `CANCELLED` solo pasa si el cliente se arrepiente desde el bot (`CUSTOMER_WITHDREW`) o el personal cancela la venta desde el POS (`SALE_CANCELED`).

### 4.2 Resolver: `POST /chatbot-requests/:id/resolve`

Misma ruta y reglas del doc 12 (`Idempotency-Key` obligatorio, `expectedVersion` de la solicitud, cuerpo plano, `200 {request}`; reclamo implícito si estaba `NEW`). Acciones nuevas:

| `action` | Campos |
|---|---|
| `APPROVE_CANCELLATION` | `reason` opcional, 1–1000 caracteres (nota interna). `deductions[]` opcional (mismas reglas que §3.2): sin él se aplican las esperadas; distinto de las esperadas pide `update:RefundDeduction` + `reason` por deducción cambiada (`403 REFUND_DEDUCTION_FORBIDDEN` / `400 REFUND_DEDUCTION_REASON_REQUIRED`) |
| `REJECT_CANCELLATION` | `reason`: interno, 1–1000 caracteres, **obligatorio**; `customerReason`: 1–300 caracteres tras recortar, **obligatorio** (texto que el bot le manda al cliente) |

```json
{ "expectedVersion": 3, "action": "APPROVE_CANCELLATION" }
{ "expectedVersion": 3, "action": "REJECT_CANCELLATION", "reason": "Ya salió a ruta", "customerReason": "Tu pedido ya está en camino; te llega hoy." }
```

- **Aprobar** cancela la venta en la misma transacción (canal `BOT`, motivo del cliente, destino que dio el cliente, deducciones de la política vigente) y el bot avisa al cliente con el reembolso. Si la cancelación falla (`409 SALE_DELIVERED_CANNOT_CANCEL`, `409 SHIPMENT_ACTIVE`, `409 SALE_NOT_CANCELLABLE`), **no se escribe nada** y la solicitud sigue abierta: rechazarla.
- **Rechazar**: el pedido **sigue activo**; el bot le manda `customerReason` al cliente.
- `resolution` después: `{action, reason, customerReason?, resolvedBy, resolvedAt}`.
- El personal **no** puede cancelar la solicitud (`422 CANCEL_NOT_ALLOWED`, como toda decisión) ni unirla con otra (`MERGE` no aparece en `allowedActions`) **(a confirmar)**.
- **Permiso:** `read:ChatbotRequest` + `update:ChatbotRequest` **y** `approve:SaleCancellation` (la regla por subtipo del doc 12). Un cajero puede reclamarla pero no resolverla (`403 INSUFFICIENT_PERMISSIONS`); `allowedActions` ya lo refleja.
- Los errores del doc 12 aplican (`VERSION_CONFLICT`, `REQUEST_CLOSED`, `REQUEST_CLAIMED_BY_OTHER`, `ACTION_NOT_ALLOWED`…), más los tres de la cancelación de arriba.

### 4.3 Contadores de la bandeja

Las solicitudes `CANCELLATION` abiertas cuentan en los contadores de siempre de la bandeja (`counts`, doc 14) como cualquier subtipo. Para un indicador propio en el menú, filtrar por `subtype=CANCELLATION` **(a confirmar en implementación** que el filtro de subtipo de la bandeja cubra el nuevo valor).

Textos sugeridos: subtipo «Cancelación de pedido»; botones «Aprobar cancelación» / «Rechazar»; modal de rechazo: «Motivo interno» y «Mensaje para el cliente»; aviso con `cancellable: false`: «El pedido ya se envió o se entregó: no se puede cancelar. Recházala y explícale al cliente».

## 5. Reembolsos

### 5.1 El objeto reembolso

Mismo objeto en la lista y en el detalle (el detalle agrega `history`):

```json
{
  "id": "cmw4k2a0b0000r9a1x2y3z4w5",
  "version": 3,
  "origin": "SALE_CANCEL",
  "status": "PARTIALLY_SETTLED",
  "grossCents": 89800,
  "deductions": [
    { "kind": "SHIPPING", "amountCents": 9900, "percent": null, "reason": "Política de la sucursal", "byUser": null, "at": "2026-12-10T18:02:11.000Z" }
  ],
  "netCents": 79900,
  "settledCents": 40000,
  "remainingCents": 39900,
  "canceledVia": "BOT",
  "cancelReason": "CUSTOMER_REQUEST",
  "sale": { "id": "uuid", "folio": "A-2612-000031", "deliveryMethod": "OWN_ROUTE" },
  "customer": { "id": "uuid", "name": "Juan Pérez", "phone": "55 **** 9901" },
  "destination": { "type": "BANK_TRANSFER", "holderName": "Juan Pérez López", "bankName": "BBVA MEXICO", "clabeLast4": "7899" },
  "originalMethods": ["transfer"],
  "createdAt": "2026-12-10T18:02:11.000Z",
  "settledAt": null,
  "settlements": [
    { "id": "uuid", "amountCents": 40000, "method": "bank_transfer", "reference": "SPEI 0012345601", "byUser": { "id": "uuid", "name": "Laura" }, "at": "2026-12-10T22:00:00.000Z" }
  ],
  "saleId": "uuid",
  "method": "transfer",
  "amountCents": 79900,
  "outstandingCents": 39900,
  "reason": "CUSTOMER_REQUEST"
}
```

| Campo | Qué es | Desde |
|---|---|---|
| `id` | cuid (como hoy) | — |
| `version` | sube con cada cambio (deducciones, destino, pago). Para `expectedVersion` | T2 |
| `origin` | `SALE_CANCEL` o `STORE_CREDIT_PAYOUT` (conversión de saldo, §8.5; entonces `sale`, `canceledVia` y `cancelReason` son `null`) | T1 / T4 |
| `status` | calculado: `PENDING` (nada pagado), `PARTIALLY_SETTLED`, `SETTLED` (`remainingCents` = 0) | T1 |
| `grossCents`, `netCents`, `remainingCents` | §1. Sin deducciones `netCents = grossCents` | T1 |
| `deductions[]` | `{kind: SHIPPING \| PERCENT \| MANUAL, amountCents, percent, reason, byUser, at}`. `byUser: null` = la política, al cancelar | T2 |
| `settledCents` | lo devuelto | — |
| `canceledVia`, `cancelReason` | de la venta | T1 |
| `sale` | `{id, folio, deliveryMethod}` (`deliveryMethod` `CARRIER` / `OWN_ROUTE` / `STORE_PICKUP` / `null`) | T1 |
| `customer` | `{id, name, phone}`; `phone` enmascarado salvo con `read:CustomerPhone` (como la bandeja). `null` si la venta no tenía cliente | T1 |
| `destination` | `{type: "BANK_TRANSFER", holderName, bankName, clabeLast4}` · `{type: "STORE_CREDIT"}` · `null`. `bankName` sale de los 3 primeros dígitos de la CLABE (`null` si el banco no se conoce). La CLABE completa **nunca** viene aquí (§5.3) | T3 |
| `originalMethods` | métodos de los pagos originales de la venta (minúsculas, como doc 06) | T1 |
| `settledAt` | cuándo quedó en cero; `null` si no | T1 |
| `settlements[]` | pagos del reembolso `{id, amountCents, method, reference, byUser, at}`, en orden. Los automáticos (saldo a favor) tienen `byUser: null` | T1 |
| `saleId`, `method`, `amountCents`, `outstandingCents`, `reason` | **campos de siempre** (doc 06), para no romper: `method` = el del primer pago original, `amountCents` = `netCents`, `outstandingCents` = `remainingCents` | — |

- Los reembolsos viejos (uno por pago) salen con `grossCents = amountCents`, `deductions: []`, `destination: null`, `version: 1`, y `sale` / `customer` / `canceledVia` leídos de la venta.
- Etiqueta enmascarada sugerida: «•••• 7899 · BBVA MEXICO · Juan Pérez López». Saldo: «Saldo a favor».
- **`STORE_CREDIT` nunca queda pendiente:** al crear el reembolso (o al cambiarle el destino) se abona todo el pendiente al saldo con un pago automático `store_credit` y queda `SETTLED`. Lo pagado con saldo a favor en la venta también vuelve solo, como pago automático `store_credit`, sea cual sea el destino (T4).

### 5.2 Lista: `GET /sales/refunds` (T3)

Permiso `read:SaleRefund`. Paginación de ventas (`{data, pagination}`, `page` desde 1, `limit` 1–100, por defecto 20), como doc 06. Orden: **más antiguos primero** (`createdAt`, `id`).

| Query | Valores | Por defecto |
|---|---|---|
| `status` | `OPEN` (= `PENDING` + `PARTIALLY_SETTLED`) · `PENDING` · `PARTIALLY_SETTLED` · `SETTLED` · `ALL` | `OPEN` |
| `destination` | `BANK_TRANSFER` · `STORE_CREDIT` · `NONE` (sin destino) | todos |
| `canceledVia` | `BOT` · `POS` · `SYSTEM` | todos |
| `q` | texto 1–100: folio de la venta, nombre del cliente o teléfono (dígitos) | — |

```json
{
  "data": [ { "…": "objeto de §5.1" } ],
  "pagination": { "page": 1, "limit": 20, "total": 7, "totalPages": 1 },
  "counts": { "pending": 5, "partiallySettled": 2 }
}
```

- `counts` es de **toda la sucursal**, sin filtros ni página: sirve para el indicador del menú («Reembolsos pendientes» = `pending + partiallySettled`). Para el indicador basta `?limit=1`.
- Un valor de query desconocido → `400`.
- **`GET /sales/refunds/pending` sigue** (doc 06) y desde T1 trae los campos nuevos de cada fila (equivale a `status=OPEN` sin filtros ni `counts`). Para la pantalla nueva usar `GET /sales/refunds`.
- **Antes de T3** la pantalla puede construirse sobre `/pending` con los campos de T1–T2.

### 5.3 Detalle y CLABE completa (T3)

`GET /sales/refunds/:refundId` (`read:SaleRefund`) → el objeto de §5.1 más `history`, del más nuevo al más viejo:

```json
{ "history": [
  { "at": "2026-12-11T09:10:00.000Z", "byUser": { "id": "uuid", "name": "Laura" }, "action": "DEDUCTIONS_CHANGED", "reason": "Se acordó no cobrar el envío",
    "before": { "deductions": [ { "kind": "SHIPPING", "amountCents": 9900 } ], "netCents": 79900 },
    "after": { "deductions": [], "netCents": 89800 } },
  { "at": "2026-12-10T22:00:00.000Z", "byUser": { "id": "uuid", "name": "Laura" }, "action": "SETTLEMENT", "reason": null, "before": null, "after": { "amountCents": 40000, "method": "bank_transfer", "reference": "SPEI 0012345601" } },
  { "at": "2026-12-10T18:02:11.000Z", "byUser": null, "action": "CREATED", "reason": null, "before": null, "after": { "grossCents": 89800, "netCents": 79900, "destination": { "type": "BANK_TRANSFER", "clabeLast4": "7899" } } }
] }
```

`action`: `CREATED`, `DEDUCTIONS_CHANGED`, `DESTINATION_CHANGED`, `SETTLEMENT`, `STORE_CREDITED`, `BANK_DETAILS_REVEALED`. La historia nunca contiene la CLABE completa. Id inexistente o de otra sucursal → `404 REFUND_NOT_FOUND`.

**Ver la CLABE completa:** `POST /sales/refunds/:refundId/bank-details/reveal` (sin cuerpo), permiso **`read:RefundBankDetails`** → `200 { "clabe": "012180001234567899", "holderName": "Juan Pérez López", "bankName": "BBVA MEXICO" }`, `Cache-Control: no-store`. Cada consulta queda en la historia (`BANK_DETAILS_REVEALED`) y en la auditoría. Sin destino `BANK_TRANSFER` → `404 BANK_DETAILS_NOT_FOUND`. Es `POST` para que no se guarde en cachés ni historiales. Mostrar el botón «Ver CLABE» (con «Copiar») solo con el permiso; sin él, la etiqueta enmascarada.

### 5.4 Editar deducciones: `PATCH /sales/refunds/:refundId/deductions` (T2)

Permiso **`update:RefundDeduction`** (L6; antes `update:SaleRefund`). Reemplaza la lista completa:

```json
{
  "expectedVersion": 3,
  "reason": "Se acordó cobrar solo el 5 %",
  "deductions": [
    { "kind": "PERCENT", "percent": 5 },
    { "kind": "MANUAL", "amountCents": 2000, "note": "Bolsa de regalo abierta" }
  ]
}
```

| Campo | Regla |
|---|---|
| `expectedVersion` | obligatorio; viejo → `409 VERSION_CONFLICT {currentVersion}` |
| `reason` | obligatorio, 1–500 caracteres (queda en cada deducción y en la historia) |
| `deductions[]` | 0–5 elementos. `SHIPPING`: sin monto (lo calcula el servidor: envío cobrado, hasta lo pagado). `PERCENT`: `percent` 0.01–100. `MANUAL`: `amountCents` ≥ 1, `note` opcional ≤ 200. `[]` quita todas |
| `removedDeductions[]` | **opcional (T3, pedido del frontend)**, mismo DTO que en la cancelación y la aprobación: `{kind, reason}` (máx. 5). Cada item debe nombrar una deducción **presente antes** del PATCH y **ausente** de `deductions` (si no → `400 REFUND_DEDUCTION_INVALID` con `details.removedKind`; un item por tipo); su `reason` (1–500) es obligatorio (`400 REFUND_DEDUCTION_REASON_REQUIRED`) y queda **por item** en la historia (`after.removed[]` `{kind, amountCents, percent, reason}` del `DEDUCTIONS_CHANGED`). El `reason` de arriba sigue siendo obligatorio. Sin `removedDeductions`, el reemplazo completo de siempre |

```json
{ "expectedVersion": 3, "reason": "Acuerdo con el cliente",
  "deductions": [ { "kind": "MANUAL", "amountCents": 1000, "note": "Bolsa" } ],
  "removedDeductions": [ { "kind": "SHIPPING", "reason": "Cortesía de envío" } ] }
```

- La suma no puede pasar del bruto → `422 DEDUCTIONS_EXCEED_GROSS {grossCents}`.
- El neto nuevo no puede quedar debajo de lo ya devuelto → `422 REFUND_NET_BELOW_SETTLED {settledCents}`.
- Reembolso `SETTLED` → `409 REFUND_ALREADY_SETTLED`.
- Respuesta `200`: el objeto de §5.1 actualizado.

### 5.5 Cambiar el destino: `PATCH /sales/refunds/:refundId/destination` (T3)

Permiso `update:SaleRefund`.

```json
{ "expectedVersion": 4, "reason": "El cliente mandó otra cuenta", "destination": { "type": "BANK_TRANSFER", "clabe": "002180700123456788", "holderName": "Juan Pérez López" } }
{ "expectedVersion": 4, "reason": "Prefiere saldo a favor", "destination": { "type": "STORE_CREDIT" } }
```

- `BANK_TRANSFER`: `clabe` de 18 dígitos con dígito verificador válido (pesos `3, 7, 1` sobre los primeros 17; verificador = `(10 − Σ(dígito × peso mod 10) mod 10) mod 10`) → si no, `422 CLABE_INVALID`; `holderName` 2–120 caracteres (`400`). Validar en el formulario con la misma regla.
- `STORE_CREDIT` (T4): abona **todo lo pendiente** al saldo del cliente al momento y el reembolso queda `SETTLED` (pago automático `store_credit`; el cliente recibe aviso si la venta es del bot). Sin cliente → `422 STORE_CREDIT_CUSTOMER_REQUIRED`. Antes de T4 → `422 STORE_CREDIT_NOT_AVAILABLE`.
- `expectedVersion` viejo → `409 VERSION_CONFLICT {currentVersion}`; `SETTLED` → `409 REFUND_ALREADY_SETTLED`.
- Se puede cambiar con pagos parciales hechos: aplica a lo pendiente.

### 5.6 Registrar un pago: `POST /sales/refunds/:refundId/settlements`

La ruta del doc 06 (`update:SaleRefund`, `Idempotency-Key` **obligatorio**, mismo cuerpo, mismas reglas de idempotencia), con estos cambios:

- `method` acepta además **`bank_transfer`** (transferencia SPEI a la CLABE del cliente; usarlo en vez de `transfer` para los reembolsos nuevos). `store_credit` **no** se acepta aquí (`400`): para pagar con saldo, cambiar el destino (§5.5). `transfer` y `credit` siguen aceptándose por compatibilidad.
- Monto mayor que lo pendiente → `422 SETTLEMENT_EXCEEDS_REFUND` con **`remainingCents`** en el cuerpo (nuevo). Nada se escribe.
- Pendiente en cero → `409 REFUND_ALREADY_SETTLED` (incluye todo destino `STORE_CREDIT`).
- Respuesta de siempre, más `status` y `version` del reembolso.
- Cuando el pago deja el reembolso en cero y la venta es del bot, el cliente recibe aviso por WhatsApp con el monto, el método y la referencia (T3). Pedir la referencia en `bank_transfer` («Folio o clave de rastreo SPEI»).

Etiquetas de `method`: `bank_transfer` «Transferencia a la cuenta del cliente», `store_credit` «Saldo a favor», `cash` «Efectivo», `card_credit` / `card_debit` «Tarjeta de crédito / débito», `transfer` «Transferencia», `credit` «Crédito (antiguo)».

### 5.7 Pantalla «Reembolsos pendientes» (sugerida)

1. **Lista** con pestañas Pendientes (`status=OPEN`) / Pagados (`SETTLED`), filtros destino y canal, búsqueda `q`. Columnas: folio, cliente, canal, destino enmascarado, neto, pagado, pendiente, antigüedad. Badge «Parcial» con `PARTIALLY_SETTLED`; «WhatsApp» con `canceledVia: BOT`.
2. **Detalle**: bruto, deducciones (con motivo, quién y cuándo), neto, pagos, historia. Acciones según permisos: «Ver CLABE» (`read:RefundBankDetails`), «Editar deducciones», «Cambiar destino», «Registrar pago» (`update:SaleRefund`).
3. **Registrar pago**: monto por defecto = pendiente; método por defecto `bank_transfer` si el destino es `BANK_TRANSFER`; referencia; fecha; `Idempotency-Key` generado al abrir la confirmación.
4. Después de cada acción, refrescar la fila (o la lista).

## 6. `canceledVia` y avisos al cliente (resumen para el POS)

| Situación | Cliente (bot) | Personal (POS) |
|---|---|---|
| El cliente cancela por WhatsApp, al momento, con reembolso pendiente | respuesta del bot | aviso `refund.bot_cancel_pending` |
| El cliente pide cancelar y la sucursal exige aprobación | «en revisión» | solicitud `CANCELLATION` + aviso `sale.cancel_approval_pending` |
| Pasan `botCancelApprovalReminderHours` sin decisión | «sigue en revisión» (solo la primera vez) | aviso `sale.cancel_approval_reminder` (cada X horas) |
| Se aprueba | reembolso y destino | `refund.bot_cancel_pending` si queda pendiente |
| Se rechaza | `customerReason` | — |
| El personal cancela una venta creada por el bot | aviso de cancelación | — |
| Un reembolso de venta del bot queda en cero | monto, método, referencia | — |

## 7. Saldo a favor: lectura en ventas y clientes (T4)

- **`storeCreditBalanceCents`** (entero ≥ 0) en: `GET /customers/:id` y las respuestas de `POST` / `PATCH /customers` (raíz), cada fila de `GET /customers/listing`, y el `customer` del borrador y de la venta (`GET /sales/drafts/:id`, filas de `GET /sales/drafts`, `PUT /sales/drafts/:id/customer`, `GET /sales/:id`) cuando hay cliente.
- **Visibilidad:** con el permiso de leer el cliente o la venta, sin permiso extra (el cajero lo necesita para cobrar). Los movimientos piden `read:CustomerStoreCredit` (decisión, §13-9).
- **No vence.** Por cliente de la sucursal.

Textos sugeridos: «Saldo a favor: $125.00» junto al cliente en el cobro y en la ficha; nada cuando es 0.

## 8. Saldo a favor: movimientos, ajustes, conversión y cobro (T4)

### 8.1 Movimientos: `GET /customers/:customerId/store-credit/movements?cursor=&limit=20`

Permiso `read:CustomerStoreCredit`. Más nuevos primero, `limit` 1–50, cursor opaco: `{ "items": [...], "nextCursor": null }`.

```json
{
  "id": "uuid",
  "kind": "REFUND_CREDIT",
  "amountCents": 79900,
  "balanceAfterCents": 92400,
  "reason": "Reembolso de A-2612-000031",
  "sale": { "id": "uuid", "folio": "A-2612-000031" },
  "refundId": "cmw…",
  "byUser": null,
  "at": "2026-12-10T18:02:11.000Z"
}
```

| `kind` | Signo | Qué es |
|---|---|---|
| `REFUND_CREDIT` | + | reembolso con destino saldo a favor |
| `SALE_PAYMENT_RETURN` | + | se canceló una venta pagada con saldo: vuelve lo pagado con saldo |
| `SALE_PAYMENT` | − | se usó en un cobro del POS o en un pedido del bot |
| `MANUAL_ADD` / `MANUAL_SUBTRACT` | + / − | ajuste manual del personal (§8.2) |
| `PAYOUT` | − | conversión a reembolso por transferencia (§8.3) |

`amountCents` lleva signo; `balanceAfterCents` es el saldo después del movimiento. Los movimientos no se editan ni se borran.

### 8.2 Ajuste manual: `POST /customers/:customerId/store-credit/adjustments`

Permiso **`update:CustomerStoreCredit`**. `Idempotency-Key` obligatorio (UUID).

```json
{ "amountCents": -5000, "reason": "Corrección: se abonó dos veces" }
```

- `amountCents`: entero distinto de 0 (positivo suma, negativo resta). `reason`: obligatorio, 1–500.
- Restar más que el saldo → `422 STORE_CREDIT_INSUFFICIENT {availableCents}`. Nada se escribe.
- `200 { "balanceCents": 87400, "movement": { … } }`. Replay con la misma clave y cuerpo → la misma respuesta; otro cuerpo → `409 IDEMPOTENCY_KEY_CONFLICT`.

### 8.3 Convertir saldo en reembolso por transferencia: `POST /customers/:customerId/store-credit/payouts`

Permiso **`update:CustomerStoreCredit`**. `Idempotency-Key` obligatorio.

```json
{ "amountCents": 50000, "reason": "El cliente pidió su dinero", "destination": { "type": "BANK_TRANSFER", "clabe": "012180001234567899", "holderName": "Juan Pérez López" } }
```

- Resta el saldo (movimiento `PAYOUT`) y crea un reembolso `origin: "STORE_CREDIT_PAYOUT"`, destino `BANK_TRANSFER`, pendiente, que aparece en «Reembolsos pendientes» y se paga como cualquiera (§5.6).
- Errores: `422 STORE_CREDIT_INSUFFICIENT {availableCents}`, `422 CLABE_INVALID`, `400` (cuerpo).
- `200 { "balanceCents": 37400, "movement": { … }, "refund": { …objeto §5.1… } }`.
- El cliente **no** recibe aviso por WhatsApp de una conversión en v1 **(abierto, §13-10)**.
- **Implementado en T4**; precisiones (errores, campos del reembolso sin venta, caja y analítica) en «Diferencias con el contrato (T4)» punto 3.

### 8.4 Cobrar con saldo a favor en el POS

Forma de pago **fija** `store_credit` (como `credit`): **no** está en el catálogo de métodos de cobro (`/admin/payment-methods`) ni lleva `paymentMethodId`.

```json
POST /sales/drafts/:id/charge
{ "payments": [ { "method": "store_credit", "amountCents": 12500 }, { "method": "cash", "amountCents": 20000 } ] }
```

- Solo con cliente en la venta → si no, `422 STORE_CREDIT_CUSTOMER_REQUIRED`. Mostrar la opción solo cuando hay cliente y `storeCreditBalanceCents > 0`.
- Parcial y combinable con otros métodos; nunca da cambio; no cuenta como efectivo en la caja (como `voucher`).
- Monto > saldo (leído bajo bloqueo al cobrar) → `422 STORE_CREDIT_INSUFFICIENT {availableCents}`. Nada se cobra. Sugerir el monto máximo = `min(saldo, total pendiente)`.
- El pago aparece en la venta con `method: "store_credit"` («Saldo a favor»).
- También en abonos: «Registrar pago» (`POST /sales/:id/payments`) y «Cobrar todo» (`POST /customers/:id/collections`, doc 30), con las mismas reglas (dueño, 2026-12-10; §13-12). Detalle en «Diferencias con el contrato (T4)» punto 5.
- Cancelar una venta pagada con saldo devuelve esa parte al saldo sola (§5.1).
- **No** se usa en el catálogo público (dueño).

## 9. Avisos al personal (bandeja `GET /notifications`)

Mismo formato del doc 13. Campos nuevos en **todas** las notificaciones, `null` salvo en estos avisos: `refundId`, `amountCents`, `canceledVia`. (`saleId`, `folio`, `requestId`, `customerId` ya existen.)

| `type` | Fase | Cuándo | Quién lo recibe | `title` / `body` | Al tocarlo |
|---|---|---|---|---|---|
| `refund.bot_cancel_pending` | T1 | venta cancelada por el bot (al momento o al aprobarse) con dinero pendiente de devolver (S6) | activos con `read:SaleRefund` | «Cliente canceló por WhatsApp» / «A-2612-000031 · Juan Pérez · reembolso pendiente $799.00» | detalle del reembolso (`refundId`) |
| `sale.cancel_approval_pending` | T2 | se creó una solicitud `CANCELLATION` | activos con `approve:SaleCancellation` | «Aprobación de cancelación pendiente» / «A-2612-000031 · Juan Pérez · pagado $898.00» | la solicitud (`requestId`) |
| `sale.cancel_approval_reminder` | T2 | cada `botCancelApprovalReminderHours` sin decisión (se repite hasta resolverse, L6) | los mismos | «Cancelación sin decidir» / «A-2612-000031 · Juan Pérez · esperando desde hace 24 h» | la solicitud (`requestId`) |

```json
{
  "id": "…",
  "type": "refund.bot_cancel_pending",
  "title": "Cliente canceló por WhatsApp",
  "body": "A-2612-000031 · Juan Pérez · reembolso pendiente $799.00",
  "refundId": "cmw…",
  "saleId": "uuid",
  "folio": "A-2612-000031",
  "amountCents": 79900,
  "canceledVia": "BOT",
  "customerId": "uuid",
  "requestId": null,
  "createdAt": "2026-12-10T18:02:11.000Z",
  "readAt": null,
  "…": "resto de campos del doc 13 en null"
}
```

- En `sale.cancel_approval_*`, `folio` es el de la **venta**, `requestId` el de la solicitud, `amountCents` lo pagado.
- Para `CANCELLATION`, `sale.cancel_approval_pending` **reemplaza** al `REQUEST_CREATED` genérico (no llegan los dos) **(a confirmar en implementación)**. El recordatorio se retiene hasta la apertura de la sucursal, como los avisos SLA (doc 13).
- Solo en la app, sin correo.

## 10. Permisos

| Permiso | Uso | Nuevo | Manager de fábrica |
|---|---|---|---|
| `read:SaleRefund` | lista, detalle, avisos `refund.bot_cancel_pending` | no | **sí** (nuevo por defecto) |
| `update:SaleRefund` | registrar pagos, cambiar destino | no | **sí** (nuevo por defecto) |
| `update:RefundDeduction` | modificar las deducciones esperadas al cancelar en el POS (§3.2), al aprobar (§4.2) y en el reembolso (§5.4) | **sí** | **sí** |
| `read:RefundBankDetails` | ver la CLABE completa (§5.3) | **sí** | **sí** (L6) |
| `approve:SaleCancellation` | resolver solicitudes `CANCELLATION` (con `read`/`update:ChatbotRequest`); avisos de aprobación | **sí** | sí |
| `read:CustomerStoreCredit` | movimientos del saldo | **sí** | sí |
| `update:CustomerStoreCredit` | ajustes manuales y conversión a transferencia | **sí** | sí |
| `read`/`update:PosSettings` | configuración de §2 | no | (como hoy) |

- **`read:RefundBankDetails` lo tiene el Manager de fábrica** (L6, «Gerente por defecto»); ningún otro rol. Es dato bancario del cliente: el administrador se lo da a quien más haga las transferencias. Sin el permiso, se ve solo «•••• 7899 · banco · titular».
- Sucursales nuevas y `prisma/seed.ts` dan al Manager lo marcado; para las existentes, un script de despliegue (como doc 72). Ningún otro rol recibe nada por defecto.
- `approve` ya existe como verbo (docs 70, 72); el editor de roles debe mostrar los sujetos nuevos.
- El saldo **visible** (`storeCreditBalanceCents`) no pide permiso extra (§7); cobrar con `store_credit` tampoco (es el permiso del cobro).

## 11. Errores nuevos

| HTTP | `error` (+ detalle) | Dónde |
|---|---|---|
| 400 | validación | settings (§2), PATCH de deducciones/destino, ajustes, `method: "store_credit"` en pagos de reembolso, query de la lista |
| 400 | `REFUND_DEDUCTION_REASON_REQUIRED` | T2: deducción cambiada o agregada sin `reason` (cancelación del POS §3.2, `APPROVE_CANCELLATION` §4.2) |
| 403 | `INSUFFICIENT_PERMISSIONS` | sin el permiso de la tabla de §10 |
| 403 | `REFUND_DEDUCTION_FORBIDDEN` | T2: `deductions[]` distinto de las esperadas sin `update:RefundDeduction` (§3.2, §4.2) |
| 404 | `REFUND_NOT_FOUND` | reembolso inexistente o de otra sucursal |
| 404 | `BANK_DETAILS_NOT_FOUND` | reveal sin destino `BANK_TRANSFER` |
| 409 | `VERSION_CONFLICT {currentVersion}` | PATCH de reembolso con `expectedVersion` viejo (en solicitudes: el del doc 12) |
| 409 | `REFUND_ALREADY_SETTLED` | editar o pagar un reembolso en cero |
| 409 | `CUSTOMER_HAS_STORE_CREDIT {balanceCents}` | `DELETE /customers/:id` con saldo a favor (§13-16) |
| 409 | `SALE_NOT_CANCELLABLE` / `SALE_DELIVERED_CANNOT_CANCEL` / `SHIPMENT_ACTIVE {shipmentId}` | aprobar una `CANCELLATION` cuya venta ya no se puede cancelar |
| 422 | `CLABE_INVALID` | CLABE sin 18 dígitos o verificador incorrecto |
| 422 | `DEDUCTIONS_EXCEED_GROSS {grossCents}` | deducciones mayores que lo pagado |
| 422 | `REFUND_NET_BELOW_SETTLED {settledCents}` | el neto quedaría debajo de lo ya devuelto |
| 422 | `SETTLEMENT_EXCEEDS_REFUND {remainingCents}` | pago mayor que lo pendiente (ahora con `remainingCents`) |
| 422 | `STORE_CREDIT_INSUFFICIENT {availableCents}` | cobro, abono, ajuste o conversión por encima del saldo |
| 422 | `STORE_CREDIT_EXCEEDS_TOTAL {totalCents}` | T4: `store_credit` mayor que el total del cobro |
| 422 | `STORE_CREDIT_CUSTOMER_REQUIRED` | `store_credit` sin cliente; destino saldo sin cliente |
| 422 | `STORE_CREDIT_NOT_AVAILABLE` | destino saldo antes de T4 (ya no se responde desde T4) |
| 422 | `CANCEL_NOT_ALLOWED` / `ACTION_NOT_ALLOWED` | cancelar o unir una solicitud `CANCELLATION` (doc 12) |

Textos sugeridos: `CLABE_INVALID` «La CLABE no es válida; revisa los 18 dígitos.» · `STORE_CREDIT_INSUFFICIENT` «El saldo a favor disponible es {availableCents}.» · `REFUND_NET_BELOW_SETTLED` «Ya se devolvieron {settledCents}; las deducciones no pueden dejar menos que eso.» · `VERSION_CONFLICT` «Otra persona cambió este reembolso. Actualizamos los datos; revisa y vuelve a intentar.»

## 12. Fases: qué hay y cuándo

| Fase | Para el frontend |
|---|---|
| **T1** (implementado, rama) | `canceledVia` en ventas (`GET /sales/:id`, filas de `GET /sales`, respuesta de la cancelación); un reembolso por venta; respuesta de la cancelación con `refund`; ventas a crédito con abonos devuelven lo abonado; comprobantes pendientes rechazados con `SALE_CANCELED`; aviso `refund.bot_cancel_pending` (+ campos `refundId`, `amountCents`, `canceledVia` en avisos). **Pendiente** (ver «Diferencias»): los campos nuevos de cada fila de `/sales/refunds/pending` (`status`, `grossCents`, `netCents`, `remainingCents`, `sale`, `customer`, `originalMethods`, `settlements`, `settledAt`) |
| **T2** (implementado, rama) | Los cuatro campos de `pos-settings`; subtipo `CANCELLATION` en «Solicitudes» con `APPROVE_CANCELLATION` / `REJECT_CANCELLATION` (con `deductions[]` editable) y `approve:SaleCancellation`; avisos `sale.cancel_approval_pending` / `_reminder` (repetido); `GET /sales/:id/cancel-preview` y `deductions[]` en `POST /sales/:id/cancel` (§3.2); `update:RefundDeduction`; `deductions`, `version` y `PATCH …/deductions` |
| **T3** (implementado, rama) | `GET /sales/refunds` (filtros, `q`, `counts`), detalle con `history`, `destination`, reveal con `read:RefundBankDetails`, `PATCH …/destination` (`BANK_TRANSFER`), `bank_transfer` en pagos, `remainingCents` en `SETTLEMENT_EXCEEDS_REFUND`, `refundDestination` opcional en la cancelación del POS, `removedDeductions[]` en `PATCH …/deductions`; `read`/`update:SaleRefund` y `read:RefundBankDetails` para el Manager de fábrica. Ver «Diferencias con el contrato (T3)» |
| **T4** (implementado, rama) | Saldo a favor: `storeCreditBalanceCents` en clientes, borradores y ventas; movimientos, ajustes y conversión a transferencia (`read`/`update:CustomerStoreCredit`); `store_credit` en el cobro, en «Registrar pago» y en «Cobrar todo»; destino `STORE_CREDIT` (cancelación, aprobación y PATCH); no se borra un cliente con saldo (`409 CUSTOMER_HAS_STORE_CREDIT`). Ver «Diferencias con el contrato (T4)» |

## 13. Decisiones y puntos abiertos

Decisiones tomadas en este contrato (cambiarlas es barato mientras no haya código):

- Configuración en `pos-settings` con `read`/`update:PosSettings` (frontend).
- Aprobación = subtipo `CANCELLATION` en «Solicitudes», resuelto con `approve:SaleCancellation` además de los permisos de la bandeja (frontend; permiso elegido por el backend).
- Sin estado `EXPIRED`; la solicitud queda pendiente hasta que alguien decida (dueño).
- `deductions[]` en vez de `discounts[]`; motivo `CUSTOMER_REQUEST` + `canceledVia` en vez de un motivo nuevo.
- `store_credit` es forma de pago fija; el saldo se ve con el permiso de leer cliente/venta.
- Un reembolso por venta desde T1; los viejos se quedan por pago.
- `read:RefundBankDetails` para el Manager de fábrica (L6); `update:RefundDeduction` nuevo, también para el Manager.
- Deducción esperada en toda cancelación (bot y POS), editable con permiso y motivo (L6).

| # | Abierto | Propuesta | Decide |
|---|---|---|---|
| 1 | Comprobante PENDING al cancelar | `REJECTED` + `SALE_CANCELED`, solicitud cerrada | implementación |
| 2 | Sin reloj SLA ni `REQUEST_CREATED` para `CANCELLATION` | sí, los reemplazan los avisos de §9 | implementación |
| 3 | Filtro de subtipo de la bandeja con `CANCELLATION` | sí | implementación |
| 4 | Recordatorio de aprobación: una vez o repetido | **resuelto (L6):** se repite cada X horas hasta resolverse; el bot avisa al cliente solo la primera vez | dueño |
| 5 | Deducciones automáticas también en cancelaciones del POS | **resuelto (L6):** deducción esperada en toda cancelación (bot y POS), editable con `update:RefundDeduction` + motivo | dueño |
| 6 | Solicitud abierta cuando el POS cancela la venta → `CANCELLED` `SALE_CANCELED` | sí | dueño |
| 7 | Cliente que sí transfirió con comprobante cerrado | ajuste de saldo o conversión | dueño |
| 8 | `read:RefundBankDetails` para el Manager por defecto | **resuelto (L6):** sí | dueño |
| 9 | Ver el saldo sin permiso extra | sí (movimientos con `read:CustomerStoreCredit`) | dueño / frontend |
| 10 | Aviso al cliente por conversión de saldo a transferencia | no en v1 | dueño |
| 11 | Deducciones cuando la venta se pagó en parte con saldo | salen primero de lo que va al destino elegido (de la parte **no** pagada con saldo); solo lo que exceda sale de la parte pagada con saldo. **Implementado así en T4, sigue abierto para el dueño** | dueño |
| 12 | `store_credit` en abonos (`POST /sales/:id/payments`) | **resuelto (dueño, 2026-12-10: «Sí»):** «Registrar pago» y «Cobrar todo» aceptan `store_credit` («Diferencias (T4)» punto 5) | dueño |
| 15 | Conversión de saldo a transferencia (§8.3) | **resuelto (T4):** reembolso `STORE_CREDIT_PAYOUT` sin venta («Diferencias (T4)» punto 3) | backend |
| 16 | Borrar un cliente con saldo a favor | **resuelto (dueño, 2026-12-10: «No, bloquear mientras tenga saldo»):** `409 CUSTOMER_HAS_STORE_CREDIT {balanceCents}` («Diferencias (T4)» punto 13) | dueño |
| 13 | Evento en tiempo real para reembolsos | no en v1: refrescar con el aviso o al volver a la pantalla | frontend |
| 14 | Filtro `canceledVia` en `GET /sales` | no en v1 | frontend |

## Diferencias con el contrato (T1)

Lo que el código de T1 hace distinto de lo escrito arriba, o lo precisa:

1. **`/sales/refunds/pending` sin los campos nuevos.** T1 crea un reembolso por venta y lo devuelve en la respuesta de la cancelación, pero **no** amplía las filas de `GET /sales/refunds/pending`: siguen con la forma del doc 06 (`id`, `saleId`, `method`, `amountCents`, `settledCents`, `outstandingCents`, `reason`, `status`, `createdAt`). Los campos de §5.1 (`status` calculado, `grossCents`, `netCents`, `remainingCents`, `sale`, `customer`, `originalMethods`, `settlements`, `settledAt`, `canceledVia`, `cancelReason`) llegan con la API de reembolsos (T3) o en un complemento de T1 si el frontend los necesita antes.
2. **El reembolso único** no se liga a un pago (`salePaymentId: null`); su `method` (campo de siempre) es el del primer pago original de la venta. Los reembolsos viejos (uno por pago) no cambian.
3. **Respuesta de `POST /sales/:id/cancel`.** Gana `canceledVia` (`POS`) y `refund: { refundId, grossCents, deductions: [], netCents, remainingCents, destination: null }` (o `null` sin pagos); `refundedCents` = `grossCents`. Un replay de una cancelación hecha antes de T1 con la misma clave fija de la venta devuelve la respuesta guardada entonces (sin esos campos).
4. **«Vencer apartado ahora»** escribe `canceledVia: "POS"` y el barrido `SYSTEM`; ninguno produce `sale.canceled_by_staff` (el apartado sigue con `sale.pickup_expired`).
5. **`refund.bot_cancel_pending`**: `customerId` y el nombre del cliente salen de la venta; el aviso no se manda para cancelaciones del POS ni del sistema.

## Diferencias con el contrato (T2)

Lo que el código de T2 hace distinto de lo escrito arriba, o lo precisa:

1. **`400` de la configuración (§2).** Solo para los cuatro campos nuevos: `{ "statusCode": 400, "error": "VALIDATION", "message": "VALIDATION", "fields": { "<campo>": "<CÓDIGO>" } }`. Códigos: `INVALID` (tipo o valor desconocido, `null` donde no se admite), `THRESHOLD_REQUIRED` (en `botCancelApprovalThresholdCents`: `APPROVAL_ABOVE_THRESHOLD` sin umbral guardado tras el PUT), `REMINDER_HOURS_OUT_OF_RANGE` (entero fuera de 1–168), y en la clave `refundDeductionPolicy.percent`: `PERCENT_REQUIRED`, `PERCENT_OUT_OF_RANGE` (no 0 < p ≤ 100 o más de 2 decimales), `PERCENT_NOT_ALLOWED` (`percent` con `NONE`/`SHIPPING`). Los campos anteriores (docs 70, 72) conservan el `400` por campo de siempre (cambiar el filtro global rompería esas pantallas).
2. **`POST /sales/:id/cancel` (§3.2)** gana además **`removedDeductions[]`** `{kind, reason}`: para quitar una deducción esperada se manda su motivo ahí (sin `deductions`, se aplican las esperadas menos esos tipos). Un cambio del mismo tipo (p. ej. `PERCENT` 10 → 5) lleva el motivo en el propio item. `SHIPPING` y `PERCENT` los **calcula siempre el servidor** (un `amountCents` enviado se ignora); solo `MANUAL` lleva su monto (≥ 1) y `note` opcional (≤ 200). Mandar exactamente las esperadas no pide permiso.
3. **Errores de deducciones**: `403 REFUND_DEDUCTION_FORBIDDEN`, `400 REFUND_DEDUCTION_REASON_REQUIRED`, `400 REFUND_DEDUCTION_INVALID` (nuevo: `MANUAL` sin monto ≥ 1 o `percent` inválido) y `422 DEDUCTIONS_EXCEED_GROSS {grossCents}` (se conservó el `422` de este contrato). Un rechazo no deja la venta bloqueada: el reintento corregido se ejecuta.
4. **Deducciones aplicadas por la política** quedan con `reason: null` y `byUser: null` (no el texto «Política de la sucursal»); las cambiadas, con `byUser: {id, name}`, `reason` y `at`. La respuesta de la cancelación trae `refund.deductions` con esos objetos completos.
5. **`GET /sales/:id/cancel-preview`**: en una venta cancelada `paidCents` = 0 y `expectedDeductions` = `[]`.
6. **Resolver en la bandeja (§4.2)**: los errores siguen el sobre de la bandeja (`{statusCode, code, message, current}`, doc 12), no `{error}`: `code` `REFUND_DEDUCTION_FORBIDDEN` / `REFUND_DEDUCTION_REASON_REQUIRED` / `DEDUCTIONS_EXCEED_GROSS` (`grossCents`) / `VALIDATION_ERROR` (deducción inválida) / `SALE_NOT_CANCELLABLE` / `SALE_DELIVERED_CANNOT_CANCEL` / `SHIPMENT_ACTIVE` (`shipmentId` en la raíz). `APPROVE_CANCELLATION` acepta también `removedDeductions[]`. Quien aprueba queda como quien canceló la venta (`canceledVia: "BOT"`). `resolution` = `{action, reason?, customerReason?, deductions?, removedDeductions?}` (más `resolvedBy`/`resolvedAt` de siempre).
7. **`decision` de `CANCELLATION` (§4.1)**: en vez de `reminderSentAt` trae **`reminderCount`** y **`lastReminderAt`**. `deductions` / `netCents` siguen `null` (no hay edición previa a aprobar). Sin `overdueAt` ni avisos SLA (confirmado).
8. **Contadores (§4.3)**: `GET /chatbot-requests/counts` gana **`bySubtype`**, un mapa con todos los subtipos → abiertas (0 si ninguna); para el indicador: `bySubtype.CANCELLATION`. El filtro `subtype=CANCELLATION` de la bandeja también funciona.
9. **Avisos (§9)**: `sale.cancel_approval_pending` reemplaza al `REQUEST_CREATED` (confirmado). Ambos avisos traen `subtype: "CANCELLATION"`, `requestId` (la solicitud), `folio` y `saleId` (la venta), `amountCents` (pagado), `customerId`. El recordatorio dice «… · esperando desde hace N h»; **no** se retiene hasta la apertura de la sucursal, y el siguiente se agenda con las horas vigentes al enviar el anterior.
10. **`PATCH /sales/refunds/:id/deductions` (§5.4)**: responde el objeto de reembolso de T2: `id, version, origin, status, grossCents, deductions, netCents, settledCents, remainingCents, createdAt` + los campos de siempre (`saleId, method, amountCents` = neto, `outstandingCents, reason`); el resto de §5.1 llega en T3. `reason` vacío → `400 REFUND_DEDUCTION_REASON_REQUIRED`. `409 REFUND_ALREADY_SETTLED` solo si ya se devolvió algo y no queda nada (un reembolso con neto 0 sin pagos sí se edita). `404 REFUND_NOT_FOUND`. La historia (`CREATED`, `DEDUCTIONS_CHANGED`) ya se guarda, pero su lectura (`GET /sales/refunds/:id`) es T3.
11. **`version`** del reembolso también sube con cada pago registrado (`POST …/settlements`).
12. **Permisos (§10)**: T2 da al Manager de fábrica `update:RefundDeduction` y `approve:SaleCancellation` (seed, sucursales nuevas y `scripts/ops/grant-sale-cancel-permissions.cjs` para las existentes, después del script de crédito). `read`/`update:SaleRefund` por defecto para el Manager **no** se agregó en T2 (queda para T3).
13. **Una sola solicitud `CANCELLATION` abierta por venta (seguimiento del verificador).** Dos pedidos del bot a la vez sobre la misma venta devuelven la **misma** solicitud (`202`), y una cancelación desde el POS que coincide con un pedido del bot siempre cierra la solicitud (`CANCELLED`, `SALE_CANCELED`) y el bot recibe `sale.canceled_by_staff`.
14. **Solicitud abierta de una venta ya cancelada** (datos de antes de esta corrección): **Aprobar** o **Rechazar** ya no responde `409 SALE_NOT_CANCELLABLE` ni manda `sale.cancel_rejected`: responde `200` con la solicitud **`CANCELLED`** (`cancelReason: "SALE_CANCELED"`, cerrada por el sistema), sin reembolso nuevo; si la venta la canceló el personal, el bot recibe `sale.canceled_by_staff` (una vez por venta). El recordatorio de §2 tampoco se repite: el barrido la cierra igual y, si la venta ya no está `CONFIRMED` por otro motivo, deja de recordarla. La pantalla debe leer el `status` de la respuesta del resolve.
15. **`PUT …/pos-settings`**: la regla `THRESHOLD_REQUIRED` se valida contra la fila leída bajo bloqueo; dos guardados simultáneos (modo / umbral) ya no se pisan: uno gana y el otro recibe el `400` si el resultado combinado no tiene umbral.
16. **Vista previa = reembolso**: `cancel-preview` (`paidCents`, `expectedNetCents`), el `refundPreview` del `202` del bot y el de `decision` usan el mismo bruto que la cancelación (`paidCents` de la venta, nunca negativo): el reembolso que se escribe es exactamente `expectedNetCents` mientras la política no cambie.

## Diferencias con el contrato (T3)

Lo que el código de T3 hace distinto de lo escrito arriba, o lo precisa:

1. **`STORE_CREDIT` sigue respondiendo `422 STORE_CREDIT_NOT_AVAILABLE`** en los tres lugares (cancelación del POS, `PATCH …/destination` y el bot) hasta T4, como dice este contrato. El tipo ya existe en el esquema (`RefundDestinationType`) y en los filtros (`destination=STORE_CREDIT` responde vacío); T4 lo habilita y hace el abono automático (§5.1, §5.5).
2. **La CLABE se guarda tal cual** (el repositorio no tiene un ayudante de cifrado de campos; el sellador de `customerKey` de la bandeja no sirve: depende de `JWT_SECRET` y rotarlo dejaría las CLABE ilegibles). Nunca sale fuera de `POST …/bank-details/reveal`: lista, detalle, respuestas de PATCH y cancelación, solicitud `CANCELLATION` (`context` y `decision`), historia y feed llevan solo la forma enmascarada (`clabeLast4`, `bankName`, `holderName`). CHECK en base: con `BANK_TRANSFER`, CLABE de 18 dígitos y titular; sin él, ninguno.
3. **`bankName`**: tabla de los bancos principales por los 3 primeros dígitos (nombres del catálogo SPEI: `BANAMEX`, `BBVA MEXICO`, `SANTANDER`, `HSBC`, `BAJIO`, `INBURSA`, `SCOTIABANK`, `BANREGIO`, `AFIRME`, `BANORTE`, `AZTECA`, `BANCOPPEL`, `NU MEXICO`, `STP`, `MERCADO PAGO W`, …); un código que no está → `null`.
4. **Cancelación del POS con `refundDestination`**: se valida antes de todo (`422 CLABE_INVALID` / `STORE_CREDIT_NOT_AVAILABLE` / `400` sin titular) y no forma parte de la clave de idempotencia de la venta: un replay devuelve la cancelación guardada con el destino de entonces. Sin pagos se ignora.
5. **Lista (§5.2)**: `counts` trae además **`settled`** (`{pending, partiallySettled, settled}`, de toda la sucursal). `q` busca por subcadena, sin distinguir mayúsculas: folio, «nombre apellido» del cliente y dígitos del teléfono (lada + número). Un neto 0 sin pagos cuenta como `SETTLED`. Un valor desconocido en `status` / `destination` / `canceledVia`, `limit` > 100 o `q` > 100 → `400` de validación. Todas las respuestas de reembolsos van con `Cache-Control: no-store`.
6. **`GET /sales/refunds/pending` no cambia**: sigue con la forma del doc 06 (Diferencias T1-1; equivale a `status=OPEN` sin filtros). Los campos de §5.1 vienen solo en `GET /sales/refunds` y el detalle.
7. **Objeto de §5.1**: `settledAt` = la fecha (`settledAt` del pago) del último pago registrado cuando el reembolso quedó en cero (neto 0 sin pagos: `createdAt`). `settlements[].byUser` es el usuario actual del pago (`null` si se borró). `customer.phone` usa el mismo serializador que la bandeja (`+525512349931` con `read:CustomerPhone`; `55 **** 9931` sin él). `originalMethods` en el orden de los pagos, sin repetir. `PATCH …/deductions` y `PATCH …/destination` responden este mismo objeto completo (sin `history`).
8. **Historia (§5.3)**: `byUser.name` es el nombre guardado al momento de la acción. `CREATED.after` gana `destination` (`{type, clabeLast4}` o `null`). `SETTLEMENT` se escribe desde T3 (`after: {amountCents, method, reference}`); los pagos registrados antes de T3 aparecen en `settlements[]` pero no en la historia. `DESTINATION_CHANGED`: `before` / `after` = `{destination: {type, clabeLast4} | null}`. `BANK_DETAILS_REVEALED`: `after: {clabeLast4}`; **no sube** `version` (no es un cambio). `STORE_CREDITED` es de T4.
9. **Reveal**: id inexistente o de otra sucursal → `404 REFUND_NOT_FOUND`; sin destino `BANK_TRANSFER` → `404 BANK_DETAILS_NOT_FOUND`. La auditoría es la historia del reembolso (quién y cuándo) más una línea en el log del servidor sin la CLABE; no existe una tabla general de auditoría del personal.
10. **`PATCH …/destination` (§5.5)**: `reason` vacío / > 500, `holderName` fuera de 2–120 o miembros desconocidos → `400` de validación (no hay código propio). Orden: validación del cuerpo y de la CLABE (`422`), luego `404`, `409 VERSION_CONFLICT`, `409 REFUND_ALREADY_SETTLED` (algo devuelto y nada pendiente, la misma regla que deducciones). Con pagos parciales hechos sí se cambia.
11. **Errores de reembolsos**: cada detalle va en **`details`** (`details.currentVersion`, `details.grossCents`, `details.settledCents`, `details.remainingCents`, `details.removedKind`) y se repite en la raíz por compatibilidad con T2.
12. **Pagos (§5.6)**: los métodos de pago de reembolso tienen su propio enum en base (`SaleRefundSettlementMethod` = los de la venta + `BANK_TRANSFER` + `STORE_CREDIT`). `bank_transfer` ligado a una caja (`cashSessionId`) entra al corte como transferencia (no efectivo). `store_credit` → `400` de validación. `422 SETTLEMENT_EXCEEDS_REFUND` trae `details.remainingCents`. La respuesta gana `status` (`PARTIALLY_SETTLED` / `SETTLED`) y `version`; el replay de un pago registrado antes de T3 los devuelve sin esos dos campos.
13. **Aviso al cliente al quedar en cero**: el bot recibe `refund.settled` (una vez por reembolso) cuando el reembolso es de una venta **creada por el bot** (`ONLINE`), **cancelada por el bot**, o cuya cancelación del personal ya le avisó al bot (`sale.canceled_by_staff`). Los reembolsos de antes de T1 (uno por pago) nunca. Los pagos parciales no avisan.
14. **Permisos (§10)**: el Manager de fábrica recibe `read:SaleRefund`, `update:SaleRefund` y `read:RefundBankDetails` (seed, sucursales nuevas y el mismo `scripts/ops/grant-sale-cancel-permissions.cjs` de T2, que ahora agrega los cinco permisos; idempotente). Ningún otro rol.
15. **Ejemplos de CLABE**: los de §5.5 (`002180700123456788`) y §8.3 / §5.3 (`012180001234567899`) **ya son válidos** con los pesos 3-7-1 (verificado en `clabe.spec.ts`); no se cambiaron.
16. **Solicitud `CANCELLATION` (§4.1)**: `refundPreview.destination` trae el destino enmascarado que dio el cliente; al aprobar, el reembolso se crea con ese destino. Si al aprobar el personal deja un neto > 0 en una solicitud sin destino (el cliente no lo dio porque el neto esperado era 0), el reembolso queda sin destino.

## Diferencias con el contrato (T4)

Lo que el código de T4 hace distinto de lo escrito arriba, o lo precisa:

1. **Movimientos (§8.1).** En base se guardan con un `type` (`REFUND_CREDIT`, `SALE_DEBIT`, `SALE_CANCEL_RESTORE`, `MANUAL_ADJUST`, `PAYOUT_TO_TRANSFER`); la API responde el `kind` de §8.1: `REFUND_CREDIT`, `SALE_PAYMENT` (cobro), `SALE_PAYMENT_RETURN` (cancelación de una venta pagada con saldo), `MANUAL_ADD` / `MANUAL_SUBTRACT` (por el signo del ajuste), `PAYOUT` (reservado, punto 3). Orden: del más nuevo al más viejo **por orden de escritura** (varios movimientos de una misma operación comparten fecha). `nextCursor` opaco; un cursor inválido → `400 INVALID_CURSOR`; `limit` fuera de 1–50 → `400`. Cliente inexistente o de otra sucursal → `404 CUSTOMER_NOT_FOUND`. `reason` es el texto del ajuste; en los automáticos es `null` (la venta viene en `sale {id, folio}`; `refundId` cuando lo hay). `byUser`: quien hizo el ajuste, el cajero del cobro, quien canceló en el POS o aprobó la solicitud; `null` en la cancelación por el bot y en el checkout del bot.
2. **Ajuste (§8.2).** `Idempotency-Key` obligatorio, 1–200 caracteres (no solo UUID); sin ella → `400 IDEMPOTENCY_KEY_REQUIRED`. `reason` se recorta: vacío o > 500 → `400`; `amountCents` 0 o no entero → `400`. Cliente inexistente → `404 CUSTOMER_NOT_FOUND`. `422 STORE_CREDIT_INSUFFICIENT` trae `availableCents` en la raíz y en `details`. El replay devuelve exactamente la respuesta guardada (un solo movimiento); la misma clave con otro cuerpo → `409 IDEMPOTENCY_KEY_CONFLICT`. Dos ajustes simultáneos se serializan sobre el cliente: el saldo nunca queda negativo (además, un CHECK en base lo impide).
3. **Conversión a transferencia (§8.3).** `POST /customers/:id/store-credit/payouts` (`update:CustomerStoreCredit`, `Idempotency-Key` obligatorio 1–200, mismas reglas de replay / `409 IDEMPOTENCY_KEY_CONFLICT` que el ajuste) con `{amountCents ≥ 1, reason 1–500, destination: {type: "BANK_TRANSFER", clabe, holderName 2–120}}`. Orden de errores: `400` de cuerpo (también `destination.type: "STORE_CREDIT"`), `422 CLABE_INVALID`, `404 CUSTOMER_NOT_FOUND`, `422 STORE_CREDIT_INSUFFICIENT {availableCents}`; nada se escribe. `200 {balanceCents, movement, refund}`: movimiento `PAYOUT` (`amountCents` negativo, `reason`, `refundId`, `byUser`) y el reembolso de §5.1 con `origin: "STORE_CREDIT_PAYOUT"`, `status: "PENDING"`, `grossCents = netCents = amountCents`, `deductions: []`, `sale: null`, `saleId: null`, `canceledVia: null`, `cancelReason: null`, `originalMethods: []`, `customer` = el cliente (se guarda en el reembolso), destino enmascarado; campos de siempre: `method: "transfer"`, `reason: "OTHER"`. Historia: `CREATED` con quien la hizo y el motivo. Sale en `GET /sales/refunds` (todos los filtros; `canceledVia` nunca la incluye; `q` la encuentra por nombre o teléfono del cliente), en el detalle, en el reveal de la CLABE y en `GET /sales/refunds/pending` (`saleId: null`); se paga con `POST …/settlements` como cualquiera (respuesta con `saleId: null`). `PATCH …/destination` acepta otra CLABE, pero `STORE_CREDIT` → `422 REFUND_DESTINATION_NOT_ALLOWED` (para devolverlo al saldo: ajuste positivo §8.2); `PATCH …/deductions` → `422 REFUND_DEDUCTIONS_NOT_APPLICABLE`. **Nunca** produce `refund.settled` (no es una venta del bot) ni aviso por WhatsApp (§13-10). En base: `sale_refunds.saleId` es opcional, `origin` (`SALE_CANCEL` para todo lo anterior) y `customerId`, con un CHECK por origen; un cliente con conversiones no se puede borrar (FK `RESTRICT`). **Corte de caja:** un pago de conversión ligado a caja es un movimiento de la caja (efectivo resta del esperado, `bank_transfer` entra como transferencia) pero **no** es una línea de venta del corte (no tiene venta). **Efectivo de repartidores:** no le afecta (lee reembolsos por venta). **Analítica** (resumen de ventas de la sucursal): las conversiones **no** cuentan como reembolsos pagados ni pendientes (ese saldo ya contó cuando se abonó).
4. **Cobro (§8.4).** `store_credit` mayor que el total → `422 STORE_CREDIT_EXCEEDS_TOTAL {totalCents}` (como en el bot); si la suma de métodos no efectivo pasa del total, el `422 PAYMENT_AMOUNT_INVALID` / `CHANGE_EXCEEDS_CASH_TENDERED` de siempre. `store_credit` con `paymentMethodId` → `422 PAYMENT_METHOD_NOT_SUPPORTED`. Un cobro ligado a caja (`cashSessionId`) **no** registra el saldo en el corte (solo el efectivo y el cambio). Dos cobros simultáneos del mismo cliente se serializan: el segundo recibe `422 STORE_CREDIT_INSUFFICIENT` si ya no alcanza. En la venta el pago es `STORE_CREDIT` (`GET /sales/:id` lo trae como los demás pagos); el estado de cuenta lo etiqueta «Saldo a favor». El ticket impreso y el recibo A4 (PDF) también lo muestran «Saldo a favor» (seguimiento del verificador de T4, punto 12).
5. **Abonos con saldo (§13-12, resuelto por el dueño el 2026-12-10: «En «Registrar pago» y «Cobrar todo» aparece saldo a favor como forma de pago»).**
    - **«Registrar pago»** (`POST /sales/:id/payments`): `method: "store_credit"` (forma corta o dentro de `payments[]`, combinable con los demás métodos), sin `paymentMethodId` (con él → `422 PAYMENT_METHOD_NOT_SUPPORTED`). Solo si la venta tiene cliente (`422 STORE_CREDIT_CUSTOMER_REQUIRED`). La suma no puede pasar del adeudo (`422 PAYMENT_EXCEEDS_DEBT`, como siempre); `store_credit` por encima del saldo → `422 STORE_CREDIT_INSUFFICIENT {availableCents}` (raíz y `details`). Nada se escribe en los errores. Se descuenta en la misma transacción (movimiento `SALE_PAYMENT` / `SALE_DEBIT` con la venta y quien cobró); bloquea primero al cliente y luego la venta: si el cliente de la venta cambió en ese instante → `409 CONCURRENT_UPDATE_CONFLICT` (reintentar). Con `cashSessionId` el saldo **no** entra al corte (solo los demás métodos). La respuesta gana `storeCreditAppliedCents` y `storeCreditBalanceCents` (saldo que queda) solo cuando se mandó `store_credit`; el replay con la misma `Idempotency-Key` devuelve la misma respuesta y no descuenta dos veces. Dos abonos simultáneos del mismo cliente se serializan: el segundo recibe `STORE_CREDIT_INSUFFICIENT` si ya no alcanza.
    - **«Cobrar todo»** (doc 30): `store_credit` es un método más de `payments[]` (hasta 5, combinable). Ver doc 30 «Saldo a favor».
    - **No** se acepta en la entrega en mostrador (`POST /sales/:id/handover`), ni en el cobro del repartidor en la parada, ni en la revisión de comprobantes del bot → `422 PAYMENT_METHOD_NOT_SUPPORTED`.
    - **Cancelar** una venta devuelve al saldo **todo** lo pagado con saldo, también lo abonado después (suma de todos sus pagos `STORE_CREDIT`), como en el punto 6.
6. **Cancelación de una venta pagada con saldo (§5.1).** Lo pagado con saldo vuelve como pago automático `store_credit` del reembolso (`byUser: null`) y un movimiento `SALE_PAYMENT_RETURN`; con destino `STORE_CREDIT`, el resto del neto como otro pago automático (`REFUND_CREDIT`). Las deducciones salen **primero de la parte no pagada con saldo** y solo el exceso de la parte pagada con saldo (§13-11, abierto para el dueño). Estos pagos automáticos del momento de cancelar **no suben** `version` (el reembolso nace con `version: 1`). La historia gana `STORE_CREDITED` (`after: {amountCents, movement, movementId, balanceAfterCents}`); `movement` es el `kind` de `GET /customers/:id/store-credit/movements` (`SALE_PAYMENT_RETURN` o `REFUND_CREDIT`), nunca el nombre de la base (`SALE_CANCEL_RESTORE`), también en las filas guardadas antes (se traduce al leer). El aviso `refund.bot_cancel_pending` es solo por lo que queda pendiente. Si la venta ya no tiene cliente (se borró), no se puede abonar: todo el neto queda pendiente como antes.
7. **Destino `STORE_CREDIT` (§3, §5.5).** En la cancelación del POS sin cliente → `422 STORE_CREDIT_CUSTOMER_REQUIRED` (nada se escribe; el reintento corregido se ejecuta). En `PATCH …/destination`: abona todo lo pendiente, el reembolso queda `SETTLED`, `version` sube una vez, la historia guarda `DESTINATION_CHANGED` y luego `STORE_CREDITED` (con quien lo cambió), y si la venta es del bot llega `refund.settled` (método `STORE_CREDIT`, referencia `null`). Sin cliente → `422 STORE_CREDIT_CUSTOMER_REQUIRED`; si el cliente de la venta cambió en ese instante → `409 CONCURRENT_UPDATE_CONFLICT` (reintentar).
8. **Lecturas (§7).** `storeCreditBalanceCents` en `GET /customers/:id` y las respuestas de `POST` / `PATCH /customers` (mismo armado), en cada fila de `GET /customers/listing`, en `customer` de los borradores (`GET /sales/drafts/:id`, `GET /sales/drafts`, las respuestas que devuelven el borrador) y de `GET /sales/:id`. **No** en la búsqueda vieja `GET /customers`. Visible con el permiso de leer el cliente o la venta (§13-9, como se propuso).
9. **Seguimiento del verificador de T3:** `PATCH …/deductions` que deja el neto exactamente en lo ya pagado (> 0) deja el reembolso `SETTLED` y manda `refund.settled` si la venta es del bot (una sola vez). Un pago `bank_transfer` ligado a caja entra al corte como `transfer` (probado).
10. **Permisos (§10).** `read:CustomerStoreCredit` y `update:CustomerStoreCredit` para el Manager de fábrica (seed, sucursales nuevas y `scripts/ops/grant-sale-cancel-permissions.cjs`, que ahora agrega los siete permisos; idempotente). Ningún otro rol.
11. **Orden de bloqueo:** toda escritura de saldo bloquea primero la fila del cliente (`FOR NO KEY UPDATE`) y después la venta o el reembolso, como el cobro a crédito.
12. **Seguimiento del verificador de T4.**
    - **Aprobar una solicitud `CANCELLATION` mientras el POS cancela la misma venta** ya no se bloquea mutuamente: la bandeja toma el cliente de la venta antes del bloqueo de cancelación y de la solicitud (cliente → bloqueo de cancelación → solicitud → venta), el mismo orden que la cancelación del POS y la del bot. La que llega segunda espera; si la venta ya quedó cancelada, la cancelación del POS responde la cancelación guardada (`200`).
    - **Analítica** (`GET /analytics/sales/summary` y cada punto de `GET /analytics/sales/timeseries`): `collectedCents` **ya no cuenta lo pagado con saldo a favor** (no es dinero nuevo: entró cuando el cliente pagó la primera vez). Ventas brutas, netas, adeudo y número de ventas no cambian. Ver doc 55 §6.
    - **PDF**: el método `STORE_CREDIT` se imprime «Saldo a favor» en el ticket, el recibo A4 y el recibo de cobro.
    - **`Cache-Control: no-store`** también en `GET /sales/refunds/pending` y `POST /sales/refunds/:id/settlements` (Diferencias T3 punto 5: todas las respuestas de reembolsos).
13. **Borrar un cliente con saldo (§13-16, resuelto por el dueño el 2026-12-10: «No, bloquear mientras tenga saldo»).** `DELETE /customers/:id` con `storeCreditBalanceCents > 0` → `409 CUSTOMER_HAS_STORE_CREDIT` con `balanceCents` en la raíz y en `details` (`{statusCode, error, message, timestamp, balanceCents, details: {balanceCents}}`); nada se borra. Se revisa después de `CUSTOMER_HAS_OPEN_DEBT` y antes de `CUSTOMER_HAS_ACTIVE_BACKORDERS`, con la fila del cliente bloqueada (el mismo bloqueo que toma primero toda escritura de saldo, así que un abono de saldo simultáneo no se cuela). El POS ofrece «Archivar» (siempre permitido) o dejar el saldo en 0 (ajuste §8.2 o conversión §8.3) antes de borrar. No hay borrado masivo de clientes (solo exportación). Texto sugerido: «El cliente tiene saldo a favor de {balanceCents}; no se puede eliminar. Archívalo o deja su saldo en cero.»


## Adiciones (T4.1)

Respuestas a las preguntas del frontend después de T4 (spec `src/chatbot-api/presentation/store-credit-reads-t41.integration.spec.ts`). Todo es aditivo: ningún campo cambia de nombre ni desaparece.

1. **`storeCreditBalanceCents` en las filas de `GET /sales` — agregado.** Antes no venía. Ahora el `customer` de cada fila es `{ id, name, storeCreditBalanceCents }` (entero ≥ 0, el saldo **actual** del cliente, el mismo de `GET /customers/:id`). Sin cliente, `customer: null` como siempre. Mismo permiso (`read:Sale`), misma consulta (sin petición extra). «Pedidos» → «Cobrar saldo» puede ofrecer el saldo a favor directo desde la fila; con `0` no mostrar nada.
2. **`refundPreview.destination` de una solicitud `CANCELLATION` resuelta — sí sigue; no se agregó nada a `resolution`.** En `GET /chatbot-requests/:id`, `decision.refundPreview.destination` es el destino que el cliente dio en la solicitud, guardado en ella, y se sigue leyendo igual después de `APPROVE_CANCELLATION` o `REJECT_CANCELLATION`: `{ "type": "STORE_CREDIT" }` o `{ "type": "BANK_TRANSFER", holderName, bankName, clabeLast4 }` (nunca la CLABE completa). `decision.resolution` no cambia (`{action, reason, …, resolvedBy, resolvedAt}`). Para «Saldo a favor · se abonó al aprobar» basta `resolution.action === "APPROVE_CANCELLATION"` + `refundPreview.destination.type === "STORE_CREDIT"`. Tener en cuenta:
   - El resto de `refundPreview` se calcula **al leer**: con la venta ya cancelada, `saleStatus: "CANCELED"` y `grossCents` / `expectedNetCents` = `0`. El monto abonado no está en la solicitud: está en el reembolso (`GET /sales/refunds?status=ALL&q=<folio>`, pagos `store_credit` en `settlements[]`).
   - Es el destino **de la solicitud**. Si después el personal cambia el destino del reembolso (§5.5), el destino vigente está en el reembolso, no aquí.
   - La lista de la bandeja no trae `decision` (solo el detalle), antes ni después de resolver.
