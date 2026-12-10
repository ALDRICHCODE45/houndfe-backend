# Chatbot ↔ backend: cancelación de pedidos desde WhatsApp y reembolsos — contrato del bot v1

**Estado:** **T1, T2, T3 y T4 implementados** en la rama `feat/bot-sale-cancel` (sin publicar todavía; ver «Diferencias con el contrato (T1)», «(T2)», «(T3)» y «(T4)» al final). Tarea: `odd/tasks/bot-sale-cancel.md` (S1–S13; decisiones L1–L4), rama `feat/bot-sale-cancel`. Lado POS: `docs/frontend-handoff/74-cancelaciones-y-reembolsos.md` (el bot no llama nada de ese documento). Las formas salen del código actual (`src/chatbot-api/presentation/chatbot-api.controller.ts`, `dto/cancel-bot-sale.request.ts`, `src/sales/sales.service.ts` `cancelSale` / `applyCancellation` / `buildCancellationRefunds`, `src/sales/domain/sale.entity.ts` `Sale.cancel`, `order-history.response.ts`, `src/chatbot-requests/domain/chatbot-feed.ts`, `bot-request-envelope.ts`) más lo que agregan T1–T4. Si la implementación difiere, este documento se corrige con una sección «Diferencias con el contrato», como los demás handoffs.

Marcas: **(a confirmar en implementación)** = propuesta del backend que la implementación debe verificar contra el código; **(abierto)** = necesita decisión del dueño, del bot o del frontend. Lista completa en §12.

## 0. Decisiones que implementa

| # | Decisión (tal como se transmitió) | Dónde |
| --- | --- | --- |
| L1 | «el cliente puede cancelar desde WhatsApp (siempre con confirmación) pedidos «Sin pagar y pagados no enviados»; los pagados se cancelan y el equipo gestiona el reembolso; enviados/entregados → al equipo.» | §2–§4 |
| L2 | OK del chatbot a las propuestas 1–7. «Revisá los dos bordes antes (CREDIT con pagos parciales → refundPendingCents debe ser lo pagado; comprobante PENDING en venta cancelada → qué pasa con él).» | §5.4, §5.5 |
| L4 | Cancelación pagada «Configurable por sucursal»; destino del reembolso «El cliente elige»; deducciones «Configurable por sucursal»; cierre «Pantalla en POS + aviso al cliente» | §4, §5, §6, §7 |
| O1 (dueño, 2026-12-10) | El saldo a favor se usa en el POS **y** en pedidos del bot (el bot le dice el saldo al cliente y puede aplicarlo al checkout); **no** en el catálogo público | §8 |
| O2 | El saldo a favor **no vence** | §8 |
| O3 | El personal ajusta el saldo (sumar/restar) o lo convierte en reembolso por transferencia, con permiso propio y motivo obligatorio; todo queda en el historial | §8.1 (pantalla: doc 74) |
| O4 | Una aprobación pendiente **nunca vence** ni se aprueba/rechaza sola: queda pendiente. Tras X horas (por sucursal) va un recordatorio al equipo y el bot recibe `sale.cancel_still_pending`. **No hay estado `EXPIRED`** | §6.4 |
| F (frontend) | Destino `BANK_TRANSFER` (no `TRANSFER`); la aprobación es un **subtipo nuevo de solicitud del chatbot, `CANCELLATION`**, en la bandeja «Solicitudes»; configuración en `pos-settings` | §4.3, §6 |
| L6 (dueño, 2026-12-10) | Recordatorio de aprobación «Se repite cada X horas» (el bot le avisa al cliente **solo la primera vez**); aviso al cliente cuando el personal cancela «Solo si la venta vino del bot»; deducciones: la política de la sucursal calcula una **deducción esperada para toda cancelación** (bot y POS), que el personal puede modificar con un permiso propio y motivo antes de pagar | §5.1, §6.4, §7 |

## 1. Qué está disponible y cuándo

| Fase | Para el bot | Estado |
| --- | --- | --- |
| **T1** | Propiedad por teléfono (S1), `X-Idempotency-Key` (S2), `cancellable` / `cancelBlockReason` (S3), bloque `refund` con `refundPendingCents` (S4; sin deducciones ni destino), borde CREDIT con abonos (§5.4), comprobante pendiente cerrado (§5.5), `canceledVia`, `sale.canceled_by_staff` (S7) | **implementado** (rama) |
| **T2** | Modo por sucursal: al momento o con aprobación (`202` + solicitud `CANCELLATION`), `sale.cancel_approved` / `sale.cancel_rejected` / `sale.cancel_still_pending`, deducciones en `refund.deductions` | **implementado** (rama) |
| **T3** | `refundDestination` `BANK_TRANSFER` obligatorio en ventas con pagos (`REFUND_DESTINATION_REQUIRED`, `CLABE_INVALID`), `refund.settled` | **implementado** (rama) |
| **T4** | Saldo a favor: destino `STORE_CREDIT`, `customer.storeCreditBalanceCents` en `by-phone`, `sale.storeCreditCents` en el checkout | **implementado** (rama) |

- **Recomendación (abierto, §12-1):** liberar T1–T3 juntos al bot, para no pedir una CLABE que el backend todavía no guarda. Desde T1 `refundDestination` **se acepta y se valida** (no da `400` por miembro desconocido); se guarda y se exige desde T3.
- `STORE_CREDIT` antes de T4 → `422 STORE_CREDIT_NOT_AVAILABLE`. La señal para ofrecerlo es que `customer.storeCreditBalanceCents` **exista** en `by-phone` (§8.1).

## 2. Historial de pedidos: `cancellable`, `cancelBlockReason`, `pendingCancellation` (aditivo)

`GET /chatbot-api/customers/by-phone/:phone/orders?phoneCountryCode=52[&petId=…]` (scope `customers:read`; misma ruta, mismo orden, ver `customer-pets-bot-contract.md` §6). Cada pedido gana:

```json
{
  "saleId": "uuid", "folio": "A-2612-000031", "deliveryStatus": "PENDING",
  "fulfillmentMode": "DELIVERY", "paymentStatus": "PAID", "totalCents": 89800, "paidCents": 89800,
  "cancellable": true,
  "cancelBlockReason": null,
  "pendingCancellation": null,
  "payments": [ { "method": "TRANSFER", "amountCents": 89800, "reference": "…" } ],
  "…": "…"
}
```

| Campo | Fase | Valores |
| --- | --- | --- |
| `cancellable` | T1 | `true` si `POST …/cancel` pasaría ahora las reglas de estado y entrega (§4.4). No mira el destino ni el modo de aprobación |
| `cancelBlockReason` | T1 | `null` si `cancellable`; si no, el primero que aplique en este orden: `CANCELED`, `NOT_CONFIRMED`, `DELIVERED`, `SHIPPED`, `SHIPMENT_ACTIVE`, `CANCEL_PENDING_APPROVAL` |
| `pendingCancellation` | T2 | `{ "requestId", "folio", "requestedAt" }` mientras haya una solicitud `CANCELLATION` abierta (`NEW` / `IN_PROGRESS`) para el pedido; `null` en cualquier otro caso (también antes de T2) |

- **Las mismas reglas que la cancelación** (S3), calculadas con el mismo código.
- `DELIVERED` incluye las ventas de mostrador: **el bot no cancela nada entregado** (L1), aunque el POS sí pueda cancelar una venta de mostrador.
- `SHIPMENT_ACTIVE`: guía de paquetería viva (comprando, comprada o cancelándose).
- `CANCEL_PENDING_APPROVAL` (T2) se agrega al enum de S3: el pedido sigue activo mientras el equipo decide. Repetir el `POST` devuelve la misma solicitud.
- **Hoy la ruta solo lista pedidos `CONFIRMED`**: `CANCELED` y `NOT_CONFIRMED` no aparecen en la práctica (quedan en el enum por si la ruta se amplía), y un pedido recién cancelado **desaparece** del historial (abierto, §12-6).

## 3. Flujo del bot (resumen)

1. El cliente pide cancelar → historial. Si `cancellable: false`, explica según `cancelBlockReason`; con `DELIVERED` / `SHIPPED` / `SHIPMENT_ACTIVE` abre una solicitud al equipo (§4.8).
2. **Siempre pide confirmación** (L1). Si `paidCents > 0`, pide el destino: CLABE + titular, o saldo a favor (solo si `storeCreditBalanceCents` existe).
3. `POST /chatbot-api/sales/:saleId/cancel` con un `X-Idempotency-Key` nuevo por intento (reutilízalo solo para reintentar ese intento).
4. `200 CANCELED` → confirma con el resumen del reembolso. `202 PENDING_APPROVAL` → «quedó en revisión»; el resultado llega por el feed (§7).

## 4. `POST /chatbot-api/sales/:saleId/cancel` v2

Scope `sales:write` (sin cambio). `saleId` UUID (`400` si no). Presupuesto `write` de la credencial.

### 4.1 Cabeceras

| Cabecera | Regla |
| --- | --- |
| `Authorization: Bearer svc_…` | obligatoria |
| `X-Idempotency-Key` | **opcional** (S2). 1–128 caracteres imprimibles (recomendado: UUID); otra cosa → `400 INVALID_IDEMPOTENCY_KEY`. §4.5 |

### 4.2 Cuerpo (cerrado: miembros desconocidos → `400`)

```json
{
  "phoneCountryCode": "52",
  "phone": "5512349901",
  "reason": "CUSTOMER_REQUEST",
  "cashierUserId": "uuid",
  "refundDestination": { "type": "BANK_TRANSFER", "clabe": "012180001234567899", "holderName": "Juan Pérez López" }
}
```

| Campo | Regla |
| --- | --- |
| `phoneCountryCode` | **obligatorio (nuevo, S1).** `^[0-9]{1,10}$`, como el checkout |
| `phone` | **obligatorio (nuevo, S1).** `^[0-9]{1,20}$`, como el checkout |
| `reason` | obligatorio, sin cambio de enum: `CUSTOMER_REQUEST`, `ORDER_ERROR`, `OUT_OF_STOCK`, `DUPLICATE_SALE`, `OTHER`. **Manda `CUSTOMER_REQUEST`** cuando el cliente cancela: el canal lo marca `canceledVia: "BOT"`, no hay un motivo nuevo. Los demás valores se siguen aceptando por compatibilidad. `HOLD_EXPIRED` sigue siendo solo del sistema |
| `cashierUserId` | **ahora opcional** (S1). UUID. Si viene, queda como quien canceló y como actor del movimiento de stock. Si no viene, el actor es **el cajero de la venta** (`Sale.userId`, el que mandaste en el checkout), como en los metadatos de entrega del bot (confirmado en T1). Un id que no es miembro de la sucursal → `422 CASHIER_NOT_FOUND` (confirmado en T1; se revisa después de la propiedad) |
| `refundDestination` | §4.3. Obligatorio **solo** si la venta tiene pagos (`paidCents > 0`) y **solo desde T3**. En una venta sin pagos se ignora (`refund: null`) |

### 4.3 `refundDestination`

```json
{ "type": "BANK_TRANSFER", "clabe": "012180001234567899", "holderName": "Juan Pérez López" }
{ "type": "STORE_CREDIT" }
```

| `type` | Campos | Desde |
| --- | --- | --- |
| `BANK_TRANSFER` | `clabe`: 18 dígitos con dígito verificador válido (si no → `422 CLABE_INVALID`); `holderName`: 2–120 caracteres tras recortar (si no → `400`) | se valida desde T1; se guarda y exige desde T3 |
| `STORE_CREDIT` | nada más | T4 (antes → `422 STORE_CREDIT_NOT_AVAILABLE`) |

- **Dígito verificador** (para validarlo antes de llamar): pesos `3, 7, 1` repetidos sobre los primeros 17 dígitos; suma de `(dígito × peso) mod 10`; verificador = `(10 − (suma mod 10)) mod 10` = dígito 18.
- La CLABE es **dato privado**: nunca vuelve completa al bot. En respuestas y feed va enmascarada: `{ "type": "BANK_TRANSFER", "holderName": "Juan Pérez López", "bankName": "BBVA MEXICO", "clabeLast4": "7899" }`. `bankName` sale de los 3 primeros dígitos (catálogo de bancos); `null` si el código no se conoce. Con saldo: `{ "type": "STORE_CREDIT" }`.
- El personal puede cambiar el destino antes de pagar (S10); `refund.settled` trae el destino final (§7.5).

### 4.4 Reglas, en orden

1. **Propiedad (S1).** La venta existe en la sucursal de la credencial **y** su cliente tiene exactamente ese `phoneCountryCode` + `phone` (la misma comparación exacta, sin canonicalizar, que el checkout). Si no → `404 SALE_NOT_FOUND`, idéntico a un id inexistente.
2. **Ya cancelada** → `200` con el resultado guardado (replay, §4.5), aunque la haya cancelado el personal: mira `canceledVia`.
3. **Estado** no `CONFIRMED` → `409 SALE_NOT_CANCELLABLE`.
4. **Entrega** `SHIPPED` o `DELIVERED` (cualquier tipo, también mostrador) → `409 SALE_DELIVERED_CANNOT_CANCEL`.
5. **Guía activa** → `409 SHIPMENT_ACTIVE {shipmentId}`.
6. **Solicitud abierta (T2).** Si ya hay una solicitud `CANCELLATION` abierta para la venta → `202` con esa solicitud.
7. **Destino (T3).** `paidCents > 0` sin `refundDestination` → `422 REFUND_DESTINATION_REQUIRED`.
8. **Modo de la sucursal (T2).** Venta con pagos y la sucursal exige aprobación para ese monto → se crea la solicitud `CANCELLATION` y responde `202` (§4.7). Si no → se cancela ya, `200` (§4.6). **Una venta sin pagos siempre se cancela al momento.**

La cancelación hace lo de hoy (stock de vuelta por el kardex, reservas liberadas, capacidad de promociones devuelta, evento `sale.canceled`) y además crea el reembolso (§5) y cierra los comprobantes pendientes (§5.5).

### 4.5 Idempotencia (S2)

| Caso | Resultado |
| --- | --- |
| Misma clave, después de un éxito | La **misma respuesta** guardada (`200` o `202`), **aunque cambie `reason` u otro campo** (sin `409`) |
| Misma clave mientras la primera sigue corriendo | `409 IDEMPOTENCY_KEY_IN_FLIGHT`: **reintenta** con la misma clave en un momento |
| Misma clave usada antes para **otra** venta | `409 IDEMPOTENCY_KEY_CONFLICT`: clave nueva |
| Sin clave | Como hoy: otro cancel de una venta ya cancelada devuelve el resultado guardado (§4.4-2); con solicitud abierta, `202` con la misma |
| Error que no sea de idempotencia | La clave se libera; reintentar con la misma clave vuelve a ejecutar |

La clave vale por credencial: la misma clave con la misma venta repite la respuesta; con otra venta, `IDEMPOTENCY_KEY_CONFLICT`. Implementado en T1: la clave se toma **dentro** de la transacción de la cancelación, así que cualquier rechazo (`404`, `409`, `422`) la libera solo; la clave fija por venta del POS (`sale:cancel:{saleId}`) ya no la usa el bot. Como un segundo intento con la misma clave espera a que termine el primero y luego repite su respuesta, `IDEMPOTENCY_KEY_IN_FLIGHT` casi nunca aparece; si aparece, reintenta con la misma clave.

### 4.6 `200` — cancelada al momento

```json
{
  "outcome": "CANCELED",
  "saleId": "uuid",
  "folio": "A-2612-000031",
  "status": "CANCELED",
  "canceledAt": "2026-12-10T18:02:11.000Z",
  "canceledVia": "BOT",
  "cancelReason": "CUSTOMER_REQUEST",
  "refundedCents": 89800,
  "restockedItems": [ { "productId": "uuid", "variantId": null, "quantity": 2 } ],
  "refund": {
    "refundId": "cmw…",
    "paidCents": 89800,
    "deductions": [ { "kind": "SHIPPING", "amountCents": 9900, "percent": null } ],
    "netCents": 79900,
    "storeCreditedCents": 0,
    "refundPendingCents": 79900,
    "destination": { "type": "BANK_TRANSFER", "holderName": "Juan Pérez López", "bankName": "BBVA MEXICO", "clabeLast4": "7899" }
  }
}
```

| Campo | Significado |
| --- | --- |
| `outcome` | `CANCELED` (aquí) o `PENDING_APPROVAL` (§4.7) |
| `canceledVia` | `BOT` si la canceló el bot (también al aprobarse una solicitud); en un replay de una venta que canceló el personal, `POS`; `SYSTEM` si la canceló el sistema (apartado vencido); `null` en cancelaciones de antes de T1 |
| `refundedCents` | campo de siempre; ahora = `paidCents` también en ventas CREDIT con abonos (§5.4) |
| `refund` | `null` si no había nada pagado |
| `refund.paidCents` | todo lo pagado (incluido lo pagado con saldo a favor, T4) |
| `refund.deductions` | **T2.** `{kind, amountCents, percent}`: `SHIPPING` (envío pagado), `PERCENT` (`percent` 0.01–100) o, si el personal la editó después, `MANUAL`. `[]` sin política o antes de T2 |
| `refund.netCents` | `paidCents − Σ deductions` (nunca < 0) |
| `refund.storeCreditedCents` | **T4.** Lo que ya volvió al saldo en esta operación: lo pagado con saldo y, con destino `STORE_CREDIT`, todo `netCents`. `0` antes de T4 |
| `refund.refundPendingCents` | **Lo que el equipo debe devolver** (S4). `netCents = storeCreditedCents + refundPendingCents` |
| `refund.destination` | destino enmascarado (§4.3); `null` antes de T3 |
| `refund.refundId` | id del reembolso (cuid), el mismo de `refund.settled` |

Texto sugerido: «Listo, cancelamos tu pedido {folio}. Te devolveremos {refundPendingCents} a tu cuenta {bankName} •••• {clabeLast4}; te avisamos cuando hagamos la transferencia.» Explica las deducciones («se descontó el envío, $99.00»). Con `storeCreditedCents > 0`: «{storeCreditedCents} ya están en tu saldo a favor».

### 4.7 `202` — en aprobación (T2)

```json
{
  "outcome": "PENDING_APPROVAL",
  "saleId": "uuid",
  "folio": "A-2612-000031",
  "status": "CONFIRMED",
  "requestId": "uuid",
  "requestFolio": "S-000241",
  "requestedAt": "2026-12-10T18:02:11.000Z",
  "refundPreview": {
    "paidCents": 89800,
    "expectedDeductions": [ { "kind": "SHIPPING", "amountCents": 9900, "percent": null } ],
    "expectedNetCents": 79900,
    "destination": { "type": "BANK_TRANSFER", "holderName": "Juan Pérez López", "bankName": "BBVA MEXICO", "clabeLast4": "7899" }
  }
}
```

- `requestId` es una solicitud del chatbot de subtipo `CANCELLATION` (§6.2): **el backend la crea** con esta llamada; no hay otro `POST` del bot.
- La venta **sigue activa** (`CONFIRMED`). `refundPreview` es informativo: `expectedDeductions` / `expectedNetCents` son la **sugerencia** de la política (nombre `expected*` = calculado, sin aplicar); el reembolso real (`refund.deductions`, lo aplicado) se fija al aprobar, y el personal puede cambiar las deducciones al aprobar con su permiso y motivo (pueden entrar abonos o cambiar la política).
- Texto sugerido: «Recibimos tu solicitud de cancelación del pedido {folio}. El equipo la revisa y te avisamos por aquí.»

### 4.8 Enviados o entregados → al equipo

Con `SALE_DELIVERED_CANNOT_CANCEL`, `SHIPMENT_ACTIVE` o `cancelBlockReason` `DELIVERED` / `SHIPPED` / `SHIPMENT_ACTIVE`, **no** reintentes: abre una solicitud con `POST /chatbot-api/requests` (subtipo `TALK_TO_HUMAN` o `COMPLAINT`, `chatbot-requests-bot-contract.md`) mencionando el folio. `CANCELLATION` **no** se crea por esa ruta (§6.2).

### 4.9 Errores

Cuerpo de solo código `{ "statusCode", "error", "message" }` con `error === message`, más el detalle indicado. Validación: `400` con el cuerpo por campo de siempre.

| HTTP | `error` (+ detalle) | Cuándo | Qué hace el bot |
| --- | --- | --- | --- |
| 400 | validación por campo | falta `phoneCountryCode` / `phone` o formato inválido, `reason` fuera del enum, `cashierUserId` no UUID, `refundDestination` mal formado (`type` desconocido, `holderName` vacío o > 120, miembros extra), miembros desconocidos, `saleId` no UUID | bug del bot |
| 400 | `INVALID_IDEMPOTENCY_KEY` | `X-Idempotency-Key` vacía, > 128 o con caracteres de control | bug del bot |
| 403 | `INSUFFICIENT_SCOPE` | sin `sales:write` | configuración |
| 404 | `SALE_NOT_FOUND` | id inexistente, de otra sucursal **o de otro cliente** (S1) | «No encuentro ese pedido a tu nombre» |
| 409 | `SALE_NOT_CANCELLABLE` | la venta no está `CONFIRMED` | explicar; no reintentar |
| 409 | `SALE_DELIVERED_CANNOT_CANCEL` | `SHIPPED` o `DELIVERED` | al equipo (§4.8) |
| 409 | `SHIPMENT_ACTIVE {shipmentId}` | guía activa | al equipo (§4.8) |
| 409 | `IDEMPOTENCY_KEY_IN_FLIGHT` | la misma clave sigue corriendo | **reintentar** con la misma clave |
| 409 | `IDEMPOTENCY_KEY_CONFLICT` | clave usada para otra venta | clave nueva |
| 422 | `REFUND_DESTINATION_REQUIRED` | **T3.** venta con pagos sin `refundDestination` | pedir el destino |
| 422 | `CLABE_INVALID` | CLABE sin 18 dígitos o verificador incorrecto | pedir la CLABE otra vez |
| 422 | `STORE_CREDIT_NOT_AVAILABLE` | `STORE_CREDIT` antes de T4 | no ofrecer saldo |
| 422 | `CASHIER_NOT_FOUND` | `cashierUserId` que no es miembro de la sucursal | omitir el campo |
| 429 | `RATE_LIMITED` + `Retry-After` | presupuesto `write` | esperar |

## 5. Reembolsos: lo que el bot debe saber

### 5.1 Qué se devuelve

- **Lo pagado** (`paidCents`): pagos confirmados (efectivo, tarjeta, transferencia confirmada, vales, saldo a favor). Los comprobantes **pendientes** no cuentan (§5.5).
- **Menos deducciones** de la política de la sucursal (T2, S12, L6): ninguna, el envío pagado, o un porcentaje. La política calcula una **deducción esperada** (`expectedDeductions`) para **toda** cancelación (bot y POS); al cancelar se aplica tal cual (`deductions`) salvo que el personal la cambie con su permiso y un motivo. El bot ve lo aplicado en `refund.deductions` y el monto final en `refund.settled`.
- **Al destino elegido** (S10): `BANK_TRANSFER` queda pendiente hasta que el equipo transfiere y registra la referencia; `STORE_CREDIT` se abona en la misma operación (nunca queda pendiente).
- Lo pagado **con saldo a favor** (T4) vuelve siempre al saldo, sea cual sea el destino; las deducciones salen primero de la parte que va al destino elegido **(abierto, §12-10)**.

### 5.2 Un reembolso por venta

Desde T1 una cancelación crea **un** reembolso por venta (`refundId`); en T2 gana deducciones y en T3 destino. Hoy se crea uno por pago; esos reembolsos viejos siguen igual y nunca llegan al bot.

### 5.3 Pagos en partes

El equipo puede transferir en varias partes; el bot **no** recibe aviso por cada una, solo `refund.settled` cuando el reembolso queda en cero (§7.5).

### 5.4 Venta a crédito (CREDIT) con abonos (L2, S4)

Hoy `Sale.cancel` da `refundedCents = 0` para toda venta `CREDIT`, aunque haya abonos. **Desde T1** se devuelve **lo pagado** (`paidCents`), en cualquier origen (bot, POS, sistema), y la deuda restante se anula. Una venta del bot sin abonos sigue sin reembolso (`refund: null`). Ejemplo: total $1,000, abonado $300 → `paidCents: 30000`, `refundPendingCents: 30000` (sin deducciones).

### 5.5 Comprobante de transferencia PENDING en una venta cancelada (L2, S5) — **implementado en T1**

- Al cancelar (bot, POS o sistema), cada comprobante `PENDING` de la venta pasa a `REJECTED` con `rejectionReason: "SALE_CANCELED"` en la misma transacción, para que nadie apruebe un pago de una venta cancelada. `customerReason` queda `null`. (La revisión de comprobantes ya ocultaba los de ventas no confirmadas; ahora quedan cerrados de verdad.)
- Su solicitud `TRANSFER_RECEIPT` abierta se cierra como `CANCELLED` con motivo `SALE_CANCELED` (evento de auditoría del sistema, sin actor; quien la atendía recibe el aviso de solicitud cerrada), y llega `request.cancelled` con `reason: "SALE_CANCELED"`, `cancelledBy: "SYSTEM"` (valor nuevo; el resto del payload como siempre: `requestId`). **No le mandes nada al cliente por ese item**: ACK `STALE` (el cliente ya sabe de la cancelación por tu respuesta, `sale.canceled_by_staff` o `sale.cancel_approved`).
- Ese dinero **no** entra en `paidCents` (no estaba confirmado). Si el cliente dice que sí transfirió, abre una solicitud al equipo; el personal lo resuelve con un ajuste de saldo o un reembolso manual (doc 74) **(abierto, §12-5)**.
- El apartado vencido no cambia: el barrido sigue sin cancelar ventas con comprobante pendiente (`sale.pickup_expired_review`).

## 6. Aprobación por sucursal (T2, S9)

### 6.1 Modos (`pos-settings` de la sucursal, doc 74 §2)

| `botCancelMode` | Venta con pagos |
| --- | --- |
| `INSTANT` (por defecto: igual que hoy) | se cancela al momento (`200`) |
| `APPROVAL_ABOVE_THRESHOLD` | aprobación (`202`) cuando `paidCents ≥ botCancelApprovalThresholdCents`; si no, al momento |
| `ALWAYS_APPROVAL` | siempre aprobación (`202`) |

Las ventas sin pagos se cancelan siempre al momento. El bot no lee la configuración: lo sabe por `200` / `202`.

### 6.2 La solicitud `CANCELLATION`

Es una solicitud del chatbot (`chatbot-requests-bot-contract.md`) de `kind: "DECISION"`, `subtype: "CANCELLATION"`, que **crea el backend** en el `POST …/cancel` (no se acepta en `POST /chatbot-api/requests`: `422 SUBTYPE_DISABLED`, como `TRANSFER_RECEIPT`). Aparece en la bandeja «Solicitudes» del POS con su reclamo, liberación y eventos en tiempo real de siempre. Datos que guarda:

| Campo | Valor |
| --- | --- |
| `sourceRequestId` | el `X-Idempotency-Key` si es UUID; si no, uno generado por el servidor |
| `conversationRef` | el chat espejado del teléfono del cliente (como las solicitudes de comprobante), o `null` |
| cliente | el de la venta (siempre vinculado) |
| `summary` | «Cancelación de {folio} · pagado {paidCents}» |
| `detail` (snapshot) | `{saleId, folio, reason, paidCents, totalCents, deliveryStatus, fulfillmentMode, refundPreview, destination}` (destino enmascarado; la CLABE completa queda en el dato privado) |

Por `GET /chatbot-api/requests` (scope `requests:read`) la ves como cualquier otra solicitud abierta.

### 6.3 Decisión del equipo

| Acción del personal | Efecto | El bot recibe |
| --- | --- | --- |
| `APPROVE_CANCELLATION` | la venta se cancela (canal `BOT`, con el destino que mandaste); la solicitud queda `RESOLVED` | `sale.cancel_approved` con el reembolso real |
| `REJECT_CANCELLATION` (motivo interno + `customerReason`) | el pedido **sigue activo**; la solicitud queda `RESOLVED` | `sale.cancel_rejected` con `customerReason` |

- **Sin `request.answered`** para `CANCELLATION`: los items de venta de §7 lo sustituyen. Tampoco `request.overdue_notice` (sin reloj de vencimiento; el recordatorio de §6.4 lo reemplaza) **(a confirmar en implementación)**.
- Si el pedido se envió o entregó mientras esperaba, aprobar falla con el mismo error de §4.4 y el personal lo rechaza.
- El personal no puede «cancelar» la solicitud (como toda decisión, `422 CANCEL_NOT_ALLOWED`): se cierra con aprobar o rechazar. Tampoco se une con otra (`MERGE` no se ofrece) **(a confirmar)**.
- Si el personal cancela la venta desde el POS mientras la solicitud está abierta, la solicitud se cierra `CANCELLED` con motivo `SALE_CANCELED` y llega `sale.canceled_by_staff` (no es una decisión automática: la venta dejó de estar activa) **(abierto, §12-8)**.
- **El cliente se arrepiente** («ya no quiero cancelar»): `POST /chatbot-api/requests/:requestId/cancel` con `reason: "CUSTOMER_WITHDREW"` (scope `requests:cancel`, ruta de siempre). El pedido sigue activo y no llega ningún item. Si el equipo ya decidió, responde `409 ALREADY_RESOLVED` con `resolution` (`{action: "APPROVE_CANCELLATION" | "REJECT_CANCELLATION", …}`): entrega eso.

### 6.4 Nunca vence (O4)

No hay `EXPIRED` ni decisión automática. Cada `botCancelApprovalReminderHours` (por sucursal, por defecto 24) sin decisión: un aviso al equipo en el POS, **repetido** cada X horas hasta que se resuelva (L6). Tú recibes **un solo** `sale.cancel_still_pending` por solicitud: el del primer recordatorio (L6, «el bot le avisa al cliente solo la primera vez»).

## 7. Items del feed

Los cuatro tipos de cancelación y `refund.settled` son **items de venta**: sobre con `requestId: null` y la clave extra `saleId`, como `sale.pickup_*` (`pay-in-store-hold-bot-contract.md`). Mismo feed (`GET /chatbot-api/feed`, `feed:read`), mismo ACK (`POST /chatbot-api/deliveries/:deliveryId/outcome`, `feed:ack`), dedupe por `deliveryId`, recuperación con `saleUndeliveredResumeAfter`, nunca en `pending-deliveries`. La solicitud `CANCELLATION`, cuando la hay, va en el payload (`requestId`, `requestFolio`).

```json
{
  "cursor": "000000005120",
  "deliveryId": "9a2c…",
  "type": "sale.cancel_approved",
  "requestId": null,
  "saleId": "uuid",
  "conversationRef": "wa:5215512349901",
  "payload": { "…": "ver abajo" },
  "notBefore": null,
  "expiresAt": null
}
```

**Campos comunes de todo payload:** `saleId`, `folio`, `branchName`, `customerFirstName`, `phoneCountryCode`, `phone`, `conversationRef` (mismas reglas que `backorder.*`: con `conversationRef: null` usa el teléfono del payload; el teléfono es dato personal, fuera de logs). Fechas ISO UTC con `Z`.

**`refund`** en los payloads = el bloque de §4.6 (`refundId`, `paidCents`, `deductions`, `netCents`, `storeCreditedCents`, `refundPendingCents`, `destination` enmascarado), o `null` sin pagos.

| `type` | Fase | Cuándo (misma transacción) | Payload extra | Una sola vez por |
| --- | --- | --- | --- | --- |
| `sale.cancel_approved` | T2 | el equipo aprobó y la venta se canceló | `requestId`, `requestFolio`, `canceledAt`, `cancelReason`, `refund` | solicitud |
| `sale.cancel_rejected` | T2 | el equipo rechazó; la venta sigue activa | `requestId`, `requestFolio`, `rejectedAt`, `customerReason` | solicitud |
| `sale.cancel_still_pending` | T2 | pasaron `botCancelApprovalReminderHours` sin decisión | `requestId`, `requestFolio`, `requestedAt` | solicitud |
| `sale.canceled_by_staff` | T1 | el personal canceló desde el POS una venta **creada por el bot** (S7) | `canceledAt`, `cancelReason`, `refund` | venta |
| `refund.settled` | T3 | un reembolso de una venta del bot (creada o cancelada por el bot) quedó en cero por acción del personal: último pago registrado o cambio de destino a saldo | §7.5 | reembolso |

- **Una cancelación hecha por el bot no produce item** (ya tienes la respuesta). Un apartado vencido sigue produciendo solo `sale.pickup_expired`.
- `sale.canceled_by_staff` solo para ventas creadas por el bot (`channel: ONLINE`; decisión del dueño L6). La nota interna del personal (`cancelNote`) **no** viaja. «Vencer apartado ahora» sigue produciendo solo `sale.pickup_expired`.
- Unicidad por base de datos: una fila por (solicitud, tipo), (venta, tipo) o (reembolso, tipo). El feed sigue siendo al menos una vez: dedupe por `deliveryId`.

### 7.1 `sale.cancel_approved`

```json
{ "type": "sale.cancel_approved", "payload": {
  "saleId": "uuid", "folio": "A-2612-000031", "branchName": "Centro", "customerFirstName": "Rosa",
  "phoneCountryCode": "52", "phone": "5512349901", "conversationRef": "wa:5215512349901",
  "requestId": "uuid", "requestFolio": "S-000241",
  "canceledAt": "2026-12-10T20:15:00.000Z", "cancelReason": "CUSTOMER_REQUEST",
  "refund": { "refundId": "cmw…", "paidCents": 89800, "deductions": [], "netCents": 89800,
              "storeCreditedCents": 0, "refundPendingCents": 89800,
              "destination": { "type": "BANK_TRANSFER", "holderName": "Juan Pérez López", "bankName": "BBVA MEXICO", "clabeLast4": "7899" } } } }
```

### 7.2 `sale.cancel_rejected`

```json
{ "type": "sale.cancel_rejected", "payload": {
  "saleId": "uuid", "folio": "A-2612-000031", "branchName": "Centro", "customerFirstName": "Rosa",
  "phoneCountryCode": "52", "phone": "5512349901", "conversationRef": "wa:5215512349901",
  "requestId": "uuid", "requestFolio": "S-000241", "rejectedAt": "2026-12-10T20:15:00.000Z",
  "customerReason": "Tu pedido ya está en ruta; te llega hoy." } }
```

`customerReason` es obligatorio al rechazar (1–300 caracteres, como `REJECT_RECEIPT`): siempre viene. Texto sugerido: «El equipo revisó tu solicitud y tu pedido {folio} sigue en curso. {customerReason}».

### 7.3 `sale.cancel_still_pending`

```json
{ "type": "sale.cancel_still_pending", "payload": {
  "saleId": "uuid", "folio": "A-2612-000031", "branchName": "Centro", "customerFirstName": "Rosa",
  "phoneCountryCode": "52", "phone": "5512349901", "conversationRef": "wa:5215512349901",
  "requestId": "uuid", "requestFolio": "S-000241", "requestedAt": "2026-12-10T18:02:11.000Z" } }
```

Antes de enviarlo, lee el historial: si `pendingCancellation` ya es `null` (decidida o retirada), ACK `STALE`.

### 7.4 `sale.canceled_by_staff`

```json
{ "type": "sale.canceled_by_staff", "payload": {
  "saleId": "uuid", "folio": "A-2612-000031", "branchName": "Centro", "customerFirstName": "Rosa",
  "phoneCountryCode": "52", "phone": "5512349901", "conversationRef": "wa:5215512349901",
  "canceledAt": "2026-12-10T20:15:00.000Z", "cancelReason": "OUT_OF_STOCK",
  "refund": { "refundId": "cmw…", "paidCents": 45900, "deductions": [], "netCents": 45900,
              "storeCreditedCents": 0, "refundPendingCents": 45900, "destination": null } } }
```

Una cancelación del POS puede venir sin destino (`destination: null`): el equipo contacta al cliente o paga en mostrador. Si el cliente quiere dar su CLABE, ábrele una solicitud al equipo **(abierto, §12-12)**.

### 7.5 `refund.settled`

```json
{ "type": "refund.settled", "payload": {
  "saleId": "uuid", "folio": "A-2612-000031", "branchName": "Centro", "customerFirstName": "Rosa",
  "phoneCountryCode": "52", "phone": "5512349901", "conversationRef": "wa:5215512349901",
  "refundId": "cmw…",
  "amountCents": 79900,
  "method": "BANK_TRANSFER",
  "reference": "SPEI 0012345678",
  "settledAt": "2026-12-11T16:30:00.000Z",
  "destination": { "type": "BANK_TRANSFER", "holderName": "Juan Pérez López", "bankName": "BBVA MEXICO", "clabeLast4": "7899" },
  "settlements": [
    { "amountCents": 40000, "method": "BANK_TRANSFER", "reference": "SPEI 0012345601", "settledAt": "2026-12-10T22:00:00.000Z" },
    { "amountCents": 39900, "method": "BANK_TRANSFER", "reference": "SPEI 0012345678", "settledAt": "2026-12-11T16:30:00.000Z" }
  ] } }
```

| Campo | Significado |
| --- | --- |
| `amountCents` | total devuelto = `netCents` final (con las deducciones que haya dejado el personal) |
| `method`, `reference`, `settledAt` | del **último** pago. `method` es el método del POS en mayúsculas: `BANK_TRANSFER`, `TRANSFER`, `CASH`, `CARD_CREDIT`, `CARD_DEBIT`, `STORE_CREDIT` (y `VOUCHER` / `OTHER` / `CREDIT`, raros). `TRANSFER` = transferencia registrada con la forma de pago genérica, cuenta como enviado fuera del saldo igual que `BANK_TRANSFER` (Adiciones T4.1-3) |
| `settlements` | todos los pagos, en orden. Con cambio de destino a saldo, el último es `{ "method": "STORE_CREDIT", "reference": null }` |
| `destination` | destino final enmascarado (puede diferir del que mandaste si el personal lo cambió) |

Texto sugerido: «Ya te devolvimos {amountCents} de tu pedido {folio} a tu cuenta {bankName} •••• {clabeLast4} (referencia {reference}).»

### 7.6 ACK

Como `sale.pickup_*`: `PROVIDER_ACCEPTED`, `DELIVERY_UNKNOWN` y `STALE`; `DEFERRED_WINDOW_CLOSED`, `DEFERRED_HUMAN_SESSION` y `PROVIDER_REJECTED` → `422 OUTCOME_NOT_ALLOWED`. Pueden llegar fuera de la ventana de 24 h: plantilla aprobada o `STALE` **(abierto, §12-13)**.

## 8. Saldo a favor (T4, S11)

### 8.1 Saldo en `by-phone`

`GET /chatbot-api/customers/by-phone?phoneCountryCode=52&phone=…` (scope `customers:read`): `customer` gana `storeCreditBalanceCents` (entero ≥ 0) desde T4. **Antes de T4 la clave no existe** (no es `0`).

```json
{ "found": true, "customer": { "customerId": "uuid", "firstName": "Ana", "…": "…", "storeCreditBalanceCents": 12500 } }
```

- **No vence** (O2). Es por cliente de la sucursal.
- Se mueve por: reembolsos a saldo, cancelaciones de ventas pagadas con saldo, uso en el checkout del bot o en el POS, ajustes manuales del personal y conversión a transferencia (O3). El bot no ve los movimientos; si el saldo cambió, léelo de nuevo.

### 8.2 Usar saldo en el checkout del bot

`POST /chatbot-api/checkouts`: `sale` gana `storeCreditCents` (opcional, entero ≥ 1).

| Regla | Error |
| --- | --- |
| `storeCreditCents ≤` saldo del cliente (leído en la transacción del checkout) | `422 STORE_CREDIT_INSUFFICIENT {availableCents}` |
| `storeCreditCents ≤` total de la venta | `422 STORE_CREDIT_EXCEEDS_TOTAL {totalCents}` |
| cliente nuevo (`createIfAbsent`), saldo 0 | `422 STORE_CREDIT_INSUFFICIENT {availableCents: 0}` |

- Queda como un pago `STORE_CREDIT` de la venta y se descuenta del saldo **en la misma transacción** (el checkout ya es idempotente: un replay no descuenta dos veces).
- Si cubre todo el total, la venta queda pagada (sin comprobante ni recordatorios de pago). Si es parcial, el resto sigue el flujo de siempre (transferencia, pago en tienda).
- La respuesta del checkout gana `storeCreditAppliedCents` y `storeCreditBalanceCents` (saldo después). En el historial el pago aparece con `method: "STORE_CREDIT"`.
- **No** existe en el catálogo público (O1).

## 9. Qué no cambia

Las demás rutas y campos del historial, el checkout sin `storeCreditCents`, los items `sale.pickup_*`, `backorder.*` y de solicitudes, y la creación de solicitudes por `POST /chatbot-api/requests`. Los reembolsos de antes de T1 nunca producen items.

## 10. Checklist de despliegue (propuesto)

1. El bot **tolera miembros nuevos** antes del backend: `cancellable`, `cancelBlockReason`, `pendingCancellation` en el historial; `outcome`, `refund`, `canceledVia` en la respuesta; `storeCreditBalanceCents`; `request.cancelled` con `cancelledBy: "SYSTEM"`; solicitudes con `subtype: "CANCELLATION"` en `GET /chatbot-api/requests`.
2. **Cambio incompatible (S1):** `phoneCountryCode` y `phone` pasan a obligatorios en `POST …/cancel`. Primero el bot que ya los manda; después el backend.
3. Migraciones aditivas (por definir en implementación): `Sale.canceledVia`, subtipo `CANCELLATION`, destino/deducciones/versión del reembolso, tipos nuevos del feed, libro del saldo a favor.
4. **Sin scopes nuevos:** `sales:write`, `customers:read`, `requests:read`, `requests:cancel`, `feed:read`, `feed:ack` y el del checkout cubren todo.

## 11. Códigos nuevos (resumen)

`REFUND_DESTINATION_REQUIRED`, `CLABE_INVALID`, `STORE_CREDIT_NOT_AVAILABLE`, `STORE_CREDIT_INSUFFICIENT {availableCents}`, `STORE_CREDIT_EXCEEDS_TOTAL {totalCents}`, `INVALID_IDEMPOTENCY_KEY`, `CASHIER_NOT_FOUND`. De siempre, con uso nuevo: `SALE_NOT_FOUND` (propiedad), `IDEMPOTENCY_KEY_IN_FLIGHT` (reintentar), `IDEMPOTENCY_KEY_CONFLICT` (solo otra venta). Valores nuevos: `cancelBlockReason` (`CANCEL_PENDING_APPROVAL` además de S3), `canceledVia` `BOT | POS | SYSTEM`, subtipo `CANCELLATION`, acciones `APPROVE_CANCELLATION` / `REJECT_CANCELLATION`, `cancelledBy: "SYSTEM"` y motivo `SALE_CANCELED` en `request.cancelled`.

## 12. Puntos abiertos

| # | Punto | Propuesta | Decide |
| --- | --- | --- | --- |
| 1 | Liberar T1–T3 juntos al bot | sí | dueño / bot |
| 2 | Actor por defecto sin `cashierUserId` | **resuelto (T1):** `Sale.userId` | implementación |
| 3 | `422 CASHIER_NOT_FOUND` | **resuelto (T1):** sí (miembro de la sucursal) | implementación |
| 4 | Comprobante PENDING al cancelar | **resuelto (T1):** `REJECTED` + `SALE_CANCELED`; `request.cancelled` `SYSTEM` | implementación (L2) |
| 5 | Cliente que sí transfirió con comprobante cerrado | solicitud al equipo; ajuste de saldo o reembolso manual | dueño |
| 6 | Pedidos cancelados recientes en el historial | no por ahora (agregar `status` + filtro si hace falta) | bot |
| 7 | `sale.canceled_by_staff` solo para ventas creadas por el bot | **resuelto (L6):** solo ventas del bot | dueño |
| 8 | Solicitud abierta cuando el POS cancela la venta → `CANCELLED` `SALE_CANCELED` | sí | dueño |
| 9 | Recordatorio de aprobación: una vez o repetido | **resuelto (L6):** al equipo se repite cada X horas; al bot, `sale.cancel_still_pending` solo la primera vez | dueño |
| 10 | Deducciones cuando hubo pago con saldo | salen primero de lo que va al destino elegido (de la parte **no** pagada con saldo); el exceso, de la parte pagada con saldo. **Implementado así en T4, sigue abierto para el dueño** | dueño |
| 11 | Deducciones automáticas también en cancelaciones del POS | **resuelto (L6):** deducción esperada en toda cancelación (bot y POS), editable con `update:RefundDeduction` + motivo (doc 74 §3, §3.2) | dueño (doc 74) |
| 12 | Ruta para que el bot fije el destino de un reembolso creado por el POS | no en v1 | bot / dueño |
| 13 | `DEFERRED_WINDOW_CLOSED` para estos items | no (como `sale.pickup_*`) | bot |
| 14 | Sin `request.answered` ni `request.overdue_notice` para `CANCELLATION` | sí | implementación / bot |

## Diferencias con el contrato (T1)

Lo que el código de T1 hace distinto de lo escrito arriba, o lo precisa:

1. **Orden de validación.** `refundDestination` se valida antes que la propiedad: un `STORE_CREDIT` (`422 STORE_CREDIT_NOT_AVAILABLE`) o una CLABE inválida (`422 CLABE_INVALID`) responden aunque la venta no sea de ese cliente. No revela nada de la venta. En T1 el destino válido se ignora (no se guarda: T3).
2. **Forma de `409 SHIPMENT_ACTIVE`.** Es la del guard de guías que ya usa el POS: `{ "statusCode": 409, "error": "SHIPMENT_ACTIVE", "code": "SHIPMENT_ACTIVE", "message": "The order has an active carrier label: cancel the label first", "details": { "shipmentId": "uuid" } }` (`shipmentId` dentro de `details`; `message` no es igual a `error`). Los demás errores siguen la forma de §4.9 (más `timestamp`).
3. **`refund.refundPendingCents` es el de la cancelación.** En T1 = `netCents` (lo pagado). No baja cuando el equipo registra pagos del reembolso: un replay devuelve exactamente la respuesta original. El estado del pago llega con `refund.settled` (T3).
4. **Reembolsos viejos.** Una venta cancelada antes de T1 (uno por pago) se lee como un solo `refund`: `refundId` = el reembolso más antiguo, montos sumados. Una venta CREDIT con abonos cancelada antes de T1 responde `refund: null` y `refundedCents: 0` (así quedó registrada).
5. **Replay sin clave.** Una venta ya cancelada (por quien sea) responde el resultado guardado aunque cambien `reason` o `cashierUserId`; `canceledVia` dice quién la canceló (`POS`, `BOT`, `SYSTEM`, o `null` antes de T1).
6. **`IDEMPOTENCY_KEY_IN_FLIGHT`** prácticamente no se observa (ver §4.5); el bot debe seguir tratándolo como «reintentar».

## Diferencias con el contrato (T2)

Lo que el código de T2 hace distinto de lo escrito arriba, o lo precisa:

1. **`202 PENDING_APPROVAL`** sale exactamente con la forma de §4.7; `refundPreview.destination` es `null` hasta T3. El `202` se guarda en la idempotencia como el `200`: la misma clave repite el mismo `202` aunque la solicitud se haya rechazado después (para un intento nuevo, clave nueva). Sin clave, con una solicitud abierta, responde un `202` nuevo con esa solicitud (`refundPreview` recalculado).
2. **Solicitud `CANCELLATION`**: `summary` = «Cancelación de {folio} · pagado $898.00»; `sourceRequestId` = la `X-Idempotency-Key` si es UUID, si no un UUID del servidor; `source` = `BOT:SALE_CANCEL`. **Sin reloj SLA** (confirmado §6.3/§12-14): nunca `overdueAt`, nunca `request.overdue_notice`; **sin `request.answered`**: el resultado llega solo por `sale.cancel_approved` / `sale.cancel_rejected`. `POST /chatbot-api/requests` con `subtype: "CANCELLATION"` → `422 SUBTYPE_DISABLED`.
3. **Aprobar**: la venta se cancela con `canceledVia: "BOT"` y el motivo que mandaste, pero quien canceló (`canceledByUserId`, actor del kardex) es **el gerente que aprobó** (no el `cashierUserId` de la solicitud). Las deducciones son las de la política **al aprobar** (o las que fije el gerente con su permiso). Si la venta ya no se puede cancelar, el `409` va al personal y la solicitud sigue abierta.
4. **Cancelación desde el POS con solicitud abierta**: la solicitud se cierra `CANCELLED` con `cancelReason: "SALE_CANCELED"` (evento del sistema) **sin** item `request.cancelled`; llega `sale.canceled_by_staff`, **también si la venta no la creó el bot** (el cliente pidió cancelarla por WhatsApp, así que sí le interesa). Un `POST …/cancel` posterior repite la cancelación del personal (`canceledVia: "POS"`).
5. **El cliente se arrepiente** (`CUSTOMER_WITHDREW`): la ruta de siempre; la solicitud queda `CANCELLED`, no hay item de venta, el pedido vuelve a `cancellable: true`.
6. **Recordatorios**: `sale.cancel_still_pending` solo con el **primer** recordatorio (una fila por solicitud). El siguiente recordatorio se agenda con las horas vigentes al enviar el anterior (cambiar `botCancelApprovalReminderHours` no mueve el que ya está agendado). Corren con el reloj del barrido de apartados (cada 30 s) y **no** esperan a la apertura de la sucursal.
7. **`refund.deductions`** = `[{kind, amountCents, percent}]` de lo aplicado (`SHIPPING` = envío cobrado hasta lo pagado; `PERCENT` = `percent` % de lo pagado, centavo mitad hacia arriba; `MANUAL` solo si el personal lo agregó). `refundedCents` y `refund.paidCents` = lo pagado (bruto); `netCents` = `refundPendingCents` = bruto − deducciones.
8. **`cashierUserId`** debe ser un miembro **activo** (usuario activo) de la sucursal; si no, `422 CASHIER_NOT_FOUND`.
9. **Una sola solicitud `CANCELLATION` abierta por venta** (seguimiento del verificador): dos `POST …/cancel` simultáneos sobre la misma venta (con o sin claves distintas) responden `202` con la **misma** solicitud. Una cancelación del personal desde el POS que coincide con tu `POST` siempre cierra la solicitud (`CANCELLED`, `SALE_CANCELED`) y te llega `sale.canceled_by_staff` (punto 4).
10. **Solicitud que quedó abierta con la venta ya cancelada** (datos anteriores a esta corrección): si el personal la aprueba o la rechaza, o vence su recordatorio, se cierra `CANCELLED` con `cancelReason: "SALE_CANCELED"` (evento del sistema): **no** llega `sale.cancel_approved` ni `sale.cancel_rejected` ni más `sale.cancel_still_pending`; si la canceló el personal, llega `sale.canceled_by_staff` (una vez por venta). Un `POST …/cancel` sobre esa venta repite la cancelación guardada y también cierra la solicitud.
11. **`refundPreview` del `202`** usa el mismo bruto que la cancelación (`paidCents` de la venta): al aprobar, `refund.netCents` = `refundPreview.expectedNetCents` mientras la política de deducciones no cambie.

## Diferencias con el contrato (T3)

Lo que el código de T3 hace distinto de lo escrito arriba, o lo precisa:

1. **Cuándo se exige el destino (§4.4-7).** `422 REFUND_DESTINATION_REQUIRED` solo si la venta tiene pagos **y** el neto esperado por la política de la sucursal es > 0 (con una deducción del 100 % no se pide). Se revisa después de la regla 6: con una solicitud `CANCELLATION` abierta responde el `202` de siempre aunque no mandes destino. Como todo rechazo, libera la `X-Idempotency-Key` (el reintento corregido con la misma clave se ejecuta).
2. **`STORE_CREDIT` sigue respondiendo `422 STORE_CREDIT_NOT_AVAILABLE`** hasta T4 (como §4.3); no se guarda nada con ese tipo. `CLABE_INVALID` / `STORE_CREDIT_NOT_AVAILABLE` / `400` siguen validándose antes de la propiedad (Diferencias T1-1).
3. **Dónde se guarda.** Al momento: en el reembolso. Con aprobación: en la solicitud `CANCELLATION` (dato privado; el `202` y la bandeja solo ven la forma enmascarada) y pasa al reembolso al aprobarse. Repetir el `POST` con otra CLABE mientras la solicitud sigue abierta **no** la cambia: el `202` devuelve el destino guardado (para corregirla, el personal cambia el destino del reembolso después de aprobar).
4. **Forma enmascarada** (respuestas `200` / `202`, `refund` de los items, `refund.settled`): `{type: "BANK_TRANSFER", holderName, bankName, clabeLast4}`. `holderName` es el que mandaste, recortado. `bankName` sale de una tabla de los bancos principales (nombres del catálogo SPEI, p. ej. `BBVA MEXICO`, `BANAMEX`, `BANORTE`, `NU MEXICO`, `MERCADO PAGO W`); un código desconocido → `null`. La CLABE completa nunca vuelve al bot.
5. **`refund.settled` (§7.5)**: se produce cuando el **último pago registrado** deja el reembolso en cero y la venta es del bot: creada por el bot (`ONLINE`), cancelada por el bot, o cuya cancelación del personal ya te llegó como `sale.canceled_by_staff` (T2-4). Una fila por reembolso (índice único). Los reembolsos de antes de T1 (uno por pago) nunca la producen. **Pagos parciales: ningún item** (§5.3). El cambio de destino a saldo a favor es T4.
6. **Campos de `refund.settled`**: `method`, `reference` y `settledAt` son los del pago que lo dejó en cero (el último registrado); `settlements` van en orden de `settledAt` (y de registro). `method` en mayúsculas: `BANK_TRANSFER`, `CASH`, `CARD_CREDIT`, `CARD_DEBIT`, `TRANSFER`, `VOUCHER`, `OTHER`, `CREDIT` (`STORE_CREDIT` llega con T4). `reference` puede ser `null`. `destination` es el destino final (puede ser `null` si la cancelación fue del personal sin destino: entonces di solo el monto y la referencia).
7. **`refund.refundPendingCents`** sigue siendo el de la cancelación (Diferencias T1-3); el pago real llega con `refund.settled`.

## Diferencias con el contrato (T4)

Lo que el código de T4 hace distinto de lo escrito arriba, o lo precisa:

1. **Destino `STORE_CREDIT` (§4.3).** Se acepta desde T4 (`STORE_CREDIT_NOT_AVAILABLE` ya no se responde). El reembolso se abona al saldo en la misma operación: `refund.storeCreditedCents` = lo pagado con saldo + (con destino `STORE_CREDIT`) el resto del neto; `refund.refundPendingCents` = `netCents − storeCreditedCents`; `destination: { "type": "STORE_CREDIT" }`. Un replay repite esos números (se guardan al cancelar). Sin aviso al equipo cuando no queda nada pendiente.
2. **Cuándo se exige el destino (§4.4-7, T3-1).** Solo si, después de devolver al saldo lo pagado con saldo, queda neto esperado > 0. Una venta pagada toda con saldo se cancela **sin** `refundDestination` (todo vuelve al saldo).
3. **Lo pagado con saldo (§5.1).** Vuelve siempre al saldo, sea cual sea el destino. Las deducciones salen primero de la parte **no** pagada con saldo; solo el exceso reduce lo que vuelve al saldo (abierto, §12-10). Ejemplo: pagado $898.00 ($700.00 saldo + $198.00 transferencia), envío $99.00 → `storeCreditedCents: 70000`, `refundPendingCents: 9900`.
4. **Con aprobación (§4.7, §6).** La solicitud guarda `STORE_CREDIT` (`refundPreview.destination: { "type": "STORE_CREDIT" }`); al aprobar, el reembolso queda abonado y `sale.cancel_approved` trae `refund.storeCreditedCents` / `refundPendingCents: 0`.
5. **`refund.settled` (§7.5, T3-5).** Además del último pago registrado, lo produce: el cambio de destino a saldo por el personal (`method: "STORE_CREDIT"`, `reference: null`, `amountCents` = neto final) y una edición de deducciones que deja el neto exactamente en lo ya pagado (seguimiento del verificador de T3). Siempre una sola vez por reembolso. Las cancelaciones con destino `STORE_CREDIT` **no** lo producen (ya lo dice la respuesta o `sale.cancel_approved` / `sale.canceled_by_staff`).
6. **`by-phone` (§8.1).** `customer.storeCreditBalanceCents` viene **siempre** desde T4 (también `0`). Solo en `GET …/customers/by-phone`; la respuesta de `PUT …/customers/by-phone` no cambia.
7. **Checkout (§8.2).** `sale.storeCreditCents`: entero 1–2147483647 (otra cosa → `400`); entra al hash de idempotencia solo cuando viene. Orden: precios y `expectedTotalCents` (`PROMO_RE_QUOTE` primero), luego `422 STORE_CREDIT_EXCEEDS_TOTAL {totalCents}` y `422 STORE_CREDIT_INSUFFICIENT {availableCents}` (el detalle en la raíz y en `details`); nada se escribe (tampoco el cliente nuevo de `createIfAbsent`). La respuesta gana `sale.storeCreditAppliedCents` y `sale.storeCreditBalanceCents` (saldo después) **solo** cuando se mandó; `sale.paymentStatus` es `PARTIAL` o `PAID` y `paidCents` lo aplicado. Pagada toda con saldo: sin `paymentDueAt` ni fecha de vencimiento (no hay recordatorios de pago). **Parcial:** la venta ya tiene un pago, así que —como cualquier venta con un abono— queda fuera de los recordatorios automáticos de pago y del vencimiento automático del apartado (ambos solo miran ventas sin nada pagado); el resto se cobra por el flujo de siempre (comprobante de transferencia, pago en tienda), pero el bot no recibe `sale.payment_reminder` / `sale.pickup_expired` de esa venta.
8. **Historial (§2).** El pago con saldo aparece en `payments[]` con `method: "STORE_CREDIT"`.
9. **Conversión de saldo a transferencia** (POS, doc 74 §8.3): resta saldo (el bot lo ve al releer `storeCreditBalanceCents`) y crea un reembolso sin venta que el bot **nunca** recibe (ni `refund.settled` ni otro item; abierto doc 74 §13-10).


## Adiciones (T4.1)

Respuestas a las preguntas del bot después de T4 (spec `src/chatbot-api/presentation/store-credit-reads-t41.integration.spec.ts`). Todo es aditivo.

1. **`GET /chatbot-api/checkouts/status` con un checkout que mandó `storeCreditCents` — ya venía; nada agregado.**
   - `status` es `succeeded` o `not_observed`. **El backend no responde `succeeded_unverified`**: si el bot lo usa, es un estado propio (no hay otra forma de este cuerpo).
   - En `succeeded`, `checkout` es el recibo de creación **byte-idéntico** al `201`: `checkout.sale.paymentStatus`, `paidCents` y `debtCents` vienen siempre; `checkout.sale.storeCreditAppliedCents` y `storeCreditBalanceCents` vienen cuando el checkout mandó `storeCreditCents` (ejemplo: total $450.00, saldo aplicado $150.00 → `paymentStatus: "PARTIAL"`, `paidCents: 15000`, `debtCents: 30000`, `storeCreditAppliedCents: 15000`).
   - Son valores **del momento del checkout** (no cambian si después entra un pago o se cancela). El estado vivo va al lado de `checkout`: `paymentState` (y `paymentDueAt`, `hold`), como en `pay-in-store-hold-bot-contract.md`.
2. **Reembolso partido (parte a saldo, parte a la cuenta).**
   - **`refund.settled.amountCents` es el neto total** del reembolso (`netCents`, incluida la parte que volvió al saldo), **no** solo lo transferido.
   - **`settlements[]` sí distingue**: lo que volvió al saldo es un pago automático `{ "method": "STORE_CREDIT", "reference": null }` (registrado al cancelar o al aprobar); lo que el equipo mandó a la cuenta es `BANK_TRANSFER` (u otro método del POS). Lo enviado a la cuenta = Σ `settlements[].amountCents` con `method !== "STORE_CREDIT"`. `method` / `reference` / `settledAt` de la raíz son del **último** pago (el que lo dejó en cero). Ejemplo: pagado $898.00 ($300.00 con saldo + $598.00 por transferencia), destino `BANK_TRANSFER`, sin deducciones → `amountCents: 89800`, `method: "BANK_TRANSFER"`, `settlements: [ {STORE_CREDIT, 30000}, {BANK_TRANSFER, 59800} ]`.
   - **`202` `refundPreview` — agregado.** Antes no separaba. Ahora trae `expectedStoreCreditedCents` (lo que volvería al saldo) y `expectedRefundPendingCents` (lo que el equipo enviaría al destino), con los mismos nombres que `refund.storeCreditedCents` / `refund.refundPendingCents` del `200` (§4.6) y el prefijo `expected*` del preview. `expectedNetCents = expectedStoreCreditedCents + expectedRefundPendingCents`. Reglas (las mismas que aplica la aprobación, Diferencias T4-3): lo pagado con saldo vuelve al saldo; las deducciones salen primero de la parte no pagada con saldo; con destino `STORE_CREDIT` todo el neto va al saldo (`expectedRefundPendingCents: 0`). Ejemplo con envío $99.00 de deducción, pagado $300.00 saldo + $598.00 transferencia, destino `BANK_TRANSFER` → `expectedNetCents: 79900`, `expectedStoreCreditedCents: 30000`, `expectedRefundPendingCents: 49900`. También en el `202` que devuelve la solicitud ya abierta. Es una sugerencia: si el personal cambia las deducciones al aprobar, los números finales llegan en `sale.cancel_approved`. Tratarlos como opcionales en respuestas guardadas antes del despliegue.
3. **`TRANSFER` en `settlements[]` / `method` de `refund.settled` — sin cambios; aclaración.**
   - **Sí cuenta como dinero enviado al cliente fuera del saldo, igual que `BANK_TRANSFER`.** `TRANSFER` es la forma de pago genérica «Transferencia» del POS; `BANK_TRANSFER` es la transferencia SPEI a la CLABE del destino. Para el cliente las dos son «te transferimos»; solo `BANK_TRANSFER` garantiza que fue a la CLABE guardada (con `TRANSFER` no lo afirmes: di el monto y la `reference`).
   - **No es solo de datos viejos** (corrige §7.5 «`TRANSFER` / `CREDIT` en datos viejos»): el personal todavía puede registrar un pago de reembolso con `transfer`, y llega como `TRANSFER`. La regla de §Adiciones T4.1-2 no cambia: lo enviado fuera del saldo = Σ `settlements[].amountCents` con `method !== "STORE_CREDIT"` (incluye `TRANSFER`, `BANK_TRANSFER`, `CASH`, tarjetas, …).
   - Ejemplo: pagado $300.00 con saldo + $200.00 por transferencia, destino `BANK_TRANSFER`, el equipo registra `transfer` por $200.00 → `method: "TRANSFER"`, `settlements: [ {STORE_CREDIT, 30000}, {TRANSFER, 20000} ]`.
4. **El retorno automático a saldo al cancelar sí aparece en `refund.settled.settlements`** — sin cambios. Es la fila `{ "method": "STORE_CREDIT", "reference": null }`, con el `settledAt` de la cancelación (o de la aprobación), y va primero porque es la más antigua. Cuándo llega el item:
   - **Reembolso partido** (parte a saldo, resto `BANK_TRANSFER` pendiente): cuando el equipo registra el último pago; `settlements` trae la fila `STORE_CREDIT` y los pagos del equipo (T4.1-2).
   - **Todo vuelve al saldo al cancelar** (pagado todo con saldo, o destino `STORE_CREDIT`): **no hay** `refund.settled` (Diferencias T4-5): el monto ya está en la respuesta `200` (`refund.storeCreditedCents`) o en `sale.cancel_approved` / `sale.canceled_by_staff`.
   - Specs: `src/chatbot-api/presentation/store-credit-reads-t41.integration.spec.ts` («split refund…», «a `transfer` settlement…»).
