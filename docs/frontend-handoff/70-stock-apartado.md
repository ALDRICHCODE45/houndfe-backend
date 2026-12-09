# 70 — Stock apartado: físico / apartado / disponible

**Estado:** backend T1 + T2 implementados en la rama `feat/reserved-stock` (sin merge). T1: movimientos de apartado, configuración por sucursal, el cobro que aparta, la conversión al entregar, la liberación al cancelar y los campos de lectura. T2 (§8): error y aviso específicos de «apartado por venta diferida», venta de stock apartado con PIN de gerente (`ALLOW_WITH_PIN`), «falta stock» en la venta afectada, re-apartado al entregar y `POST /sales/:id/stock/re-reserve`, y entrega en mostrador de los pedidos «recoger en tienda» del bot. Migración T2: `20261223000200_reserved_stock_shortage`.
**Por qué:** CEDIS vende a crédito y entrega después. El dueño quiere que una venta diferida activa nunca se quede sin su producto, y ver el apartado como en Pulpos: «810 (20 apartados)».
**Criterio del dueño:** configurable por sucursal. Por defecto nada cambia.

## 1. Conceptos

Tres cifras por producto (y por variante):

| Cifra | Campo | Qué es |
|---|---|---|
| **Físico** | `stockOnHand` | Lo que hay en el almacén. |
| **Apartado** | `reserved.total` | Lo comprometido por ventas diferidas activas (`reserved.deferredSales`) y por pedidos por reposición apartados (`reserved.backorders`, ya existía). |
| **Disponible** | `availableToSell` / `quantity` | Físico − apartado. **Es lo único que se puede vender.** |

- `stockOnHand = availableToSell + reserved.total`.
- `quantity` sigue siendo el disponible, igual que hoy. La búsqueda del POS, el catálogo, el bot y las alertas de stock bajo siguen leyendo `quantity`: no cambian.
- **Venta diferida:** una venta que se cobra hoy y se entrega después (`deliveryStatus: PENDING`). Son las de «Pasar a pedido» (recoger en tienda, ruta propia, paquetería), las del flag heredado `delivery: true` y todas las del bot.
- Una venta que se entrega en el acto (venta de mostrador, `DELIVERED`) **siempre** descuenta al cobrar, en cualquier modo.

## 2. Configuración por sucursal: «cuándo descuenta»

Se agregaron dos campos a la configuración del POS que ya existe:

| Método | Ruta | Permiso |
|---|---|---|
| GET | `/tenants/:tenantId/pos-settings` | `read:PosSettings` |
| PUT | `/tenants/:tenantId/pos-settings` | `update:PosSettings` |

```json
{
  "manualPriceManagerApprovalPercent": null,
  "stockDeductionMode": "AT_SALE",
  "reservedStockPolicy": "BLOCK",
  "updatedAt": null
}
```

- `stockDeductionMode`:
  - `AT_SALE` (por defecto): hoy. El cobro descuenta (`SALE`) aunque la entrega sea después.
  - `AT_DELIVERY`: el cobro de una venta diferida **aparta** (`SALE_RESERVE`); la entrega convierte el apartado en venta (§4); la cancelación lo libera (§5).
- `reservedStockPolicy`: `BLOCK` (por defecto) o `ALLOW_WITH_PIN`. Con `BLOCK` nadie puede vender lo apartado por ventas diferidas; con `ALLOW_WITH_PIN` un gerente puede autorizarlo con su PIN (§8.2).
- **PUT:** `manualPriceManagerApprovalPercent` sigue siendo obligatorio (reemplazo completo, como antes). Los dos campos nuevos son **opcionales**: si no vienen, se conserva el valor guardado. Un valor fuera de la lista responde `400`.
- Sin fila guardada, el GET devuelve los valores por defecto (`AT_SALE`, `BLOCK`).

Textos sugeridos: «Descontar stock: al cobrar / al entregar». «Vender stock apartado: bloquear / permitir con PIN de gerente».

## 3. La venta: `stockMode`

- El modo se **captura en la venta al cobrar** (`stockMode`). Cambiar la configuración después no altera las ventas abiertas: una venta apartada se convierte al entregarla aunque la sucursal vuelva a `AT_SALE`, y una venta que ya descontó no se aparta aunque la sucursal pase a `AT_DELIVERY`.
- `stockMode` guarda lo que el cobro **hizo**:
  - `AT_DELIVERY`: el cobro apartó (sucursal en `AT_DELIVERY` y venta diferida).
  - `AT_SALE`: el cobro descontó. Es el valor de todas las ventas anteriores, de los borradores y de las ventas de mostrador.
  - Una venta diferida cuyos productos no controlan stock queda `AT_SALE` (no había nada que apartar).

`GET /sales/:id` suma:

```json
{
  "stockMode": "AT_DELIVERY",
  "items": [
    { "productName": "Croquetas 20 kg", "quantity": 3, "reservedQuantity": 3 }
  ]
}
```

- `items[].reservedQuantity`: unidades de esa línea que la venta tiene apartadas. Es `0` cuando ya se entregó o se canceló, y en toda venta `AT_SALE`.
- Si dos líneas son del mismo producto (o la misma variante), el apartado se reparte en el orden de las líneas.

Textos sugeridos: «Apartado: 3» en la línea; en la cabecera, «Descuenta al entregar» cuando `stockMode` es `AT_DELIVERY`.

## 4. Entrega: el apartado se vuelve venta

En una venta `AT_DELIVERY`, cualquiera de estos tres puntos convierte el apartado en venta. El frontend no hace nada extra; los endpoints son los de siempre:

| Punto | Endpoint / origen |
|---|---|
| Entrega en mostrador (recoger en tienda) | `POST /sales/:id/handover` |
| Envío por paquetería (`SHIPPED`) | rastreo de la guía (webhook / sondeo) y el despacho del bot |
| Check-in de ruta propia | `POST /delivery-routes/:id/stops/:stopId/check-in` |

- En el kardex aparecen, para los mismos lotes/variantes que se apartaron, un `SALE_RELEASE` (+) y un `SALE` (−). El disponible no cambia; el físico baja.
- Es idempotente: repetir la entrega no descuenta dos veces.
- Si una guía se cancela después de `SHIPPED` (la venta vuelve a `PENDING`), el stock **no** se vuelve a apartar: ya salió.

## 5. Cancelación: el apartado se libera

- Cancelar una venta apartada escribe `SALE_RELEASE` (+): las unidades vuelven al disponible.
- Acto seguido corre el asignador de pedidos por reposición: si hay un pedido esperando ese producto, se le aparta (como al recibir mercancía).
- El vencimiento del apartado «pago en tienda» del bot cancela la venta, así que también libera.
- Una venta entregada no se puede cancelar (regla existente, `409 SALE_DELIVERED_CANNOT_CANCEL`).

## 6. Lecturas de producto e inventario

Campos nuevos (aditivos) en `GET /products`, `GET /products/:id`, `GET /products/:id/variants` y el bloque `stock` del catálogo del POS (`GET /sales/pos-catalog[/:id]`):

```json
{
  "quantity": 790,
  "availableToSell": 790,
  "stockOnHand": 810,
  "reservedForBackorders": 5,
  "reserved": { "total": 20, "backorders": 5, "deferredSales": 15 }
}
```

- `reservedForBackorders` sigue igual (solo pedidos por reposición). `stockOnHand` ahora incluye también lo apartado por ventas diferidas.
- En un producto con variantes, el nivel producto suma sus variantes y cada variante trae sus propias cifras.

`GET /inventory/products/:productId/stock` suma `stockOnHand` y `reserved` en `product` y en cada elemento de `variants`:

```json
{
  "product": {
    "quantity": 790,
    "sellable": 790,
    "stockOnHand": 810,
    "reserved": { "total": 20, "backorders": 5, "deferredSales": 15 }
  },
  "variants": [
    { "id": "…", "label": "Chica", "quantity": 3, "version": 1, "stockOnHand": 5, "reserved": { "total": 2, "backorders": 0, "deferredSales": 2 } }
  ]
}
```

Texto sugerido: «810 · 20 apartados» con el desglose «15 en ventas por entregar · 5 en pedidos por reposición».

### Conteo físico

- El ajuste de inventario sigue recibiendo un `delta` sobre el disponible (`quantity`). **El delta de un conteo físico se calcula contra el físico**: `delta = contado − stockOnHand`.
  - Ejemplo: físico 810 (790 disponibles + 20 apartados), se cuentan 805 → `delta = −5`, el disponible queda en 785.
  - Si se calcula contra `quantity` (790 → 805 = +15) se estaría sumando stock que no existe.
- El desglose es por producto y por variante. Los lotes no traen desglose: en un producto con lotes, contar a nivel producto o restar lo apartado antes de repartir por lote.

## 7. Kardex

Dos tipos nuevos en `GET /inventory/movements` (grupo `SALE`, con `saleId` y `saleFolio` como cualquier movimiento de venta):

| `type` | Etiqueta sugerida | Signo |
|---|---|---|
| `SALE_RESERVE` | «Apartado por venta» | − (sale del disponible) |
| `SALE_RELEASE` | «Liberación de apartado» | + (vuelve al disponible: entrega o cancelación) |

Secuencias típicas de una venta `AT_DELIVERY`:

- Entregada: `SALE_RESERVE −3` → `SALE_RELEASE +3` → `SALE −3`.
- Cancelada: `SALE_RESERVE −3` → `SALE_RELEASE +3`.

## 8. Venta de stock apartado y «falta stock» (T2)

### 8.1 Error al cobrar y aviso al agregar

Cuando lo que falta para cobrar una línea lo tienen apartado **ventas diferidas** (`disponible + apartado por ventas diferidas ≥ pedido`), el cobro de mostrador (`POST /sales/drafts/:id/charge`) responde:

```json
{
  "statusCode": 409,
  "error": "STOCK_RESERVED_FOR_DEFERRED_SALE",
  "message": "STOCK_RESERVED_FOR_DEFERRED_SALE",
  "timestamp": "…",
  "available": 2,
  "reservedForDeferredSales": 8,
  "pinOverrideAllowed": false
}
```

- `available`: lo que se puede vender ahora. `reservedForDeferredSales`: lo que apartan ventas diferidas para esa línea (producto, o variante).
- `pinOverrideAllowed`: `true` cuando la sucursal está en `ALLOW_WITH_PIN`; entonces se puede reenviar el cobro con la autorización (§8.2). Con `false` (política `BLOCK`) no hay forma de venderlo.
- Se evalúa la **primera** línea que no alcanza, igual que `STOCK_RESERVED_FOR_BACKORDER`. Precedencia: primero ventas diferidas, luego pedidos por reposición (`STOCK_RESERVED_FOR_BACKORDER`, sin cambios), luego `STOCK_INSUFFICIENT_AT_CONFIRM`. Si ninguno de los dos apartados **por sí solo** cubre la línea, la respuesta es la de pedidos por reposición si estos la cubren, o `STOCK_INSUFFICIENT_AT_CONFIRM`.

Aviso al agregar (`POST /sales/drafts/:id/items`, `PATCH /sales/drafts/:id/items/:itemId`): antes una cantidad mayor al disponible por culpa de un apartado de venta diferida se rechazaba; ahora **se agrega** con el aviso no bloqueante en la línea tocada:

```json
"stockWarning": {
  "code": "STOCK_RESERVED_FOR_DEFERRED_SALE",
  "available": 2,
  "reservedForDeferredSales": 8
}
```

`stockWarning` es ahora una unión por `code`: `STOCK_RESERVED_FOR_BACKORDER` (`available`, `reserved`, como antes) o `STOCK_RESERVED_FOR_DEFERRED_SALE` (`available`, `reservedForDeferredSales`). Misma precedencia que el cobro.

Textos sugeridos: «Solo hay 2 disponibles; 8 están apartados para ventas por entregar». Con `pinOverrideAllowed: true`: botón «Autorizar con PIN de gerente».

### 8.2 `ALLOW_WITH_PIN`: vender lo apartado con PIN

Con la sucursal en `reservedStockPolicy: "ALLOW_WITH_PIN"`, el cobro acepta un campo nuevo:

```json
{
  "method": "cash",
  "amountCents": 6000,
  "reservedStockApproval": { "approverUserId": "…", "pin": "4321" }
}
```

- Misma forma que `approval` (doc 44): `approverUserId` + PIN de 4–6 dígitos, bloqueo tras 5 intentos. El aprobador necesita el permiso **`approve:ReservedStockOverride`** (no lo trae ningún rol por defecto; se asigna en el editor de roles). Un `validate:PriceOverride` **no** basta.
- Lista de aprobadores: `GET /pos-settings/approvers?purpose=RESERVED_STOCK` (misma respuesta que doc 44a; sin `purpose`, o `PRICE_OVERRIDE`, es la lista de precios de siempre; otro valor → `400`).
- El PIN propio: `GET`/`PUT /pos-settings/approval-pin` ahora abren con `validate:PriceOverride` **o** `approve:ReservedStockOverride`.
- `reservedStockApproval` **no** forma parte del `Idempotency-Key` (como `approval`). Con política `BLOCK` se ignora (sigue el `409` de §8.1). Si el cobro alcanza sin tocar lo apartado, se ignora también y el PIN **no** se verifica.
- Errores del PIN / aprobador: los de doc 44 (`422 APPROVAL_NOT_ALLOWED`, `APPROVAL_PIN_NOT_SET`, `APPROVAL_PIN_INVALID {remainingAttempts}`, `APPROVAL_PIN_LOCKED {unlockAt}`), con `approvalTarget: "RESERVED_STOCK"` para distinguirlos de las otras aprobaciones del mismo cobro (doc 72 §14). En todos no cambia nada (el borrador sigue en `DRAFT`; el intento fallido sí cuenta para el bloqueo).
- **Orden respecto a las demás revisiones del cobro** (doc 72 §13): el stock es la **última**. Antes van `PRICE_OUT_OF_DATE`, las líneas sin precio (`LINE_PRICE_MISSING` y sus PIN), el total en $0.00 (`ZERO_TOTAL_APPROVAL_REQUIRED` y su PIN), los pagos y el crédito (`422 CREDIT_*` y su PIN). Es decir, un cobro que pasa el límite de crédito **y** toca stock apartado responde primero `422 CREDIT_LIMIT_EXCEEDED`, y el `409 STOCK_RESERVED_FOR_DEFERRED_SALE` llega en el siguiente intento (o se mandan las dos aprobaciones juntas).

Qué hace el backend con una autorización válida:

- Toma las unidades que faltan **solo de ventas diferidas** (`SALE_RESERVE` abiertos de ventas `CONFIRMED`, `stockMode: AT_DELIVERY`). **Nunca** de pedidos por reposición: si lo que falta solo lo cubren pedidos por reposición, la respuesta sigue siendo `409 STOCK_RESERVED_FOR_BACKORDER`.
- Orden: **la venta diferida más reciente primero** (`confirmedAt` más nuevo); las más antiguas se protegen. Si una no alcanza, se sigue con la siguiente. Si entre todas no alcanza, `409` como en §8.1 y no cambia nada.
- Solo cuentan unidades vendibles (no lotes vencidos).
- En el kardex: `SALE_RELEASE` (+) en la venta diferida afectada y luego el `SALE` (−) de la venta que se cobra (o `SALE_RESERVE` si esa venta también es diferida en una sucursal `AT_DELIVERY`). Todo en la misma transacción.
- La venta afectada queda marcada **«falta stock»** por línea (§8.3) y se guarda una auditoría (quién cobró, quién autorizó, de qué venta, cuántas unidades, por producto/variante).

Textos sugeridos: modal «Autorizar venta de stock apartado» con selector de gerente y PIN; después: «Se tomaron 2 unidades del pedido F-… (queda con faltante)».

### 8.3 «Falta stock» en la venta afectada

`GET /sales/:id` suma:

```json
{
  "hasStockShortage": true,
  "items": [
    { "productName": "Croquetas 20 kg", "quantity": 3, "reservedQuantity": 1, "stockShortageQuantity": 2 }
  ]
}
```

- `items[].stockShortageQuantity`: unidades de esa línea que se tomaron para otra venta y siguen faltando. `0` en todo lo demás.
- Reparto entre líneas del mismo producto/variante: el apartado llena las líneas desde la primera; el faltante, desde la última. Así `reservedQuantity + stockShortageQuantity = quantity` mientras la venta esté pendiente.
- `hasStockShortage`: alguna línea tiene faltante. También viene en cada fila de `GET /sales` (`data[].hasStockShortage`, siempre presente).
- Filtro nuevo: `GET /sales?hasStockShortage=true` lista solo las ventas con faltante (filtro de página, como `overdue`: no cambia `counts` ni `summary`).
- Cancelar la venta libera lo que sí tiene apartado y borra el faltante.
- El stock que llega (recepción, ajuste) **no** se asigna solo a los faltantes en esta versión.

Textos sugeridos: insignia «Falta stock» en la fila y en la cabecera; en la línea, «Apartado: 1 · Falta: 2».

### 8.4 Entregar una venta con faltante

Una venta con faltante **no se entrega** hasta volver a apartar. Al entregarla (entrega en mostrador `POST /sales/:id/handover`, check-in de ruta propia, despacho del bot), el backend primero intenta apartar lo que falta **del disponible** (FEFO). Si alcanza, aparta, borra el faltante y convierte todo como en §4. Si no alcanza:

```json
{
  "statusCode": 409,
  "error": "SALE_STOCK_SHORTAGE",
  "code": "SALE_STOCK_SHORTAGE",
  "message": "SALE_STOCK_SHORTAGE",
  "details": [
    { "productId": "…", "variantId": null, "missing": 2, "available": 0 }
  ]
}
```

- `details`: una entrada por producto/variante con faltante (todas, no solo las que no alcanzan): `missing` = lo que falta, `available` = el disponible de ahora.
- Todo o nada: no se aparta nada parcial y la venta sigue `PENDING` (en el check-in, la parada sigue pendiente).
- **Paquetería** (rastreo de la guía, `SHIPPED`/`DELIVERED`): el paquete ya salió, así que el rastreo **no** se rechaza. Si el disponible alcanza, aparta y convierte; si no, convierte lo que tiene y la venta **sigue marcada** con faltante para que el personal lo resuelva con §8.5.

Textos sugeridos: «No se puede entregar: faltan 2 de Croquetas 20 kg (disponibles: 0)».

### 8.5 `POST /sales/:id/stock/re-reserve`

| Método | Ruta | Permiso |
|---|---|---|
| POST | `/sales/:id/stock/re-reserve` | `update:Sale` |

Sin cuerpo. Intenta apartar del disponible todo lo que le falta a la venta (todo o nada, FEFO):

```json
{
  "saleId": "…",
  "hasStockShortage": false,
  "reReserved": [{ "productId": "…", "variantId": null, "quantity": 2 }]
}
```

- `200`: apartado y faltante borrado. `reReserved: []` cuando no faltaba nada (repetirlo es inofensivo).
- `409 SALE_STOCK_SHORTAGE` (misma forma de §8.4) cuando el disponible no alcanza; no cambia nada.
- Una venta que ya salió con faltante (paquetería, §8.4) descuenta lo re-apartado en el acto (`SALE_RESERVE` → `SALE_RELEASE` + `SALE`).
- `404 SALE_NOT_FOUND` si no existe en la sucursal.

Texto sugerido: botón «Volver a apartar» junto a la insignia «Falta stock».

### 8.6 Pedidos «recoger en tienda» del bot

Los pedidos del bot con `fulfillmentMode: "PICKUP"` (pago en tienda o ya pagados) ahora se entregan con el mismo `POST /sales/:id/handover` que los pedidos «recoger en tienda» del POS: mismas reglas (cobro opcional de `payments[]` en la misma petición, `422 ORDER_BALANCE_DUE {openDebtCents}` si queda saldo, `200` repetido si ya se entregó). La venta pasa a `DELIVERED` y, si apartó (`stockMode: AT_DELIVERY`), el apartado se convierte (§4). Antes su apartado quedaba hasta la cancelación.

Texto sugerido: botón «Entregar» en los pedidos del bot para recoger, igual que en los del POS.

## 9. Notas para el frontend

- T1 no agregó endpoints: dos campos en la configuración del POS, `stockMode` y `reservedQuantity` en la venta, `stockOnHand` y `reserved` en las lecturas, y dos tipos de kardex.
- T2 agrega: `reservedStockApproval` en el cobro, `?purpose=RESERVED_STOCK` en los aprobadores, el permiso `approve:ReservedStockOverride` (verbo nuevo `approve`: agregarlo a la lista de acciones que espeja el frontend), `hasStockShortage` / `stockShortageQuantity` en la venta y en el listado, el filtro `hasStockShortage=true`, `POST /sales/:id/stock/re-reserve`, los códigos `STOCK_RESERVED_FOR_DEFERRED_SALE` y `SALE_STOCK_SHORTAGE`, y el handover de los pedidos «recoger en tienda» del bot.
- Mostrar el desglose solo cuando `reserved.total > 0`.
- Recargar el producto después de una entrega o una cancelación: el apartado cambia aunque el disponible no.
