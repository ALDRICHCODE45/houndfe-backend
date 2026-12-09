# 69 — Recepción de compras (O4 / D27)

**Estado:** contrato acordado; backend T1 y T2 implementados en la rama `feat/po-receiving` (sin merge): crear recepción, lista y detalle, pago, cerrar OC, configuración y reversa (§3.2). Los cambios hechos al implementar están en la §9.
**Por qué:** el cliente registra compras a diario. Hoy una orden de compra (OC) nunca suma stock. Con esta feature se recibe mercancía contra una OC, o como compra directa sin OC, y entra al inventario y al costo.
**Criterio del dueño:** todo configurable y reversible donde se pueda.

## 1. Conceptos

- **Recepción** (`GoodsReceipt`): un documento por cada entrega de mercancía.
  - Una OC puede tener **varias** recepciones (parciales).
  - Una **compra directa** es una recepción con `orderId: null`.
  - Las dos usan el mismo recurso y el mismo formulario.
- **La sucursal que recibe es la de la sesión.** Cada sucursal es un tenant.
- **Cantidades:** enteras por ahora. Los decimales llegan con la feature de granel. Una línea de OC con cantidad decimal no se puede recibir todavía: la respuesta es `400 RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED`.
  - En el cuerpo, `quantity` va como número JSON (`6`) o como string entero (`"6"`). En las respuestas de recepción, `receivedQuantity` es un número.
- **Montos:**
  - El costo unitario va como string decimal (igual que en la OC), con `taxBasis: INCLUDES_TAX | EXCLUDES_TAX`.
  - Los totales de las respuestas y el pago van en centavos enteros.

## 2. Estados de la OC

`DRAFT → CONFIRMED → PARTIALLY_RECEIVED → RECEIVED`, más `CANCELLED` y `CLOSED`.

| Estado | Significado | ¿Se puede recibir? | ¿Se puede cancelar? |
|---|---|---|---|
| `DRAFT` | Borrador | No (`409 ORDER_NOT_RECEIVABLE`) | Sí |
| `CONFIRMED` | Confirmada, sin nada recibido | Sí | Sí |
| `PARTIALLY_RECEIVED` | Algo recibido, algo pendiente | Sí | **No** (se cierra con faltante) |
| `RECEIVED` | Todo recibido | Solo líneas extra o sobre-recepción, según la política | No |
| `CLOSED` | Cerrada con faltante; lo pendiente quedó cancelado | No | No (`409 ORDER_STATE_CONFLICT`) |
| `CANCELLED` | Cancelada | No | — |

- Cancelar una OC `PARTIALLY_RECEIVED` o `RECEIVED`, o una `CONFIRMED` que ya tiene recepciones activas, responde `409 ORDER_HAS_RECEIPTS`.
- Cualquier recepción contra la OC la mueve al menos a `PARTIALLY_RECEIVED`, aunque solo traiga productos fuera de la OC. Pasa a `RECEIVED` cuando en todas las líneas recibido + cerrado ≥ pedido.
- Cada recepción y cada cierre suben la `version` de la OC. Recargar la OC antes de cerrarla o cancelarla.
- Una recepción revertida resta lo recibido y la OC recalcula su estado (§3.2): `PARTIALLY_RECEIVED` o `RECEIVED` si le quedan otras recepciones activas, `CONFIRMED` si no le queda ninguna. Una OC `CLOSED` sigue `CLOSED`.
- **Cerrar con faltante:** `POST /procurement/purchase-orders/:id/close` con `{ expectedVersion, reason, lineIds? }` y el header `Idempotency-Key`.
  - Solo se puede desde `CONFIRMED` o `PARTIALLY_RECEIVED`. Desde otro estado: `409 ORDER_STATE_CONFLICT`.
  - `reason` es obligatorio (1 a 500 caracteres).
  - Sin `lineIds` se cierra toda la OC: lo pendiente de cada línea pasa a `closedQuantity` y la OC queda `CLOSED`, con `closedAt`, `closedBy` y `closeReason`.
  - Con `lineIds` se cierran solo esas líneas. La OC conserva su estado, salvo que ya no quede nada pendiente: entonces queda `CLOSED`. Un `lineId` que no es de la OC responde `400 ORDER_LINE_NOT_FOUND`.
  - La respuesta es la OC completa, igual que el detalle.
- **Detalle de la OC:**
  - Cada línea suma `receivedQuantity`, `pendingQuantity` y `closedQuantity` (strings decimales, como `orderedQuantity`). `pendingQuantity = max(0, pedido − recibido − cerrado)`; es `null` mientras `orderedQuantity` sea `null` (borrador).
  - Cada línea trae además `useLotsAndExpirations: boolean`, siempre presente. Es `true` cuando recibir esa línea exige lotes: producto con control de stock y lotes, sin variante. Se lee del producto en vivo.
  - Cada línea trae también, siempre presentes y leídos del producto en vivo (doc 73 §10.1): `soldInBulk: boolean`, `quantityScale` (1000 a granel, 1 si no) y `displayUnit` (`"kg"` / `"l"` a granel, si no `null`). Una línea con variante lleva los de su producto; una línea sin producto (o con un producto que ya no existe) lleva `false`, `1`, `null`. Con esto el formulario sabe si la línea se recibe en kg / l sin pedir `GET /products/:id` (no hace falta `read:Product`).
  - La OC suma `closedAt`, `closedBy: { displayName }` y `closeReason`, `null` mientras no esté `CLOSED`.
- **PDF y envío por correo** de la OC siguen disponibles en `PARTIALLY_RECEIVED`, `RECEIVED` y `CLOSED`, no solo en `CONFIRMED`.

## 3. Endpoints

Todos los comandos llevan el header `Idempotency-Key`. Reenviar el mismo key con el mismo cuerpo devuelve la misma respuesta; el mismo key con otro cuerpo devuelve `409 IDEMPOTENCY_KEY_REUSED`.

| Método | Ruta | Permiso | Qué hace |
|---|---|---|---|
| GET | `/procurement/goods-receipts?supplierId&orderId&paymentStatus&status&from&to&page&limit` | `read:ProcurementGoodsReceipt` | Lista paginada: `{ items, total, page, limit }` |
| GET | `/procurement/goods-receipts/:id` | `read:ProcurementGoodsReceipt` | Detalle con líneas, lotes y costos |
| POST | `/procurement/goods-receipts` | `create:ProcurementGoodsReceipt` | Crea la recepción: contra una OC o directa |
| POST | `/procurement/goods-receipts/:id/reverse` | `create:ProcurementGoodsReceiptReversal` | Revierte la recepción completa |
| PATCH | `/procurement/goods-receipts/:id/payment` | `update:ProcurementGoodsReceipt` | Cambia el estado de pago |
| POST | `/procurement/purchase-orders/:id/close` | `create:ProcurementOrderClosure` | Cierra la OC con faltante |
| GET / PUT | `/procurement/receiving-settings` | `read` / `update:ProcurementReceivingSettings` | Configuración de la sucursal (el PUT también lleva `Idempotency-Key`) |

**Lista:**

- Respuesta: `{ items, total, page, limit }`. Cada item es el mismo objeto que el detalle (§3.1).
- `page` empieza en 1 (por defecto 1). `limit` va de 1 a 100 (por defecto 25).
- Orden: `receivedAt` descendente; empata por fecha de creación.
- `from` y `to` son días `YYYY-MM-DD` en la zona horaria de la sucursal, sobre `receivedAt`, inclusive.
- `status`: `ACTIVE | REVERSED`. `paymentStatus`: `PAID | OWED | VOID` (`VOID` = recepción revertida que estaba adeudada, §3.2).
- Un filtro inválido responde `400 MALFORMED`.

### 3.1 Crear una recepción

```json
POST /procurement/goods-receipts
{
  "orderId": "uuid | null",
  "supplierId": "uuid",
  "supplierInvoiceNumber": "FAC-1234",
  "receivedAt": "2026-12-09T10:00:00-06:00",
  "note": "texto opcional",
  "costPolicy": "LAST_COST | WEIGHTED_AVERAGE | KEEP",
  "payment": { "status": "PAID | OWED", "dueDate": "2026-12-24" },
  "lines": [
    {
      "orderLineId": "uuid | null",
      "productId": "uuid",
      "variantId": "uuid | null",
      "quantity": 6,
      "unitCost": { "amount": "125.50", "taxBasis": "EXCLUDES_TAX" },
      "costPolicy": "LAST_COST",
      "overReceiptNote": "llegaron 2 de más",
      "lots": [
        { "lotNumber": "L-2026-11", "expirationDate": "2027-06-30", "manufactureDate": "2026-11-01", "quantity": 4 },
        { "lotNumber": "L-2026-12", "expirationDate": "2027-08-31", "quantity": 2 }
      ]
    }
  ]
}
```

- **Obligatorios:** `supplierId`, `payment.status` y `lines` (1 a 200). Los demás campos son opcionales: `orderId`, `supplierInvoiceNumber`, `note`, `costPolicy` y `payment.dueDate` pueden omitirse o ir en `null`.
- `receivedAt` es opcional, ISO 8601 con zona. Si no viene, se usa la hora del servidor.
- **Proveedor:** `supplierId` es obligatorio siempre (decisión del dueño: cada sucursal crea su «VARIOS»). Si hay OC, tiene que coincidir con el proveedor de la OC.
  - En una compra directa el proveedor tiene que estar activo (`409 SUPPLIER_ARCHIVED`). Contra una OC se acepta aunque se haya archivado después de confirmarla.
  - Un proveedor con compras ya no se puede eliminar (`409 SUPPLIER_HAS_PURCHASE_ORDERS`).
- **Política de costo:** `costPolicy` en la cabecera es opcional; si no viene, se usa la de la sucursal. `lines[].costPolicy` pisa la de la cabecera para esa línea.
- **Pago:**
  - `payment.status` es obligatorio.
  - `dueDate` es opcional y solo aplica a `OWED`.
  - El monto adeudado es el total de la recepción.
- **Líneas:**
  - Con OC, cada línea lleva su `orderLineId`. Las líneas **sin** `orderLineId` dentro de una recepción con OC son productos **fuera de la OC**: se permiten y se marcan `outsideOrder: true`.
  - Un `orderLineId` no puede repetirse en la misma recepción (`400 MALFORMED`).
  - El `unitCost` es obligatorio. Viene precargado de la línea de la OC, pero se puede editar.
  - Un producto con variantes exige `variantId` (`400 RECEIPT_VARIANT_REQUIRED`). Un producto o variante que no existe responde `404 NOT_FOUND`.
- **Lotes:**
  - Si el producto tiene `useLotsAndExpirations`, `lots` es obligatorio: la suma de sus `quantity` tiene que ser igual a `quantity`, y cada lote lleva `expirationDate`.
  - Un lote sin `expirationDate`, o con una fecha que no existe, responde `400 MALFORMED`. `manufactureDate` es opcional.
  - El `lotNumber` se recorta (trim) y no puede repetirse dentro de la misma línea (`400 MALFORMED`).
  - El `lotNumber` es único por producto. Si ya existe, se suma a ese lote; si su caducidad no coincide, la respuesta es `409 LOT_EXPIRATION_MISMATCH`.
  - Los productos sin lotes no deben mandar `lots` (`400 LOTS_NOT_ENABLED`).
  - Las variantes todavía no tienen lotes.
- **Servicios y productos sin control de stock:** no suman stock, pero sí actualizan el costo según la política. Su línea trae `stockApplied: false` y no acepta lotes.

**Respuesta `201`:** el detalle de la recepción. Es el mismo objeto que devuelven el GET de detalle, los items de la lista y el PATCH de pago:

```json
{
  "id": "uuid",
  "folio": "C3036",
  "status": "ACTIVE",
  "version": 1,
  "orderId": "uuid | null",
  "supplierId": "uuid",
  "supplierDisplaySnapshot": "VARIOS",
  "supplierInvoiceNumber": "FAC-1234",
  "receivedAt": "2026-12-09T16:00:00.000Z",
  "note": null,
  "costPolicy": "LAST_COST | WEIGHTED_AVERAGE | KEEP | null",
  "payment": { "status": "OWED", "dueDate": "2026-12-24", "amountCents": 27840 },
  "refundDue": false,
  "totals": { "subtotalCents": 24000, "taxCents": 3840, "totalCents": 27840 },
  "lines": [
    {
      "id": "uuid",
      "position": 0,
      "orderLineId": "uuid | null",
      "outsideOrder": false,
      "productId": "uuid",
      "variantId": null,
      "productName": "Croquetas 20 kg",
      "variantName": null,
      "unit": "UNIDAD",
      "receivedQuantity": 2,
      "unitCost": { "amount": "120.00", "taxBasis": "EXCLUDES_TAX" },
      "unitCostNetCents": 12000,
      "costPolicyApplied": "LAST_COST",
      "previousCostNetCents": 10000,
      "newCostNetCents": 12000,
      "subtotalCents": 24000,
      "taxCents": 3840,
      "overReceiptQuantity": 0,
      "overReceiptNote": null,
      "stockApplied": true,
      "lots": [
        { "lotId": "uuid", "lotNumber": "L-2026-11", "expirationDate": "2027-06-30", "manufactureDate": null, "quantity": 2, "lotCreated": true }
      ]
    }
  ],
  "createdBy": { "displayName": "Rita" },
  "createdAt": "…",
  "updatedAt": "…",
  "reversedAt": null,
  "reversedBy": null,
  "reverseReason": null
}
```

- `supplierDisplaySnapshot` es un string: el nombre del proveedor congelado al recibir.
- `productName` y `variantName` (`null` sin variante) también quedan congelados al recibir.
- `costPolicy` es la de la cabecera tal como vino (`null` = la de la sucursal). La que se aplicó en cada línea va en `costPolicyApplied`.
- Con `KEEP`, `newCostNetCents` es igual a `previousCostNetCents`.
- `lotCreated: true` indica que la recepción creó el lote; `false`, que sumó a uno existente.
- `payment.amountCents` es siempre `totals.totalCents`, también en una recepción revertida.
- `payment.status` en la respuesta puede ser `PAID`, `OWED` o `VOID`. `VOID` solo aparece en una recepción revertida (§3.2) y nunca se manda en un comando.
- `refundDue` es `true` solo en una recepción `REVERSED` con pago `PAID`: el dinero ya salió y el proveedor lo debe devolver. En cualquier otro caso es `false`.
- **Importes de la línea:** se calculan con el costo unitario exacto (hasta 4 decimales) × cantidad y se redondean una sola vez, a centavos y hacia arriba en la mitad. Ejemplo: `0.125` × 100 da `subtotalCents: 1250`.
  - `taxCents` se calcula con el IVA e IEPS del producto sobre el importe exacto. Con `EXCLUDES_TAX`, es el impuesto del neto exacto de la línea. Con `INCLUDES_TAX`, es el bruto de la línea redondeado menos el neto redondeado, así que subtotal + impuesto = bruto facturado.
  - `unitCostNetCents` es el costo neto por unidad redondeado a centavos; es el que se usa para actualizar el costo del producto (§4). Por eso `unitCostNetCents × receivedQuantity` puede diferir de `subtotalCents`.
  - Los totales de la recepción son la suma de los importes redondeados de sus líneas.

### 3.2 Revertir

`POST /procurement/goods-receipts/:id/reverse` con `{ "expectedVersion": 3, "reason": "texto" }` y el header `Idempotency-Key`.

- **Cuerpo:** los dos campos son obligatorios. `expectedVersion` es la `version` de la recepción. `reason` va de 1 a 500 caracteres y se recorta (trim). Otro campo, o uno inválido: `400 MALFORMED`.
- Resta todo lo recibido, incluidos sus lotes, y la recepción queda `status: REVERSED`, con `reversedAt`, `reversedBy: { displayName }`, `reverseReason` y `version` + 1.
- **Respuesta `200`:** el detalle de la recepción (§3.1) más `costReverted: false`. El GET de detalle y la lista no traen `costReverted`.
- **Orden de los errores:** recepción inexistente `404 NOT_FOUND`; ya revertida `409 RECEIPT_ALREADY_REVERSED` (aunque la `expectedVersion` sea vieja); `expectedVersion` desactualizada `409 VERSION_CONFLICT`; stock insuficiente `409 RECEIPT_STOCK_CONSUMED`. Ninguno cambia nada.
- **Reintento:** el mismo `Idempotency-Key` con el mismo cuerpo devuelve la misma respuesta `200`. Con otro key, la recepción ya revertida responde `409 RECEIPT_ALREADY_REVERSED`.
- Si el stock disponible no alcanza porque ya se vendió, la respuesta es `409 RECEIPT_STOCK_CONSUMED` con el detalle de qué falta. **Nunca deja stock negativo.** No se revierte nada parcialmente: o se resta todo, o nada.

  ```json
  {
    "statusCode": 409,
    "error": "RECEIPT_STOCK_CONSUMED",
    "details": {
      "shortages": [
        {
          "productId": "uuid", "variantId": null, "lotId": "uuid | null",
          "required": 4, "available": 1,
          "quantityScale": 1, "displayUnit": null,
          "requiredDisplay": "4", "availableDisplay": "1"
        }
      ]
    }
  }
  ```

  - Una entrada por cada «cubeta» que no alcanza, en el orden de las líneas y sus lotes: el lote (`lotId`), la variante (`variantId`) o el stock sin lote del producto (los dos `null`).
  - `required` es lo que la recepción metió en esa cubeta; `available`, lo que hay hoy. Los dos van en unidad base (gramos / mililitros si `quantityScale` es 1000).
  - `quantityScale`, `displayUnit`, `requiredDisplay` y `availableDisplay` siempre vienen: a granel, `1000`, `"kg"` / `"l"` y texto con 3 decimales (`"1.250"`, `"0.250"`); en productos normales, `1`, `null` y el entero como texto (`"4"`). La escala es la actual del producto (la misma con la que se resta, doc 73 §10.1); si el producto ya no existe, la de la línea de la recepción.
  - **Lo apartado para pedidos por reposición no está disponible.** Esas unidades ya salieron de la `quantity` vendible (fila `BACKORDER_RESERVE`, doc 01), así que cuentan como consumidas. Para revertir hay que liberar o cancelar antes el pedido por reposición.
  - Si el producto, la variante o el lote ya no existen, o el producto dejó de controlar stock, `available` es 0.
  - Un lote caducado sí está disponible para la reversa (la mercancía sigue ahí y se devuelve).
- **Pago:**
  - Si estaba `OWED`, pasa a `VOID`: `dueDate: null` y `amountCents` se conserva como historial. Ya no cuenta como deuda con el proveedor.
  - Si estaba `PAID`, sigue `PAID` y la recepción trae `refundDue: true` (el proveedor debe el reembolso; registrarlo llega con cuentas por pagar).
  - Después de revertir, el pago ya no se puede cambiar (§3.3).
- **El costo no se revierte** (queda como lo dejó la recepción). La respuesta lo indica con `costReverted: false`; cada línea conserva `previousCostNetCents` (el costo antes de la recepción) y `newCostNetCents` (el que dejó), por si se quiere corregir a mano.
- **Lotes:** quedan aunque bajen a 0, también los que creó la recepción.
- **Servicios y productos sin control de stock** (`stockApplied: false`) no mueven stock al revertir.
- **OC:** a cada línea se le resta lo que recibió esta recepción y la OC sube su `version` (recargarla). El estado se recalcula:
  - con otras recepciones activas: `RECEIVED` si en todas las líneas recibido + cerrado ≥ pedido, si no `PARTIALLY_RECEIVED`;
  - sin otras recepciones activas: `CONFIRMED` (se puede volver a recibir o cancelar);
  - **una OC `CLOSED` sigue `CLOSED`**: lo que volvería a quedar pendiente pasa a `closedQuantity`, así que `pendingQuantity` sigue en 0. `closeReason` no cambia.
- Una compra directa no toca ninguna OC.

### 3.3 Pago

`PATCH /procurement/goods-receipts/:id/payment` con `{ "expectedVersion": 3, "status": "PAID | OWED", "dueDate": "..." }`. No hay pagos parciales: eso llega con cuentas por pagar.

- Con `OWED`: `dueDate` omitido conserva la fecha actual; `dueDate: null` la borra; una fecha `YYYY-MM-DD` la reemplaza.
- Con `PAID`, la fecha de vencimiento se borra siempre (solo aplica a `OWED`).
- `status` acepta solo `PAID` u `OWED`; `VOID` responde `400 MALFORMED` (lo pone únicamente la reversa).
- Responde `200` con el detalle (`version` + 1). `expectedVersion` desactualizada: `409 VERSION_CONFLICT`. Recepción inexistente: `404 NOT_FOUND`.
- Recepción revertida: `409 RECEIPT_ALREADY_REVERSED`, aunque la `expectedVersion` sea vieja. No cambia nada.

### 3.4 Configuración de la sucursal

```json
GET /procurement/receiving-settings
{
  "folioPrefix": "C",
  "nextFolioNumber": 3036,
  "overReceiptPolicy": "BLOCK | ALLOW_WITH_NOTE | ALLOW_WITH_TOLERANCE",
  "overReceiptTolerancePercent": 10,
  "defaultCostPolicy": "LAST_COST",
  "version": 1
}

PUT /procurement/receiving-settings   (header Idempotency-Key)
{
  "folioPrefix": "C",
  "nextFolioNumber": 3036,
  "overReceiptPolicy": "ALLOW_WITH_TOLERANCE",
  "overReceiptTolerancePercent": 10,
  "defaultCostPolicy": "LAST_COST",
  "expectedVersion": 1
}
```

- El PUT lleva `expectedVersion` (la `version` que devolvió el GET), como los demás comandos. Si no coincide: `409 VERSION_CONFLICT`. Responde `200` con la configuración (`version` + 1).
- Todos los campos del PUT son obligatorios.
  - `folioPrefix`: de 0 a 10 caracteres, solo letras, números y guiones, y **no puede terminar en número** (`400 MALFORMED`). Así un folio nunca coincide con el de otro prefijo: con `C3` + 1 saldría `C31`, igual que `C` + 31.
  - `nextFolioNumber`: entero mayor que 0.
  - `overReceiptTolerancePercent`: entero de 0 a 1000.
- Una sucursal sin configuración guardada lee los valores por defecto con `version: 1`.
- Emitir un folio no cambia `version`: solo avanza `nextFolioNumber`.

- **Valores por defecto:** `folioPrefix: "C"`, `nextFolioNumber: 1`, `overReceiptPolicy: ALLOW_WITH_NOTE`, `defaultCostPolicy: LAST_COST` (decisión del dueño).
- El folio es el prefijo seguido del número, sin separador: `C3036`.
- **El PUT no acepta una numeración que vuelva a emitir un folio existente** (`409 FOLIO_NUMBER_IN_USE`): ningún folio ya emitido puede ser `folioPrefix` + un número mayor o igual que `nextFolioNumber`.
  - Se compara el folio completo, sin importar con qué prefijo se emitió. Por ejemplo, si existe `C31` (emitido con un prefijo viejo `C3`), `C` desde 31, o desde 2, responde 409; `C` desde 32 se acepta.
  - En la práctica, `nextFolioNumber` no puede bajar por debajo del último folio emitido con ese prefijo. Con un prefijo nuevo la numeración puede empezar en 1.
- Si aun así una recepción fuera a usar un folio ya emitido (por ejemplo, una configuración guardada antes de esta regla), el POST responde `409 FOLIO_NUMBER_IN_USE` y no guarda nada. Hay que corregir la numeración en la configuración.
- **Sobre-recepción** (recibir más de lo pendiente de una línea de OC). Ya está implementada con las tres políticas:
  - `BLOCK` → `409 OVER_RECEIPT_BLOCKED`.
  - `ALLOW_WITH_NOTE` → exige `overReceiptNote` (`400 OVER_RECEIPT_NOTE_REQUIRED`).
  - `ALLOW_WITH_TOLERANCE` → la tolerancia se aplica sobre la cantidad **pedida** de la línea: el total recibido en la línea, sumando todas las recepciones activas, no puede pasar de `pedido × (1 + % / 100)`. Por encima: `409 OVER_RECEIPT_TOLERANCE_EXCEEDED`. La nota es opcional.
  - La línea guarda `overReceiptQuantity` (lo recibido por encima de lo pendiente) y `overReceiptNote`.

## 4. Costo

| Política | Efecto |
|---|---|
| `LAST_COST` | El costo del producto o variante pasa a ser el costo neto de la recepción |
| `WEIGHTED_AVERAGE` | `(stock actual × costo actual + recibido × costo recibido) / (stock actual + recibido)`, redondeado a centavos. Con stock actual 0 o sin costo previo, equivale a último costo |
| `KEEP` | No cambia el costo |

- El costo se compara y guarda **neto**. Si viene `INCLUDES_TAX`, se le quitan el IVA y el IEPS del producto.
- **Línea con variante:** actualiza `Variant.purchaseNetCostCents`.
- **Línea sin variante:** actualiza el costo del producto, respetando su modo NET/GROSS (el otro valor se deriva).
- Cada línea guarda el costo unitario y el costo previo, para tener historial y valuar más adelante.

## 5. Kardex

- **Tipos nuevos:**
  - `PURCHASE_RECEIPT`: «Entrada por compra».
  - `PURCHASE_RECEIPT_REVERSAL`: «Reversa de compra».
- **Grupo:** `PURCHASE_RECEIPT`, con `groupId` igual al id de la recepción, que sirve para enlazar a la recepción y a su OC.
- **Pedidos de reposición:** si hay pedidos esperando, el stock recibido se les aparta automáticamente. Por eso pueden aparecer filas `BACKORDER_RESERVE` justo después de la entrada.
- **Reversa:** una fila `PURCHASE_RECEIPT_REVERSAL` por cubeta (lote, variante o stock sin lote), con `delta` negativo y el mismo grupo que la entrada. La `note` de las dos filas es el folio de la recepción.

## 6. Permisos nuevos

| Permiso | Uso |
|---|---|
| `read:ProcurementGoodsReceipt` | Ver recepciones y sus costos |
| `create:ProcurementGoodsReceipt` | Recibir y hacer compras directas |
| `update:ProcurementGoodsReceipt` | Cambiar el estado de pago |
| `create:ProcurementGoodsReceiptReversal` | Revertir una recepción |
| `create:ProcurementOrderClosure` | Cerrar una OC con faltante |
| `read`/`update:ProcurementReceivingSettings` | Ver y cambiar la configuración |

Ningún rol los tiene por defecto; se asignan como el resto (r2).

## 7. Errores

| Código | HTTP | Cuándo |
|---|---|---|
| `MALFORMED` | 400 | Cuerpo, query o header `Idempotency-Key` inválidos o ausentes |
| `FORBIDDEN` | 403 | Falta el permiso |
| `NOT_FOUND` | 404 | Recepción, OC, proveedor, producto o variante inexistente en la sucursal |
| `ORDER_NOT_RECEIVABLE` | 409 | La OC está en `DRAFT`, `CANCELLED` o `CLOSED` |
| `ORDER_SUPPLIER_MISMATCH` | 400 | El `supplierId` no coincide con el de la OC |
| `ORDER_LINE_NOT_FOUND` | 400 | El `orderLineId` no pertenece a la OC |
| `RECEIPT_LINE_PRODUCT_MISMATCH` | 400 | El producto o la variante no coinciden con la línea de la OC |
| `RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED` | 400 | Cantidad no entera |
| `RECEIPT_QUANTITY_INVALID` | 400 | Cantidad ≤ 0 |
| `RECEIPT_VARIANT_REQUIRED` | 400 | El producto tiene variantes y la línea no trae `variantId` |
| `SUPPLIER_ARCHIVED` | 409 | Compra directa con un proveedor archivado |
| `LOTS_REQUIRED` / `LOTS_NOT_ENABLED` / `LOTS_QUANTITY_MISMATCH` | 400 | Reglas de lotes |
| `LOT_EXPIRATION_MISMATCH` | 409 | El lote existe con otra caducidad |
| `OVER_RECEIPT_BLOCKED` / `OVER_RECEIPT_TOLERANCE_EXCEEDED` | 409 | Política de sobre-recepción |
| `OVER_RECEIPT_NOTE_REQUIRED` | 400 | Falta la nota |
| `RECEIPT_STOCK_CONSUMED` | 409 | No se puede revertir porque el stock ya se consumió |
| `RECEIPT_ALREADY_REVERSED` | 409 | La recepción ya está revertida: al revertirla otra vez o al cambiar su pago |
| `ORDER_HAS_RECEIPTS` | 409 | Se intentó cancelar una OC con recepciones; hay que cerrarla con faltante |
| `ORDER_STATE_CONFLICT` | 409 | Cerrar una OC que no está `CONFIRMED` ni `PARTIALLY_RECEIVED`, o cancelar una `CLOSED` |
| `FOLIO_NUMBER_IN_USE` | 409 | La configuración volvería a emitir un folio que ya existe (con cualquier prefijo), o la recepción caería en uno |
| `VERSION_CONFLICT` | 409 | `expectedVersion` desactualizada |
| `IDEMPOTENCY_KEY_REUSED` | 409 | Mismo key con otro cuerpo |
| `IDEMPOTENCY_KEY_IN_FLIGHT` | 409 | El mismo key se está procesando en otra petición; reintentar |

El cuerpo de error es `{ statusCode, error }`, más `details` solo en `RECEIPT_STOCK_CONSUMED`. Cancelar una OC usa el endpoint existente de OC y su sobre de errores; ahí aplica `ORDER_HAS_RECEIPTS`.

## 8. Notas para el frontend

- **«Recibir mercancía»** es el botón primario en una OC `CONFIRMED` o `PARTIALLY_RECEIVED`. Abre el formulario precargado con las líneas pendientes.
- **Compra directa:** ruta `/procurement/receipts/nueva`, con el mismo formulario y sin OC.
- **Lotes:**
  - Al recibir contra una OC, cada línea del detalle de la OC ya trae `useLotsAndExpirations`.
  - Para productos que se agregan en el formulario (compra directa o fuera de la OC), `GET /products` ya devuelve `useLotsAndExpirations` y `useStock` en cada item. El mapper actual del picker (`purchase-order-products.api.ts`) los descarta: hay que conservarlos.
  - Las variantes no llevan lotes.

## 9. Cambios al implementar (T1, T2, T3 y posteriores)

1. **Cerrar con faltante por línea:** el cuerpo admite `lineIds` opcional (§2). Sin `lineIds` se cierra toda la OC, como estaba acordado.
2. **Errores nuevos:** `RECEIPT_VARIANT_REQUIRED`, `SUPPLIER_ARCHIVED` (solo compra directa), `ORDER_STATE_CONFLICT` (cerrar fuera de estado) e `IDEMPOTENCY_KEY_IN_FLIGHT`. Además se documentan `MALFORMED`, `FORBIDDEN` y `NOT_FOUND` (§7).
3. **Forma de la respuesta de recepción** detallada en §3.1. `receivedQuantity` es un número, `payment` suma `amountCents` y `supplierDisplaySnapshot` es un string.
4. **Decisiones de la revisión del frontend:**
   - `useLotsAndExpirations` en cada línea de la OC.
   - Nombres congelados en la recepción.
   - La lista responde `{ items, total, page, limit }`.
   - El PUT de configuración lleva `expectedVersion`.
   - La tolerancia se mide sobre lo pedido.
   - `details.shortages` en `RECEIPT_STOCK_CONSUMED`.
   - En el PATCH de pago, `dueDate` omitido conserva y `null` borra.
   - PDF y correo de la OC disponibles en `PARTIALLY_RECEIVED`, `RECEIVED` y `CLOSED`.
5. **Pago:** al pasar a `PAID` la fecha de vencimiento se borra, porque solo aplica a `OWED` (§3.3).
6. **`receivedAt` es opcional** (por defecto, la hora del servidor) y las cantidades aceptan número o string entero.
7. **Cada recepción y cada cierre suben la `version` de la OC.** Hay que recargar la OC antes de cerrarla o cancelarla.
8. **T2 — reversa implementada** (§3.2):
   - La respuesta es el detalle de la recepción más `costReverted: false`; el costo previo va en cada línea (`previousCostNetCents` / `newCostNetCents`).
   - `RECEIPT_ALREADY_REVERSED` gana sobre `VERSION_CONFLICT`.
   - Lo apartado para pedidos por reposición cuenta como no disponible.
   - Una OC `CLOSED` sigue `CLOSED`; lo que volvería a quedar pendiente se cierra.
   - Una OC sin recepciones activas vuelve a `CONFIRMED`.
9. **Etiquetas del kardex:** `PURCHASE_RECEIPT` «Entrada por compra» y `PURCHASE_RECEIPT_REVERSAL` «Reversa de compra». El backend no traduce tipos de movimiento: las etiquetas viven en el frontend, como las demás del doc 01.
10. **T3 — folios sin choques entre prefijos** (§3.4):
    - `folioPrefix` ya no puede terminar en número (`400 MALFORMED`).
    - El PUT compara el folio completo contra todas las recepciones existentes, no solo las del mismo prefijo (`409 FOLIO_NUMBER_IN_USE`).
    - El POST de recepción responde `409 FOLIO_NUMBER_IN_USE` en lugar de `500` si el folio ya existe.
11. **T3 — redondeo de importes** (§3.1): `subtotalCents` y `taxCents` de cada línea salen del costo exacto × cantidad, redondeados una vez por línea. Antes se redondeaba el costo unitario y luego se multiplicaba (`0.125` × 100 daba 1300 en vez de 1250). `unitCostNetCents` sigue siendo el costo por unidad redondeado a centavos.
12. **Pago de una recepción revertida** (§3.1, §3.2, §3.3):
    - Revertir una recepción `OWED` deja `payment.status: VOID`, `dueDate: null` y conserva `amountCents`. Ya no cuenta como deuda con el proveedor.
    - Revertir una recepción `PAID` la deja `PAID`, y el detalle, la lista y la respuesta de la reversa traen `refundDue: true`. Todas las recepciones traen `refundDue` (`false` salvo ese caso).
    - El PATCH de pago sobre una recepción revertida responde `409 RECEIPT_ALREADY_REVERSED` y no cambia nada.
    - La lista acepta `paymentStatus=VOID`.
    - Las recepciones que ya estaban revertidas y `OWED` (por ejemplo C2 y C4 en dev) pasan a `VOID` con la migración; su `version` sube en 1.
13. **Granel en la OC y en los faltantes** (huecos de lectura de compras, solo se agregan campos):
    - Cada línea del detalle de la OC (y de toda respuesta que devuelve la OC: crear, editar, confirmar, cancelar, cerrar) trae `soldInBulk`, `quantityScale` y `displayUnit`, leídos del producto en vivo (§2). La lista de OCs no trae líneas y no cambia.
    - Cada entrada de `details.shortages` en `RECEIPT_STOCK_CONSUMED` trae `quantityScale`, `displayUnit`, `requiredDisplay` y `availableDisplay` (§3.2). Ya no hace falta convertir con la escala de la línea en el frontend.
