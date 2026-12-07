# 63 · Efectivo del repartidor sin caja (backend, 2026-12-06)

Branch `feat/audit-decisions-r2` (solo local: sin push, sin deploy). Spec S9 de `odd/tasks/audit-decisions-r2.md`:

> «Efectivo del repartidor sin caja: queda «en manos del repartidor» (saldo visible por repartidor) hasta que lo entrega a un cajero con caja abierta → entra a esa caja y al corte.»

Regla del dueño (L4, msg FE 3bb9dc69): **«Dejar cerrar con aviso + el gerente lo ve»**. No se bloquea el cierre de ruta ni de caja con efectivo en manos. Al cerrar, el servidor devuelve cuánto queda por entregar. El gerente ve en todo momento quién tiene efectivo pendiente y cuánto.

**Migración nueva:** `prisma/migrations/20261218000000_driver_cash_custody`. Agrega el tipo de movimiento `DRIVER_HANDOVER` y las tablas `driver_cash_custody` y `driver_cash_handovers`. Todavía no está aplicada en dev. Mientras no se aplique, los endpoints de este documento, el cobro en parada y la lectura de rutas responden 500; la lectura y el cierre de caja siguen funcionando con `pendingDriverCashCents: null` (ver §6 y §9, despliegue).

**Actualización (2026-12-06, verify MEDIUM-1 y decisión del dueño L21):** «El faltante sigue en manos del repartidor». Si el cajero recibe menos de lo esperado, lo que falta **sigue en custodia del repartidor** (§1.4). Las `notes` son obligatorias ante **cualquier** diferencia (§3.5). Campos nuevos: `kind` y `originHandoverId` en cada cobro (§3.1), `shortfallCents` en la entrega (§3.3) y `pendingDriverCashCents` en la caja (§6; `null` = no se sabe).

**Permisos nuevos:** hay que arrancar la API una vez con esta versión, para que se creen las filas de permisos. Después se corre `scripts/ops/grant-audit-r2-permissions.cjs` en las bases existentes (ver §7).

---

## 1 · Cómo funciona

1. **Cobro en parada sin caja.** El repartidor cobra con `POST /delivery-routes/:id/stops/:stopId/payments` sin `cashSessionId`. Cada pago en **efectivo** queda «en manos» de quien cobró, con estado `IN_HANDS`. Se guarda en la misma transacción que el pago.
   - Tarjeta, transferencia, vales y «otro» **nunca** quedan en custodia.
   - Si el cobro se hace **con** `cashSessionId` (el repartidor tiene caja abierta), el dinero entra a esa caja como siempre y **no** queda en custodia.
   - El cobro en parada no acepta pagar de más (`PAYMENT_EXCEEDS_DEBT`), así que no hay cambio que devolver. El monto en custodia es el efectivo que el repartidor se quedó.
   - Reintentar con la misma `Idempotency-Key` no duplica la custodia.
2. **Entrega.** El repartidor entrega **todo** su efectivo pendiente de una vez y declara cuánto contó (`declaredCents`). La entrega queda `PENDING`.
3. **Recepción.** Un cajero con **su propia caja abierta** la recibe y anota cuánto contó (`receivedCents`). En ese momento:
   - la entrega pasa a `RECEIVED`;
   - los cobros de la entrega pasan a `HANDED_OVER`;
   - se registra un movimiento `DRIVER_HANDOVER` (efectivo que entra) por **exactamente lo que contó el cajero** en su caja. Cuenta en el efectivo esperado, en el arqueo y en el corte.
4. **Faltante (dueño, L21: «El faltante sigue en manos del repartidor»).** Si `receivedCents` < `expectedCents`, la diferencia (`shortfallCents` = esperado − recibido) **vuelve a la custodia del repartidor** como cobros nuevos de tipo `SHORTFALL`, en estado `IN_HANDS`:
   - lo recibido cubre los cobros más antiguos primero; cada cobro que queda total o parcialmente sin cubrir deja **un** cobro `SHORTFALL` por lo que falta, con la misma ruta, parada y venta, y la fecha `collectedAt` original;
   - cada `SHORTFALL` apunta a la entrega que lo dejó (`originHandoverId`);
   - se ve en `GET /driver-cash/me`, en la lista del gerente (`GET /driver-cash/custody`) y en `pendingCashCents` de la ruta, igual que cualquier efectivo en manos;
   - sale de la custodia solo cuando el repartidor lo entrega en una entrega posterior y un cajero lo recibe (todavía no hay ajuste manual del gerente, §8);
   - siempre se cumple: recibido + Σ faltantes de esa entrega = esperado.
5. **Sobrante.** Si `receivedCents` > `expectedCents`, entra **todo lo recibido** a la caja (el movimiento es por `receivedCents`) y la custodia queda en 0. Requiere `notes`. `expectedDifferenceCents` muestra el sobrante.
6. **Declarar 0 / recibir 0.** Está permitido: sirve para dejar constancia de que el repartidor llegó sin el efectivo, o para «devolver» una entrega mal declarada. Requiere `notes`. Queda la entrega `RECEIVED` con `receivedCents: 0`, **no** se registra movimiento de caja y **todo** el monto vuelve a custodia como `SHORTFALL`. Nunca limpia la custodia en silencio.

Por qué «todo de una vez»: cada entrega queda ligada a los cobros exactos que la forman (parada, venta y pago). Así el gerente puede comparar lo que había en custodia, lo que declaró el repartidor y lo que contó el cajero.

### Reembolsos y cancelaciones

Si se cancela o reembolsa una venta que cobró el repartidor, **la custodia no baja**. El repartidor sigue teniendo los billetes y debe entregarlos completos. El reembolso al cliente es una obligación aparte: se paga desde una caja (`POST /sales/refunds/:id/settlements` con `cashSessionId`), como cualquier reembolso.

El cobro queda **marcado** para que el gerente lo revise:

- en `GET /driver-cash/me`, cada cobro trae `saleStatus`, `refundedCents` y `flagged: true`;
- en `GET /driver-cash/custody`, `flaggedEntries` cuenta cuántos cobros marcados tiene el repartidor.

## 2 · Permisos

| Código | Texto en el registro | Para qué |
| --- | --- | --- |
| `create:DriverCashHandover` | Entregar mi efectivo de ruta y ver mi saldo en manos | `GET /driver-cash/me`, `POST /driver-cash/handovers` |
| `update:DriverCashHandover` | Recibir efectivo de repartidores en mi caja abierta | `GET /driver-cash/handovers`, `POST /driver-cash/handovers/:id/receive` |
| `read:DriverCashCustody` | Ver quién tiene efectivo de ruta pendiente de entregar | `GET /driver-cash/custody` |

Roles de fábrica (se pueden editar en Admin → Roles):

| Rol | Permisos nuevos |
| --- | --- |
| Repartidor | `create:DriverCashHandover` |
| Cajero | `update:DriverCashHandover` |
| Gerente | los tres (regla de rango: tiene todo lo que tienen el Repartidor y el Cajero) |
| Vendedor | ninguno |

## 3 · Endpoints

Todos usan la sucursal del JWT. El usuario que actúa es siempre el del JWT: nunca va en el cuerpo ni en la URL. Los montos van en centavos (enteros) y las fechas en ISO 8601.

### 3.1 · `GET /driver-cash/me` — mi saldo en manos

Permiso `create:DriverCashHandover`.

```json
{
  "driverUserId": "6f1c…",
  "pendingCents": 35000,
  "availableCents": 0,
  "inPendingHandoverCents": 35000,
  "since": "2026-12-06T15:02:11.000Z",
  "entries": [
    {
      "id": "c1…",
      "routeId": "r1…",
      "stopId": "s1…",
      "saleId": "v1…",
      "saleFolio": "A-202612-000031",
      "kind": "COLLECTION",
      "salePaymentId": "p1…",
      "originHandoverId": null,
      "amountCents": 20000,
      "collectedAt": "2026-12-06T15:02:11.000Z",
      "handoverId": "h1…",
      "saleStatus": "CONFIRMED",
      "refundedCents": 0,
      "flagged": false
    }
  ],
  "pendingHandovers": [ { "…": "mismo formato que §3.3" } ]
}
```

- `pendingCents`: todo lo que sigue en manos (`IN_HANDS`).
- `availableCents`: lo que todavía no está en ninguna entrega. Es lo que tomaría una entrega nueva.
- `inPendingHandoverCents`: lo que ya está en una entrega `PENDING`, esperando a un cajero.
- `since`: el cobro pendiente más antiguo; `null` si no hay nada pendiente.
- `entries[].kind`: `COLLECTION` (un pago en efectivo cobrado en parada) o `SHORTFALL` (lo que un cajero no recibió de una entrega anterior, §1.4). Un `SHORTFALL` trae `salePaymentId: null` y `originHandoverId` con el id de esa entrega; un `COLLECTION` trae `originHandoverId: null`.

### 3.2 · `POST /driver-cash/handovers` — entregar mi efectivo

Permiso `create:DriverCashHandover`. Header **`Idempotency-Key`** obligatorio (1 a 200 caracteres).

```json
{ "declaredCents": 34500, "notes": "Faltaron 5 pesos de cambio" }
```

- `declaredCents`: entero ≥ 0, lo que contó el repartidor.
- `notes`: opcional, hasta 2000 caracteres.

Toma **todos** los cobros en manos que todavía no están en otra entrega. Responde **201** con la entrega (§3.3) en `PENDING`. Si el repartidor cobra otra parada después, ese cobro queda para la siguiente entrega.

### 3.3 · Formato de una entrega

```json
{
  "id": "h1…",
  "status": "PENDING",
  "driver": { "id": "6f1c…", "name": "Rafa Repartidor" },
  "expectedCents": 35000,
  "declaredCents": 34500,
  "receivedCents": null,
  "differenceCents": null,
  "expectedDifferenceCents": null,
  "shortfallCents": null,
  "entryCount": 2,
  "cashSessionId": null,
  "receivedBy": null,
  "notes": "Faltaron 5 pesos de cambio",
  "receiptNotes": null,
  "createdAt": "2026-12-06T18:00:00.000Z",
  "receivedAt": null
}
```

- `expectedCents`: la suma de los cobros que tomó la entrega (lo que dice el sistema).
- `declaredCents`: lo que declaró el repartidor.
- `receivedCents`: lo que contó el cajero (`null` mientras está `PENDING`).
- `differenceCents` = recibido − declarado. `expectedDifferenceCents` = recibido − esperado. Negativo = faltante, positivo = sobrante. Ambos son `null` mientras está `PENDING`.
- `shortfallCents` = máx(esperado − recibido, 0): lo que quedó en manos del repartidor como `SHORTFALL` (§1.4). `0` si se recibió completo o de más; `null` mientras está `PENDING`.
- `entryCount`: los cobros que tomó la entrega (incluye `SHORTFALL` de entregas anteriores).

### 3.4 · `GET /driver-cash/handovers?status=PENDING` — entregas por recibir

Permiso `update:DriverCashHandover`. `status` puede ser `PENDING` (por defecto, las más antiguas primero) o `RECEIVED` (las más recientes primero). Devuelve hasta 200 entregas de la sucursal:

```json
{ "items": [ { "…": "formato §3.3" } ] }
```

### 3.5 · `POST /driver-cash/handovers/:id/receive` — recibir en mi caja

Permiso `update:DriverCashHandover`. Header **`Idempotency-Key`** obligatorio.

```json
{
  "cashSessionId": "9b0e…",
  "receivedCents": 34500,
  "notes": "Conté 345 pesos"
}
```

- `cashSessionId`: la caja **abierta del propio cajero**.
- `receivedCents`: entero ≥ 0. Con `0` no se registra movimiento y todo vuelve a custodia (§1.6).
- `notes`: **obligatorio ante cualquier diferencia**: cuando `receivedCents` ≠ `declaredCents` **o** `receivedCents` ≠ `expectedCents`. Ejemplo: el repartidor declara 345 y el cajero cuenta 345, pero se esperaban 350 → hacen falta `notes`, y los 5 pesos siguen en manos del repartidor.
- Lo que falta contra `expectedCents` se queda en custodia (§1.4); lo que sobra entra a la caja (§1.5).

Responde **200** con la entrega en `RECEIVED`, con `cashSessionId` y `receivedBy` (`{ id, name }`). En esa caja aparece un movimiento con `kind: "DRIVER_HANDOVER"`, `method: "CASH"`, `sourceType: "DRIVER_HANDOVER"` y `sourceId` igual al id de la entrega.

Si la misma `Idempotency-Key` se manda otra vez con el mismo cuerpo, devuelve la misma respuesta y no registra un segundo movimiento. Si dos cajeros reciben la misma entrega al mismo tiempo, solo uno la registra; el otro recibe 409 `DRIVER_CASH_HANDOVER_ALREADY_RECEIVED`.

### 3.6 · `GET /driver-cash/custody` — quién tiene efectivo pendiente (gerente)

Permiso `read:DriverCashCustody`. Ordenado por monto, de mayor a menor:

```json
{
  "totalPendingCents": 41000,
  "items": [
    {
      "driver": { "id": "6f1c…", "name": "Rafa Repartidor" },
      "pendingCents": 36000,
      "inPendingHandoverCents": 0,
      "entryCount": 3,
      "since": "2026-12-06T15:02:11.000Z",
      "flaggedEntries": 0,
      "routes": [
        { "routeId": "r1…", "pendingCents": 35000, "entryCount": 2, "since": "2026-12-06T15:02:11.000Z" },
        { "routeId": "r2…", "pendingCents": 1000, "entryCount": 1, "since": "2026-12-06T16:40:00.000Z" }
      ]
    }
  ]
}
```

Sin efectivo pendiente: `{ "totalPendingCents": 0, "items": [] }`.

## 4 · Errores

| HTTP | `error` / `code` | Cuándo |
| --- | --- | --- |
| 400 | `INVALID_IDEMPOTENCY_KEY` | Falta el header `Idempotency-Key`, viene vacío o tiene más de 200 caracteres (mismo código que los comandos de caja; el servicio usa el mismo código si la key llega vacía por otra vía) |
| 400 | (validación) | `declaredCents` o `receivedCents` no son enteros ≥ 0; `cashSessionId` o `:id` no es UUID |
| 403 | — | Falta el permiso del endpoint |
| 404 | `DRIVER_CASH_HANDOVER_NOT_FOUND` | La entrega no existe en esta sucursal |
| 409 | `DRIVER_CASH_HANDOVER_ALREADY_RECEIVED` | La entrega ya fue recibida (otro cajero o doble envío con otra key) |
| 409 | `IDEMPOTENCY_KEY_CONFLICT` | Se usó la misma `Idempotency-Key` con otro cuerpo |
| 422 | `DRIVER_CASH_NOTHING_TO_HAND_OVER` | El repartidor no tiene efectivo en manos fuera de otra entrega |
| 422 | `DRIVER_CASH_SELF_RECEIPT` | El cajero intenta recibir su propia entrega |
| 422 | `DRIVER_CASH_RECEIPT_NOTES_REQUIRED` | Recibido ≠ declarado **o** recibido ≠ esperado, y no hay `notes` (trae `expectedCents`, `declaredCents` y `receivedCents` en `details`). No se escribe nada |
| 422 | `CASH_SESSION_NOT_FOUND` | La caja no existe en esta sucursal |
| 422 | `CASH_SESSION_NOT_OWNED` | La caja no es del cajero que recibe |
| 422 | `CASH_SESSION_NOT_WRITABLE` | La caja ya no está abierta (en arqueo, enviada o cerrada) |

## 5 · Rutas: aviso al cerrar (L4)

Todas las respuestas de ruta traen un campo nuevo, **`pendingCashCents`**: el efectivo cobrado en esa ruta que todavía no recibió un cajero (0 si no hay).

- `GET /delivery-routes/:id` y `GET /delivery-routes` (cada ruta).
- La respuesta del check-in o de omitir la **última** parada, que es la que completa la ruta (`status: "COMPLETED"`). Úsenla para el aviso «queda por entregar $X».
- También las respuestas de iniciar, cancelar, editar, agregar o reordenar paradas.

**Nunca se bloquea** completar o cancelar la ruta por tener efectivo en manos. El resto de la respuesta de ruta no cambia.

El cobro en parada (`POST /delivery-routes/:id/stops/:stopId/payments`) responde igual que antes.

## 6 · Caja y corte

- `DRIVER_HANDOVER` es un movimiento de efectivo que entra. Suma al efectivo esperado de la caja que recibe, al arqueo y al corte. En `GET /cash-sessions/:id` aparece en `movements` con `saleId: null`.
- **Cerrar la caja nunca se bloquea** porque un repartidor tenga efectivo pendiente.
- **Aviso al cerrar el día (verify LOW-4).** Campo nuevo **`pendingDriverCashCents`**: el total de efectivo en manos de **todos** los repartidores de la sucursal (`IN_HANDS`, incluye faltantes), en centavos, 0 si no hay. Es solo informativo:
  - `GET /cash-sessions/:id` lo trae en la raíz de la respuesta (junto a `session`, `movements`, …). Úsenlo en la pantalla de cierre para avisar «quedan $X en manos de repartidores; el gerente lo ve en la lista de custodia».
  - La respuesta del cierre (`CLOSE`) lo trae en la raíz (junto a `id`, `folio`, `snapshot`), con el valor al momento de cerrar. Un reintento con la misma `Idempotency-Key` devuelve la respuesta guardada del cierre, con **el valor de ese momento** (no el total actual). Para el total actual, vuelvan a leer `GET /cash-sessions/:id`.
  - **`null` = «no se sabe»** (review R4-001). Si el servidor no puede calcular el total (por ejemplo, falla la consulta de custodia), el campo llega `null` y la lectura o el cierre **siguen funcionando igual**: nunca responden 500 ni se bloquean por este dato. Con `null`, no muestren «$0»; muestren algo como «no se pudo consultar el efectivo de repartidores; revisen la lista de custodia». El cierre guarda ese `null` y un reintento lo devuelve igual.
  - **Lo ve también un cajero sin permisos de gerente** en su propia caja (review R1-001, a propósito: el dueño quiere el aviso al cerrar). Es **un solo número agregado** de la sucursal: no dice qué repartidor tiene el dinero ni cuánto cada uno. El detalle por repartidor sigue solo en `GET /driver-cash/custody` (`read:DriverCashCustody`).
  - **No** forma parte del `snapshot` del corte (no es dinero de esa caja) ni del PDF.
- El corte (`snapshot` de `CashClosing`) trae una lista nueva, `driverHandovers`:

```json
"driverHandovers": [
  {
    "movementId": "m1…",
    "handoverId": "h1…",
    "driverUserId": "6f1c…",
    "driverName": "Rafa Repartidor",
    "receivedByUserId": "c9…",
    "receivedByName": "Carla Cajera",
    "expectedCents": 35000,
    "declaredCents": 34500,
    "receivedCents": 34500,
    "occurredAt": "2026-12-06T18:10:00.000Z"
  }
]
```

  Los cortes cerrados antes de este cambio no traen la clave. Tómenla como «sin datos», no como lista vacía.
- El PDF del corte imprime la sección **«Efectivo entregado por repartidores»** (repartidor, hora, quién recibió, en custodia, declarado, recibido). Solo aparece cuando la caja recibió al menos una entrega.

## 7 · Bases existentes

`scripts/ops/grant-audit-r2-permissions.cjs` ahora también agrega:

- `create:DriverCashHandover` al Repartidor;
- `update:DriverCashHandover` al Cajero;
- los tres permisos al Gerente.

Si un rol personalizado tenía todos los permisos anteriores del Repartidor o del Cajero, también recibe el permiso nuevo de ese rol, para conservar el rango. Primero se corre sin `--apply`: solo muestra el plan.

## 8 · Lo que no hace (todavía)

- El repartidor no puede **cancelar** una entrega `PENDING`. Si se equivocó al declarar, el cajero anota lo que contó y explica la diferencia en `notes`; si no recibió nada, registra `0` con `notes` y todo vuelve a custodia (§1.6).
- El gerente todavía no puede **ajustar** (perdonar o descontar) un faltante. Un `SHORTFALL` sale de la custodia solo con una entrega posterior.
- La entrega no se dirige a un cajero en particular. Cualquier cajero con `update:DriverCashHandover` y caja abierta puede recibirla.
- Un reembolso de una venta cobrada por el repartidor no baja su custodia; solo la marca (§1).

## 9 · Despliegue

- La migración `20261218000000_driver_cash_custody` **sale con este release** y se aplica antes de arrancar la API nueva (`prisma migrate deploy`). Sin la migración, el cobro en parada, todas las respuestas de ruta (`pendingCashCents`) y los endpoints `/driver-cash/*` responden 500 (review R4-001). La lectura y el cierre de caja **no** dependen de ella: `pendingDriverCashCents` llega `null` y la caja cierra igual (§6).
- La migración se editó antes de aplicarse en dev o prod (faltantes `SHORTFALL`, índice de entregas recibidas, `lock_timeout`; el CHECK de `cash_movements` volvió a un `ADD CONSTRAINT` simple, con el mismo resultado final). Quien la haya aplicado localmente con una versión anterior debe revertirla y aplicarla de nuevo; `migrate deploy` no vuelve a correr una migración ya registrada.
- **Bloqueo (review R3-002):** recrear el CHECK toma un bloqueo exclusivo sobre `cash_movements` que dura hasta que termina la migración (Prisma la corre en una sola transacción). Mientras tanto, los cobros de caja esperan. Es corto, pero conviene desplegar en un momento tranquilo. La única protección es `SET LOCAL lock_timeout = '5s'`: si una transacción larga tiene tomada `cash_movements`, la migración falla rápido en vez de quedarse esperando (y de dejar en cola los cobros nuevos).
- **Si la migración falla (review R4-002)**, por ejemplo por el `lock_timeout`, la transacción se revierte y no se aplica nada, pero Prisma la deja registrada como **fallida** y los siguientes `prisma migrate deploy` se niegan a correr (error P3009). Antes de reintentar, un operador la marca como revertida y vuelve a desplegar:

  ```bash
  npx prisma migrate resolve --rolled-back 20261218000000_driver_cash_custody
  npx prisma migrate deploy
  ```
- Las llaves a `users` (repartidor y cajero que recibió) son `RESTRICT` a propósito (review R3-002): la custodia de dinero debe conservar quién lo tuvo y quién lo recibió. Un usuario con custodia o entregas no se puede borrar físicamente; se desactiva. Ningún flujo de la API borra usuarios; solo el script de ops `scripts/ops/purge-audit-test-data.cjs` (solo dev, ya corrido) lo hace.
