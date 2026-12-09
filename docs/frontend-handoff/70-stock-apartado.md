# 70 — Stock apartado: físico / apartado / disponible

**Estado:** backend T1 implementado en la rama `feat/reserved-stock` (sin merge): movimientos de apartado, configuración por sucursal, el cobro que aparta, la conversión al entregar, la liberación al cancelar y los campos de lectura. La venta de stock apartado con PIN y el aviso «falta stock» llegan en T2 (§8).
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
- `reservedStockPolicy`: `BLOCK` (por defecto) o `ALLOW_WITH_PIN`. **En T1 solo se guarda y se lee**; no cambia nada todavía (§8).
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

## 8. Lo que agrega T2

- **`ALLOW_WITH_PIN`:** con PIN de gerente (permiso `approve:ReservedStockOverride`) se podrá vender stock apartado, tomándolo solo de ventas diferidas (nunca de pedidos por reposición).
- **«Falta stock»:** la venta diferida afectada quedará marcada por línea con la cantidad faltante. No se podrá entregar hasta volver a apartar; la entrega intentará apartar del disponible primero y, si no alcanza, responderá `409` con el detalle.
- Mientras tanto (T1, política `BLOCK` en efecto): vender más del disponible responde, como hoy, `409 STOCK_INSUFFICIENT_AT_CONFIRM` (o `STOCK_RESERVED_FOR_BACKORDER` si lo cubren pedidos por reposición). El aviso al agregar al carrito (`stockWarning`) sigue explicando solo los pedidos por reposición.

## 9. Notas para el frontend

- No hay endpoints nuevos: dos campos en la configuración del POS, `stockMode` y `reservedQuantity` en la venta, `stockOnHand` y `reserved` en las lecturas, y dos tipos de kardex.
- Mostrar el desglose solo cuando `reserved.total > 0`.
- Recargar el producto después de una entrega o una cancelación: el apartado cambia aunque el disponible no.
