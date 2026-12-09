# 72 — Crédito por cliente: límite, plazo y revisión al cobrar

**Estado:** backend T1 implementado en la rama `feat/customer-credit` (sin commit, sin merge). T1: valores por sucursal, crédito propio del cliente, bloque `credit` en las lecturas del cliente, revisión de crédito al cobrar (aviso, PIN de gerente o bloqueo), fecha de vencimiento con el plazo efectivo, ventas del bot y permisos. Migración: `20261225000000_customer_credit_storage`. **En desarrollo (T2):** avisos diarios de deuda vencida para el personal y recordatorios al cliente (§9).
**Por qué:** CEDIS vende a crédito a 15 días y cada cliente tiene un crédito asignado (en Pulpos: $299k por cobrar, 55 clientes con deuda).
**Criterio del dueño:** configurable y flexible. Con los valores por defecto **nada cambia** hasta que la sucursal lo configure.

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

Se agregaron cuatro campos a la configuración del POS que ya existe:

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
  "updatedAt": null
}
```

| Campo | Valores | Por defecto |
|---|---|---|
| `defaultCreditDays` | entero 1–365 | `15` |
| `defaultCreditLimitCents` | entero ≥ 0, o `null` (sin límite) | `null` |
| `creditOverLimitPolicy` | `ALLOW` · `WARN` · `ALLOW_WITH_PIN` · `BLOCK` | `WARN` |
| `creditOverduePolicy` | `OFF` · `WARN` · `ALLOW_WITH_PIN` · `BLOCK` | `OFF` |

- **PUT:** los cuatro son **opcionales**: si no vienen, se conserva lo guardado (`manualPriceManagerApprovalPercent` sigue siendo obligatorio, como antes). `defaultCreditLimitCents: null` quita el límite. Un valor fuera de rango responde `400` (`defaultCreditDays: null` también es `400`: el plazo siempre existe).
- Qué hace cada política cuando el cobro pasa el límite (`creditOverLimitPolicy`) o el cliente ya tiene deuda vencida (`creditOverduePolicy`):
  - `ALLOW` / `OFF`: nada.
  - `WARN`: el cobro pasa y la respuesta trae `creditWarning` (§5.1).
  - `ALLOW_WITH_PIN`: `422` y se puede reintentar con PIN de gerente (§5.2).
  - `BLOCK`: `422` sin opción de PIN (§5.3).

Textos sugeridos: «Plazo de crédito (días)», «Límite de crédito por defecto (vacío = sin límite)», «Si se pasa del límite: permitir / avisar / pedir PIN de gerente / bloquear», «Si tiene deuda vencida: no revisar / avisar / pedir PIN / bloquear».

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

La revisión bloquea la fila del cliente, así que **dos cobros en paralelo del mismo cliente no pueden pasar el límite los dos**: el segundo ve la deuda del primero.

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
- Errores del PIN / aprobador: los de doc 44 (`422 APPROVAL_NOT_ALLOWED`, `APPROVAL_PIN_NOT_SET`, `APPROVAL_PIN_INVALID {remainingAttempts}`, `APPROVAL_PIN_LOCKED {unlockAt}`). En todos no cambia nada (el borrador sigue en `DRAFT`).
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
- El aviso al personal en la bandeja cuando una venta del bot deja al cliente sobre el límite queda **en desarrollo** (§9).

## 8. Permisos nuevos

| Permiso | Uso |
|---|---|
| `read:CustomerCredit` | Ver el bloque `credit` sin `read:Sale`; en T2, recibir los avisos de deuda vencida |
| `update:CustomerCredit` | Cambiar `creditEnabled`, `creditLimitCents`, `creditDays`, `creditNote` del cliente |
| `approve:CreditLimitOverride` | Autorizar con PIN un cobro sobre el límite o con deuda vencida |

- El **Manager de fábrica** los tiene (sucursales nuevas y `prisma/seed.ts`). Para sucursales existentes, el despliegue corre `scripts/ops/grant-customer-credit-permissions.cjs`. Ningún otro rol los recibe por defecto.
- `approve` ya existía como verbo (doc 70); el editor de roles debe mostrar el sujeto nuevo.

## 9. En desarrollo (T2)

- **Avisos de deuda vencida al personal:** una notificación diaria `credit.overdue` por cliente con deuda vencida (una por cliente y día) para quien tenga `read:CustomerCredit`.
- **Recordatorios al cliente:** un recordatorio por cliente con todo lo que debe, en días relativos al vencimiento (`creditReminderOffsetsDays`, por defecto `[-3, 0, 7]`), con el interruptor `creditRemindersEnabled` **apagado por defecto** (enviar por WhatsApp necesita una plantilla nueva de Meta, igual que los recordatorios de pago).
- **Aviso en la bandeja** cuando una venta del bot deja al cliente sobre su límite.

Los nombres de campos de este apartado pueden cambiar; no implementar todavía.

## 10. Errores

| HTTP | `error` | Cuándo |
|---|---|---|
| 400 | (validación) | Valores fuera de rango en pos-settings o en el cliente |
| 403 | `CUSTOMER_CREDIT_FORBIDDEN` | Campos de crédito sin `update:CustomerCredit` |
| 422 | `CREDIT_DISABLED` | Cliente con `creditEnabled: false` y la venta deja deuda |
| 422 | `CREDIT_LIMIT_EXCEEDED` | Sobre el límite con `ALLOW_WITH_PIN` (sin PIN) o `BLOCK` |
| 422 | `CREDIT_OVERDUE` | Deuda vencida con `ALLOW_WITH_PIN` (sin PIN) o `BLOCK` |
| 422 | `APPROVAL_*` | PIN / aprobador inválido (doc 44) |

## 11. Notas para el frontend

- **Configuración:** en «Configuración del POS», sección «Crédito» con los cuatro campos de §2.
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
9. **Las ventas del bot nunca se bloquean** (el cliente ya confirmó por WhatsApp); el personal verá el aviso en T2.
