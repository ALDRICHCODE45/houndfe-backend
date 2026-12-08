# 69 — Recepción de compras (O4 / D27)

**Estado:** contrato acordado y backend en desarrollo en la rama `feat/po-receiving`, sin merge. Si algo cambia al implementar, este documento se actualiza y se avisa al frontend.
**Por qué:** el cliente registra compras a diario. Hoy una orden de compra (OC) nunca suma stock. Con esta feature se recibe mercancía contra una OC, o como compra directa sin OC, y entra al inventario y al costo.
**Criterio del dueño:** todo configurable y reversible donde se pueda.

## 1. Conceptos

- **Recepción** (`GoodsReceipt`): un documento por cada entrega de mercancía.
  - Una OC puede tener **varias** recepciones (parciales).
  - Una **compra directa** es una recepción con `orderId: null`.
  - Las dos usan el mismo recurso y el mismo formulario.
- **La sucursal que recibe es la de la sesión.** Cada sucursal es un tenant.
- **Cantidades:** enteras por ahora. Los decimales llegan con la feature de granel. Una línea de OC con cantidad decimal no se puede recibir todavía: la respuesta es `400 RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED`.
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
| `CLOSED` | Cerrada con faltante; lo pendiente quedó cancelado | No | No |
| `CANCELLED` | Cancelada | No | — |

- Una recepción revertida resta lo recibido y la OC recalcula su estado. Puede volver de `RECEIVED` a `PARTIALLY_RECEIVED` o a `CONFIRMED`.
- **Cerrar con faltante:** `POST /procurement/purchase-orders/:id/close` con `{ expectedVersion, reason }` y el header `Idempotency-Key`. Solo se puede desde `CONFIRMED` o `PARTIALLY_RECEIVED`.
- **Detalle de la OC:** cada línea suma `receivedQuantity`, `pendingQuantity` y `closedQuantity` (strings decimales, como `orderedQuantity`).

## 3. Endpoints

Todos los comandos llevan el header `Idempotency-Key`. Reenviar el mismo key con el mismo cuerpo devuelve la misma respuesta; el mismo key con otro cuerpo devuelve `409 IDEMPOTENCY_KEY_REUSED`.

| Método | Ruta | Permiso | Qué hace |
|---|---|---|---|
| GET | `/procurement/goods-receipts?supplierId&orderId&paymentStatus&status&from&to&page&limit` | `read:ProcurementGoodsReceipt` | Lista paginada |
| GET | `/procurement/goods-receipts/:id` | `read:ProcurementGoodsReceipt` | Detalle con líneas, lotes y costos |
| POST | `/procurement/goods-receipts` | `create:ProcurementGoodsReceipt` | Crea la recepción: contra una OC o directa |
| POST | `/procurement/goods-receipts/:id/reverse` | `create:ProcurementGoodsReceiptReversal` | Revierte la recepción completa |
| PATCH | `/procurement/goods-receipts/:id/payment` | `update:ProcurementGoodsReceipt` | Cambia el estado de pago |
| POST | `/procurement/purchase-orders/:id/close` | `create:ProcurementOrderClosure` | Cierra la OC con faltante |
| GET / PUT | `/procurement/receiving-settings` | `read` / `update:ProcurementReceivingSettings` | Configuración de la sucursal |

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

- **Proveedor:** `supplierId` es obligatorio siempre (decisión del dueño: cada sucursal crea su «VARIOS»). Si hay OC, tiene que coincidir con el proveedor de la OC.
- **Política de costo:** `costPolicy` en la cabecera es opcional; si no viene, se usa la de la sucursal. `lines[].costPolicy` pisa la de la cabecera para esa línea.
- **Pago:**
  - `payment.status` es obligatorio.
  - `dueDate` es opcional y solo aplica a `OWED`.
  - El monto adeudado es el total de la recepción.
- **Líneas:**
  - Con OC, cada línea lleva su `orderLineId`. Las líneas **sin** `orderLineId` dentro de una recepción con OC son productos **fuera de la OC**: se permiten y se marcan `outsideOrder: true`.
  - El `unitCost` viene precargado de la línea de la OC, pero se puede editar.
- **Lotes:**
  - Si el producto tiene `useLotsAndExpirations`, `lots` es obligatorio: la suma de sus `quantity` tiene que ser igual a `quantity`, y cada lote lleva `expirationDate`.
  - El `lotNumber` es único por producto. Si ya existe, se suma a ese lote; si su caducidad no coincide, la respuesta es `409 LOT_EXPIRATION_MISMATCH`.
  - Los productos sin lotes no deben mandar `lots` (`400 LOTS_NOT_ENABLED`).
  - Las variantes todavía no tienen lotes.
- **Servicios y productos sin control de stock:** no suman stock, pero sí actualizan el costo según la política.

**Respuesta `201`:** el detalle de la recepción. Incluye `id`, `folio` (por ejemplo `C3036`), `status: ACTIVE`, `version`, `totals { subtotalCents, taxCents, totalCents }`, `payment` y `lines[]`. Cada línea trae `receivedQuantity`, `unitCostNetCents`, `costPolicyApplied`, `previousCostNetCents`, `newCostNetCents` y `lots[]`.

### 3.2 Revertir

`POST /procurement/goods-receipts/:id/reverse` con `{ "expectedVersion": 3, "reason": "texto" }`.

- Resta todo lo recibido, incluidos sus lotes, y la recepción queda `status: REVERSED`.
- Si el stock disponible no alcanza porque ya se vendió, la respuesta es `409 RECEIPT_STOCK_CONSUMED`, con el detalle de qué falta. **Nunca deja stock negativo.**
- **El costo no se revierte** (queda como lo dejó la recepción). La respuesta lo indica con `costReverted: false` y el valor anterior, por si se quiere corregir a mano.

### 3.3 Pago

`PATCH /procurement/goods-receipts/:id/payment` con `{ "expectedVersion": 3, "status": "PAID | OWED", "dueDate": "..." }`. No hay pagos parciales: eso llega con cuentas por pagar.

### 3.4 Configuración de la sucursal

```json
GET/PUT /procurement/receiving-settings
{
  "folioPrefix": "C",
  "nextFolioNumber": 3036,
  "overReceiptPolicy": "BLOCK | ALLOW_WITH_NOTE | ALLOW_WITH_TOLERANCE",
  "overReceiptTolerancePercent": 10,
  "defaultCostPolicy": "LAST_COST",
  "version": 1
}
```

- **Valores por defecto:** `folioPrefix: "C"`, `nextFolioNumber: 1`, `overReceiptPolicy: ALLOW_WITH_NOTE`, `defaultCostPolicy: LAST_COST` (decisión del dueño).
- `nextFolioNumber` no puede bajar por debajo del último folio emitido (`409 FOLIO_NUMBER_IN_USE`).
- **Sobre-recepción** (recibir más de lo pendiente de una línea de OC):
  - `BLOCK` → `409 OVER_RECEIPT_BLOCKED`.
  - `ALLOW_WITH_NOTE` → exige `overReceiptNote` (`400 OVER_RECEIPT_NOTE_REQUIRED`).
  - `ALLOW_WITH_TOLERANCE` → permite hasta el % configurado; por encima, `409 OVER_RECEIPT_TOLERANCE_EXCEEDED`.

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
| `ORDER_NOT_RECEIVABLE` | 409 | La OC está en `DRAFT`, `CANCELLED` o `CLOSED` |
| `ORDER_SUPPLIER_MISMATCH` | 400 | El `supplierId` no coincide con el de la OC |
| `ORDER_LINE_NOT_FOUND` | 400 | El `orderLineId` no pertenece a la OC |
| `RECEIPT_LINE_PRODUCT_MISMATCH` | 400 | El producto o la variante no coinciden con la línea de la OC |
| `RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED` | 400 | Cantidad no entera |
| `RECEIPT_QUANTITY_INVALID` | 400 | Cantidad ≤ 0 |
| `LOTS_REQUIRED` / `LOTS_NOT_ENABLED` / `LOTS_QUANTITY_MISMATCH` | 400 | Reglas de lotes |
| `LOT_EXPIRATION_MISMATCH` | 409 | El lote existe con otra caducidad |
| `OVER_RECEIPT_BLOCKED` / `OVER_RECEIPT_TOLERANCE_EXCEEDED` | 409 | Política de sobre-recepción |
| `OVER_RECEIPT_NOTE_REQUIRED` | 400 | Falta la nota |
| `RECEIPT_STOCK_CONSUMED` | 409 | No se puede revertir porque el stock ya se consumió |
| `RECEIPT_ALREADY_REVERSED` | 409 | La recepción ya está revertida |
| `ORDER_HAS_RECEIPTS` | 409 | Se intentó cancelar una OC con recepciones; hay que cerrarla con faltante |
| `VERSION_CONFLICT` | 409 | `expectedVersion` desactualizada |
| `IDEMPOTENCY_KEY_REUSED` | 409 | Mismo key con otro cuerpo |

## 8. Notas para el frontend

- **«Recibir mercancía»** es el botón primario en una OC `CONFIRMED` o `PARTIALLY_RECEIVED`. Abre el formulario precargado con las líneas pendientes.
- **Compra directa:** ruta `/procurement/receipts/nueva`, con el mismo formulario y sin OC.
- **Lotes:** el picker de productos tiene que exponer `useLotsAndExpirations` para mostrar la captura de lotes. El backend lo agrega en las respuestas de productos que usa la OC.
