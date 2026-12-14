# 72 — Crédito por cliente: límite, plazo y revisión al cobrar

**Estado:** backend T1 y T2 implementados en la rama `feat/customer-credit` (sin merge). T1: valores por sucursal, crédito propio del cliente, bloque `credit` en las lecturas del cliente, revisión de crédito al cobrar (aviso, PIN de gerente o bloqueo), fecha de vencimiento con el plazo efectivo, ventas del bot y permisos. T2: aviso diario de deuda vencida al personal, aviso en la bandeja cuando una venta del bot deja al cliente fuera de su crédito y recordatorios de deuda al cliente por el bot (apagados por defecto) (§9). Migraciones: `20261225000000_customer_credit_storage` (T1) y `20261226000000_customer_credit_reminders` (T2).
**Por qué:** CEDIS vende a crédito a 15 días y cada cliente tiene un crédito asignado (en Pulpos: $299k por cobrar, 55 clientes con deuda).
**Criterio del dueño:** configurable y flexible. Con los valores por defecto **nada cambia** hasta que la sucursal lo configure.
**Actualización (rama `fix/charge-approval-target`, sin merge):** valores propios del cliente en las lecturas (§4), regla de permisos de la edición (§3), orden de las revisiones al cobrar (§13) y `approvalTarget` en los errores de PIN del cobro (§14).

## 1. Conceptos

| Concepto | Qué es |
|---|---|
| **Límite** | Deuda abierta máxima del cliente. `null` = sin límite. |
| **Plazo** | Días para pagar una venta con deuda (vencimiento = fecha de cobro + plazo). |
| **Deuda abierta** | Suma de `openDebtCents` de las ventas confirmadas del cliente (la misma cifra del listado de clientes y del resumen de ventas). |
| **Deuda vencida** | La parte de la deuda abierta cuyo `dueDate` ya pasó (mismo corte que `GET /sales`). |
| **Disponible** | Límite − deuda abierta (nunca negativo). `null` si no hay límite. |

- **Valor efectivo** = el del cliente si lo tiene; si no, el de la sucursal. El crédito es por sucursal porque los clientes son de la sucursal.
- Un cliente con `creditEnabled: false` **no puede dejar deuda** (solo ventas pagadas completas).
- Los clientes importados de Pulpos empiezan sin valores propios (siguen a la sucursal).

## 2. Configuración por sucursal

Se agregaron seis campos a la configuración del POS que ya existe (cuatro en T1, dos de recordatorios en T2):

| Método | Ruta | Permiso |
|---|---|---|
| GET | `/tenants/:tenantId/pos-settings` | `read:PosSettings` |
| PUT | `/tenants/:tenantId/pos-settings` | `update:PosSettings` |

```json
{
  "manualPriceManagerApprovalPercent": null,
  "stockDeductionMode": "AT_SALE",
  "reservedStockPolicy": "BLOCK",
  "defaultCreditDays": 15,
  "defaultCreditLimitCents": null,
  "creditOverLimitPolicy": "WARN",
  "creditOverduePolicy": "OFF",
  "creditRemindersEnabled": false,
  "creditReminderOffsetsDays": [-3, 0, 7],
  "updatedAt": null
}
```

| Campo | Valores | Por defecto |
|---|---|---|
| `defaultCreditDays` | entero 1–365 | `15` |
| `defaultCreditLimitCents` | entero ≥ 0, o `null` (sin límite) | `null` |
| `creditOverLimitPolicy` | `ALLOW` · `WARN` · `ALLOW_WITH_PIN` · `BLOCK` | `WARN` |
| `creditOverduePolicy` | `OFF` · `WARN` · `ALLOW_WITH_PIN` · `BLOCK` | `OFF` |
| `creditRemindersEnabled` | `true` / `false` | `false` |
| `creditReminderOffsetsDays` | lista de hasta 5 enteros distintos entre −30 y 90 (días respecto al vencimiento; negativo = antes). `[]` = ningún recordatorio | `[-3, 0, 7]` |

- **PUT:** los seis son **opcionales**: si no vienen, se conserva lo guardado (`manualPriceManagerApprovalPercent` sigue siendo obligatorio, como antes). `defaultCreditLimitCents: null` quita el límite. Un valor fuera de rango responde `400` (`defaultCreditDays: null`, `creditRemindersEnabled: null` y `creditReminderOffsetsDays: null` también son `400`). Las políticas no aceptan `null`: `creditOverLimitPolicy: null`, `creditOverduePolicy: null`, `reservedStockPolicy: null` y `stockDeductionMode: null` responden `400` (para conservar el valor, omitir la clave).
- `creditReminderOffsetsDays` se guarda **ordenado** (mandar `[7, -3, 0]` devuelve `[-3, 0, 7]`). Repetidos, decimales, más de 5 valores o fuera de −30…90 → `400`.
- Qué hace cada política cuando el cobro pasa el límite (`creditOverLimitPolicy`) o el cliente ya tiene deuda vencida (`creditOverduePolicy`):
  - `ALLOW` / `OFF`: nada.
  - `WARN`: el cobro pasa y la respuesta trae `creditWarning` (§5.1).
  - `ALLOW_WITH_PIN`: `422` y se puede reintentar con PIN de gerente (§5.2).
  - `BLOCK`: `422` sin opción de PIN (§5.3).

Textos sugeridos: «Plazo de crédito (días)», «Límite de crédito por defecto (vacío = sin límite)», «Si se pasa del límite: permitir / avisar / pedir PIN de gerente / bloquear», «Si tiene deuda vencida: no revisar / avisar / pedir PIN / bloquear», «Recordar la deuda al cliente por WhatsApp» y «Días del recordatorio (antes del vencimiento con signo menos)». Junto al interruptor: «Requiere la plantilla de WhatsApp aprobada».

## 3. Crédito propio del cliente

`POST /customers` y `PATCH /customers/:id` aceptan cuatro campos nuevos (opcionales):

```json
{
  "creditEnabled": true,
  "creditLimitCents": 500000,
  "creditDays": 30,
  "creditNote": "Paga los viernes"
}
```

| Campo | Valores | `null` |
|---|---|---|
| `creditEnabled` | `true` / `false` | sigue a la sucursal (que permite crédito) |
| `creditLimitCents` | entero ≥ 0 | usa el límite de la sucursal |
| `creditDays` | entero 1–365 | usa el plazo de la sucursal |
| `creditNote` | texto ≤ 500 (vacío = `null`) | sin nota |

- Ausente = sin cambio; `null` = vuelve al valor de la sucursal.
- **Permiso:** mandar **cualquiera** de los cuatro campos (aunque sea `null`) requiere **`update:CustomerCredit`**. Sin él: `403` con `error: "CUSTOMER_CREDIT_FORBIDDEN"` y no se guarda nada (tampoco los demás campos del cuerpo). Ocultar estos campos en el formulario si el usuario no tiene el permiso.
- **Los dos permisos son necesarios** (no basta `update:CustomerCredit`): la ruta en sí exige el permiso de siempre, `update:Customer` en `PATCH /customers/:id` (`create:Customer` en `POST /customers`); sin él responde `403` estándar antes de mirar el cuerpo. Encima, si el cuerpo trae algún campo de crédito, se exige `update:CustomerCredit` (`403 CUSTOMER_CREDIT_FORBIDDEN`). Regla para el formulario: editar el crédito = `update:Customer` **y** `update:CustomerCredit` (alta con crédito = `create:Customer` **y** `update:CustomerCredit`). Un usuario con solo `update:CustomerCredit` no puede usar la ruta.
- `creditLimitCents: 0` = no puede deber nada más allá de cero (con `WARN` solo avisa; con `BLOCK` impide toda deuda). Para prohibir el crédito usar `creditEnabled: false`.

## 4. Crédito visible: bloque `credit`

`GET /customers/:id` (y la respuesta de `POST`/`PATCH /customers`) y cada fila de `GET /customers/listing` traen:

```json
{
  "credit": {
    "enabled": true,
    "limitCents": 10000,
    "days": 15,
    "note": null,
    "openDebtCents": 5000,
    "overdueDebtCents": 3000,
    "availableCents": 5000,
    "source": "BRANCH"
  }
}
```

- `limitCents`, `days`: valores **efectivos** (cliente, si no sucursal).
- `availableCents`: `limitCents − openDebtCents` (mínimo 0); `null` sin límite; `0` si `enabled` es `false`.
- `source`: de dónde sale el **límite**: `CUSTOMER` (el cliente tiene `creditLimitCents`) o `BRANCH`.
- `note`: la nota del cliente (campo extra, no estaba en el borrador del contrato).
- **Valores propios del cliente** (tal como están guardados, sin resolver): junto al bloque vienen, en la raíz, `creditEnabled`, `creditLimitCents`, `creditDays` y `creditNote` (los cuatro campos de §3; `null` = sigue a la sucursal). Sirven para el formulario de edición: «plazo del cliente» (`creditDays` no nulo) frente a «de la sucursal» (`creditDays: null`, el efectivo está en `credit.days`). Vienen en `GET /customers/:id` y en las respuestas de `POST` / `PATCH /customers`, con la **misma visibilidad** que el bloque (si no viene `credit`, tampoco vienen estos cuatro). `GET /customers/listing` no los trae (solo `credit`).

```json
{
  "id": "…",
  "firstName": "Ana",
  "creditEnabled": null,
  "creditLimitCents": 2000,
  "creditDays": null,
  "creditNote": null,
  "credit": { "enabled": true, "limitCents": 2000, "days": 15, "source": "CUSTOMER", "…": "…" }
}
```
- **Visibilidad:** el bloque aparece si el usuario tiene `read:Sale` **o** `read:CustomerCredit`; si no, la clave **no viene** (como `metrics` del listado). `read:CustomerCredit` solo no desbloquea `metrics`.
- `GET /customers` (lista del selector del POS) **no** cambia: para mostrar el crédito al elegir cliente, pedir `GET /customers/:id`.

Textos sugeridos en el POS al elegir cliente: «Crédito disponible: $50.00 de $100.00 (vence a 15 días)», «Sin límite de crédito», «Sin crédito» cuando `enabled` es `false`, y «Deuda vencida: $30.00» en rojo si `overdueDebtCents > 0`.

## 5. Al cobrar

`POST /sales/drafts/:id/charge` revisa el crédito **solo si la venta deja deuda** (`debtCents > 0`, es decir crédito o pago parcial con cliente). Una venta pagada completa nunca se revisa. Aplica también a las cotizaciones convertidas a venta del POS (se cobran por el mismo endpoint).

Orden:

1. `creditEnabled: false` → `422 CREDIT_DISABLED { requestedCents }`.
2. **Sobre el límite** si `deuda abierta + deuda de esta venta > límite` (exactamente igual al límite pasa) → `creditOverLimitPolicy`.
3. **Deuda vencida** si `overdueDebtCents > 0` → `creditOverduePolicy`.
4. Si alguna política es `BLOCK` gana el bloqueo; luego `ALLOW_WITH_PIN`; las de `WARN` solo avisan.

Dónde cae esta revisión respecto a las demás del cobro (líneas sin precio, total en $0.00, stock apartado): §13. Qué aprobación falló cuando hay varias: §14.

La revisión bloquea la fila del cliente, así que **dos cobros en paralelo del mismo cliente no pueden pasar el límite los dos**: el segundo ve la deuda del primero. Con el **crédito compartido** entre clientes vinculados prendido (doc 76 §9.6), la deuda que cuenta es la de todo el grupo y el bloqueo abarca a todos los clientes vinculados.

### 5.1 `WARN`: el cobro pasa con aviso

Respuesta `201` normal más:

```json
{
  "creditWarning": {
    "reason": "OVER_LIMIT",
    "reasons": ["OVER_LIMIT"],
    "limitCents": 3000,
    "openDebtCents": 2000,
    "requestedCents": 1500,
    "overdueDebtCents": 0
  }
}
```

- `reason`: `OVER_LIMIT` o `OVERDUE` (el primero si son los dos; `reasons` trae todos).
- `openDebtCents` es la deuda **antes** de esta venta; `requestedCents` es la deuda que deja esta venta.
- Sin aviso la clave no viene (la respuesta queda igual que antes).

Texto sugerido: «Venta registrada. El cliente superó su límite de crédito ($30.00): debe $35.00».

### 5.2 `ALLOW_WITH_PIN`: autorización de gerente

Sin autorización:

```json
{
  "statusCode": 422,
  "error": "CREDIT_LIMIT_EXCEEDED",
  "reason": "OVER_LIMIT",
  "reasons": ["OVER_LIMIT"],
  "limitCents": 1000,
  "openDebtCents": 0,
  "requestedCents": 2000,
  "overdueDebtCents": 0,
  "availableCents": 1000,
  "pinOverrideAllowed": true
}
```

- Con deuda vencida el código es `CREDIT_OVERDUE` (`reason: "OVERDUE"`).
- Reintentar el mismo cobro con un campo nuevo:

```json
{
  "method": "credit",
  "amountCents": 0,
  "creditApproval": { "approverUserId": "…", "pin": "4321" }
}
```

- Misma forma que `approval` (doc 44). El aprobador necesita **`approve:CreditLimitOverride`** (`validate:PriceOverride` no basta).
- Lista de aprobadores: `GET /pos-settings/approvers?purpose=CREDIT_LIMIT` (misma respuesta que doc 44a).
- El PIN propio (`GET`/`PUT /pos-settings/approval-pin`) ahora también abre con `approve:CreditLimitOverride`.
- `creditApproval` **no** forma parte del `Idempotency-Key`. Se ignora si no hace falta (dentro del límite, `WARN`, `BLOCK`).
- Errores del PIN / aprobador: los de doc 44 (`422 APPROVAL_NOT_ALLOWED`, `APPROVAL_PIN_NOT_SET`, `APPROVAL_PIN_INVALID {remainingAttempts}`, `APPROVAL_PIN_LOCKED {unlockAt}`), con `approvalTarget: "CREDIT_LIMIT"` (§14). En todos no se cobra nada (el borrador sigue en `DRAFT`, sin pago, folio ni auditoría); la única excepción es que un PIN incorrecto **sí suma un intento fallido** al contador del aprobador (al llegar al máximo, `APPROVAL_PIN_LOCKED` bloquea su PIN hasta `unlockAt`).
- Con PIN válido el cobro pasa y queda una auditoría (quién cobró, quién autorizó, límite, deuda, deuda vencida y monto).

Texto sugerido: modal «El cliente supera su límite de crédito (disponible $10.00, esta venta $20.00). Autorizar con PIN de gerente».

### 5.3 `BLOCK`

El mismo `422` (`CREDIT_LIMIT_EXCEEDED` o `CREDIT_OVERDUE`) con `pinOverrideAllowed: false`. No se ofrece PIN; `creditApproval` se ignora. Opciones para el cajero: cobrar más (dejar menos deuda) o cobrar completo.

## 6. Fecha de vencimiento

- Sin fecha en el cobro: `dueDate = fecha de cobro + plazo efectivo` (cliente `creditDays`, si no sucursal `defaultCreditDays`). Antes eran siempre 15 días.
- El cajero **puede** mandar `dueDate` (como hoy) y se respeta. Si su día es posterior al último día del plazo, la respuesta avisa:

```json
{
  "dueDateWarning": {
    "reason": "BEYOND_CREDIT_TERM",
    "creditDays": 10,
    "requestedDueDate": "2027-01-17T00:00:00.000Z",
    "maxDueDate": "2026-12-18T18:00:00.000Z"
  }
}
```

- Un cambio posterior con `PATCH /sales/:id/due-date` no se revisa (sin cambio).

Texto sugerido: «La fecha elegida pasa el plazo de crédito del cliente (10 días)».

## 7. Ventas del bot

- Cuentan en la deuda del cliente (como antes: se guardan como crédito) y **nunca** se bloquean por el límite, la deuda vencida ni `creditEnabled: false`.
- Su vencimiento usa el plazo efectivo del cliente (o el de la sucursal).
- Cuando una venta del bot deja al cliente fuera de su crédito, el personal recibe el aviso `credit.bot_over_limit` en la bandeja (§9.2). La venta del bot **no cambia** (respuesta igual que antes).

## 8. Permisos nuevos

| Permiso | Uso |
|---|---|
| `read:CustomerCredit` | Ver el bloque `credit` sin `read:Sale`; recibir los avisos `credit.overdue` y `credit.bot_over_limit` (§9) |
| `update:CustomerCredit` | Cambiar `creditEnabled`, `creditLimitCents`, `creditDays`, `creditNote` del cliente |
| `approve:CreditLimitOverride` | Autorizar con PIN un cobro sobre el límite o con deuda vencida |

- El **Manager de fábrica** los tiene (sucursales nuevas y `prisma/seed.ts`). Para sucursales existentes, el despliegue corre `scripts/ops/grant-customer-credit-permissions.cjs`. Ningún otro rol los recibe por defecto.
- `approve` ya existía como verbo (doc 70); el editor de roles debe mostrar el sujeto nuevo.

## 9. Avisos y recordatorios (T2)

### 9.1 Aviso diario de deuda vencida al personal: `credit.overdue`

- Una notificación en la bandeja (`GET /notifications`, mismo formato que las demás) **por cliente con deuda vencida y por día** (día local del negocio, zona `America/Mexico_City`). Se genera en cuanto empieza el día (el barrido corre cada pocos minutos); un cliente que sigue debiendo al día siguiente recibe otra.
- «Deuda vencida» es el mismo corte que `GET /sales` y el bloque `credit` (`overdueDebtCents > 0`).
- **Quién la recibe:** los usuarios activos de la sucursal con `read:CustomerCredit` (por defecto, el Manager). Solo en la app (sin correo). Siempre activo: no hay interruptor.
- Elemento de la lista:

```json
{
  "id": "…",
  "type": "credit.overdue",
  "title": "Cliente con deuda vencida",
  "body": "Ana López · Vencido $300.00 · Debe $1,250.00",
  "customerId": "c0a8…",
  "saleId": null,
  "folio": null,
  "requestId": null,
  "backorderId": null,
  "transferId": null,
  "createdAt": "2026-12-10T06:01:00.000Z",
  "readAt": null,
  "subtype": null,
  "cause": null,
  "reason": null,
  "requestOpen": null,
  "level": null
}
```

- **Campo nuevo en todas las notificaciones:** `customerId` (`null` salvo en los avisos de crédito). Al tocar el aviso, abrir la ficha del cliente (`/customers/:customerId`).

### 9.2 Venta del bot fuera del crédito: `credit.bot_over_limit`

- Cuando una venta del bot (siempre confirmada, nunca se bloquea) deja al cliente **sobre su límite**, el cliente **tiene deuda vencida** o **no tiene crédito** (`creditEnabled: false`), el personal recibe **un aviso por venta**.
- Sigue las mismas políticas de la sucursal que el cobro del POS: con `creditOverLimitPolicy: ALLOW` no se avisa por el límite; con `creditOverduePolicy: OFF` no se avisa por la deuda vencida. Con los valores por defecto (sin límite, vencida sin revisar) **no hay avisos**.
- Mismos destinatarios que §9.1. Elemento de la lista: `type: "credit.bot_over_limit"`, `title: "Venta del bot fuera del crédito del cliente"`, `body` como «Ana López · Venta A-2612-000003 · Sobre el límite ($1,000.00), deuda vencida» (o «Cliente sin crédito»), `customerId`, `saleId` y `folio` de la venta. Al tocarlo, abrir la venta.

### 9.3 Recordatorios de deuda al cliente (bot): `customer.credit_reminder`

- **Apagado por defecto** (`creditRemindersEnabled: false`): enviarlos por WhatsApp necesita una plantilla nueva aprobada por Meta, igual que los recordatorios de pago (doc 66). Con el interruptor apagado no se envía ni se registra nada.
- **Uno por cliente**, con **todo lo que debe**. Se dispara por el día de vencimiento de cada venta más cada valor de `creditReminderOffsetsDays` (con `[-3, 0, 7]`: 3 días antes, el día y 7 días después). Ventas que vencen el mismo día comparten recordatorio; si en un mismo día toca a dos vencimientos, va un solo mensaje.
- Cada etapa (vencimiento + días) se envía **una sola vez**. El día del vencimiento solo va el «hoy vence» (no también el «faltan 3 días» atrasado). Una etapa que no se pudo enviar se envía con hasta **2 días** de retraso; después ya no. Nunca se recuerda el mismo día de la venta ni antes (una venta a 1 día no recibe el «faltan 3 días»).
- Encender el interruptor tarde no manda los recordatorios viejos: empieza con la siguiente etapa (o una de hace ≤ 2 días).
- **Clientes sin teléfono:** no se envía; la etapa queda registrada como saltada (no se reintenta) y se cuenta en el registro del barrido. Clientes archivados: no reciben recordatorios.
- Es un elemento del feed del bot (no se ve en el POS). Datos que recibe el bot: cliente (`customerId`, `customerFirstName`, `customerName`), `phoneCountryCode` y `phone`, `conversationRef` (o `null`), `branchName`, `asOf` (día local), `stages` [`{dueDate, offsetDays}`], `sales` [`{saleId, folio, openDebtCents, dueDate, overdue}`], `salesCount`, `totalOpenDebtCents` y `overdueDebtCents`. El bot no puede posponerlo (va por plantilla).
- Para el frontend solo cambian los dos campos de §2.

## 10. Errores

| HTTP | `error` | Cuándo |
|---|---|---|
| 400 | (validación) | Valores fuera de rango en pos-settings (incluidos `creditRemindersEnabled`, `creditReminderOffsetsDays` y las políticas en `null`) o en el cliente |
| 403 | `CUSTOMER_CREDIT_FORBIDDEN` | Campos de crédito sin `update:CustomerCredit` |
| 422 | `CREDIT_DISABLED` | Cliente con `creditEnabled: false` y la venta deja deuda |
| 422 | `CREDIT_LIMIT_EXCEEDED` | Sobre el límite con `ALLOW_WITH_PIN` (sin PIN) o `BLOCK` |
| 422 | `CREDIT_OVERDUE` | Deuda vencida con `ALLOW_WITH_PIN` (sin PIN) o `BLOCK` |
| 422 | `APPROVAL_*` | PIN / aprobador inválido (doc 44). En el cobro traen `approvalTarget` (§14) |
| 409 | `CONCURRENT_UPDATE_CONFLICT` | El cobro (o el borrado del cliente) chocó con otra operación sobre el mismo cliente al mismo tiempo, o el cliente del borrador cambió durante el cobro. No se guardó nada: reintentar con un `Idempotency-Key` nuevo |

## 11. Notas para el frontend

- **Configuración:** en «Configuración del POS», sección «Crédito» con los seis campos de §2 (los dos de recordatorios con la nota de la plantilla de WhatsApp).
- **Bandeja:** los avisos `credit.overdue` (abrir el cliente) y `credit.bot_over_limit` (abrir la venta) usan `customerId` / `saleId`.
- **Ficha del cliente:** sección «Crédito» con los campos de §3 (solo con `update:CustomerCredit`) y las cifras del bloque `credit`. Indicar «(de la sucursal)» cuando `source` es `BRANCH`.
- **Listado de clientes:** una columna «Crédito disponible» con `credit.availableCents` (o «Sin límite»).
- **Cobro:** con cliente elegido y deuda, mostrar el disponible antes de cobrar. Al responder `CREDIT_LIMIT_EXCEEDED` / `CREDIT_OVERDUE` con `pinOverrideAllowed: true`, abrir el modal de PIN (aprobadores con `?purpose=CREDIT_LIMIT`) y reintentar el mismo cuerpo con `creditApproval` y un `Idempotency-Key` nuevo. Con `pinOverrideAllowed: false`, explicar que la sucursal no permite la venta. Mostrar `creditWarning` y `dueDateWarning` como aviso después de cobrar.

## 12. Decisiones por confirmar con el dueño *(agente)*

1. **Por defecto nada cambia:** 15 días, sin límite, `WARN`, deuda vencida sin revisar.
2. **El límite incluye toda la deuda abierta** del cliente en la sucursal (ventas del POS, cotizaciones cobradas y ventas del bot).
3. **Exactamente igual al límite pasa;** un centavo más aplica la política.
4. **`BLOCK` gana** sobre `ALLOW_WITH_PIN` y `WARN` cuando aplican las dos reglas; un solo PIN autoriza ambas.
5. **`source` describe el límite**, no el plazo.
6. **El bloque `credit` requiere `read:Sale` o `read:CustomerCredit`** porque muestra deuda (misma regla que `metrics`).
7. **Mandar un campo de crédito sin permiso es `403`** (no se ignora en silencio), para que el formulario no crea que guardó.
8. **El aviso de vencimiento compara días** (calendario UTC, como el corte de vencidas): elegir el último día del plazo no avisa.
9. **Las ventas del bot nunca se bloquean** (el cliente ya confirmó por WhatsApp); el personal ve el aviso `credit.bot_over_limit` (§9.2), con las mismas políticas que el POS (ALLOW / OFF no avisan) y también cuando el cliente no tiene crédito.
10. **Un aviso de deuda vencida por cliente y día**, siempre activo para quien tenga `read:CustomerCredit` (con 55 clientes en deuda son hasta 55 avisos diarios al Manager; si molesta, se puede agregar un interruptor o un resumen).
11. **Recordatorios: solo la etapa más reciente**, con hasta 2 días de retraso, nunca el día de la venta ni antes; sin teléfono se salta y no se reintenta; clientes archivados no reciben.
12. **El aviso del bot muestra la deuda después de la venta** (`openDebtCents` del aviso incluye esta venta, a diferencia de `creditWarning` del POS, que muestra la deuda previa).

## 13. Orden de las revisiones al cobrar (`POST /sales/drafts/:id/charge`)

Cuando aplican varias revisiones, el cobro responde **la primera** que falla, en este orden fijo (el mismo para cotizaciones convertidas). Ninguna escribe nada: el borrador sigue en `DRAFT`; lo único que persiste es el intento de PIN fallido.

1. **Validación del cuerpo** (`400`) y forma de los pagos; `Idempotency-Key` (`IDEMPOTENCY_KEY_CONFLICT` / `IDEMPOTENCY_KEY_IN_FLIGHT`); caja (`cashSessionId`); borrador (`SALE_NOT_FOUND`, `SALE_ALREADY_CONFIRMED`, `409 CONCURRENT_UPDATE_CONFLICT`); pedido (`DELIVERY_FLAG_CONFLICT`, cotización de envío).
2. **Precios por línea:** `409 PRICE_OUT_OF_DATE` (la primera línea con precio cambiado; gana sobre las líneas sin precio).
3. **Líneas sin precio** (doc 67): `422 UNPRICED_LINE_APPROVAL_NOT_APPLICABLE` → `422 LINE_PRICE_MISSING` → **PIN de cada línea** (`approvalTarget: "LINE"` + `lineId`).
4. Recálculo: `PROMO_CAPACITY_RE_QUOTE`, cotización de envío vencida, `TOTAL_OUT_OF_RANGE`.
5. **Total en $0.00:** `422 ZERO_TOTAL_APPROVAL_REQUIRED` → `422 APPROVAL_REASON_REQUIRED` → **PIN** (`approvalTarget: "ZERO_TOTAL"`).
6. **Pagos** (`400`): `INVALID_CREDIT_CHARGE`, `PAYMENT_AMOUNT_INVALID`, `CHANGE_EXCEEDS_CASH_TENDERED`, `CUSTOMER_REQUIRED_FOR_CREDIT`.
7. **Crédito** (solo si la venta deja deuda, §5): `422 CREDIT_DISABLED` → `422 CREDIT_LIMIT_EXCEEDED` / `CREDIT_OVERDUE` (`BLOCK`, o `ALLOW_WITH_PIN` sin `creditApproval`) → **PIN** (`approvalTarget: "CREDIT_LIMIT"`).
8. **Stock** (doc 70 §8): si el disponible no alcanza y viene `reservedStockApproval` con la sucursal en `ALLOW_WITH_PIN` y las ventas diferidas cubren todo lo que falta → **PIN** (`approvalTarget: "RESERVED_STOCK"`). Si no: `409 STOCK_RESERVED_FOR_DEFERRED_SALE` → `409 STOCK_RESERVED_FOR_BACKORDER` → `409 STOCK_INSUFFICIENT_AT_CONFIRM`.

Respuestas a las dudas concretas:

- `LINE_PRICE_MISSING` va **antes** que `ZERO_TOTAL_APPROVAL_REQUIRED`, y ambos antes que crédito y stock.
- Los `422 CREDIT_*` van **antes** que el `409 STOCK_RESERVED_FOR_DEFERRED_SALE`. Un cobro con los dos problemas responde primero `CREDIT_LIMIT_EXCEEDED`; con `creditApproval` válido, el siguiente intento responde `STOCK_RESERVED_FOR_DEFERRED_SALE`; con las dos aprobaciones, pasa. Se pueden mandar todas las aprobaciones juntas desde el primer reintento: cada una se usa solo cuando su revisión la necesita.
- Total en $0.00 y crédito nunca coinciden (una venta de $0.00 no deja deuda).
- Cada PIN se valida **en su paso**, nunca antes: un PIN de crédito incorrecto no se descubre si el cobro ya falló en `LINE_PRICE_MISSING`, y un PIN de stock apartado no se valida si el disponible alcanza (o si las ventas diferidas no cubren lo que falta).

## 14. ¿Qué aprobación falló? `approvalTarget`

En el cobro, los cuatro errores de aprobador / PIN (`APPROVAL_NOT_ALLOWED`, `APPROVAL_PIN_NOT_SET`, `APPROVAL_PIN_INVALID`, `APPROVAL_PIN_LOCKED`) traen dos claves más en la raíz. Código, HTTP (`422`), `remainingAttempts` y `unlockAt` no cambian.

| `approvalTarget` | Aprobación del cuerpo | Extra |
|---|---|---|
| `ZERO_TOTAL` | `approval` + `reason` (total en $0.00) | — |
| `RESERVED_STOCK` | `reservedStockApproval` (doc 70 §8.2) | — |
| `CREDIT_LIMIT` | `creditApproval` (§5.2) | — |
| `LINE` | una entrada de `unpricedLineApprovals` (doc 67) | `lineId`: la línea (`items[].id`) cuya aprobación se estaba validando. `lineIds`: todas las líneas que usan el mismo aprobador + PIN (se validan una sola vez), así que todas fallan juntas |

```json
{
  "statusCode": 422,
  "error": "APPROVAL_PIN_INVALID",
  "message": "APPROVAL_PIN_INVALID",
  "timestamp": "…",
  "remainingAttempts": 3,
  "approvalTarget": "LINE",
  "lineId": "f6231455-…",
  "lineIds": ["f6231455-…"]
}
```

- `lineId` / `lineIds` solo vienen con `LINE`.
- Fuera del cobro (rutas de precio manual de doc 44, «Regalar» de doc 67) hay una sola aprobación por petición y los errores **no** traen `approvalTarget`.
- `APPROVAL_REASON_REQUIRED` (falta `reason` del total en $0.00) no es un fallo de PIN y no lo trae: solo puede venir del total en $0.00.
