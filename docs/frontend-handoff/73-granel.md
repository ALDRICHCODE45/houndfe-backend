# 73 — Venta a granel: productos por kg / l y presentaciones

**Estado:** backend T1 y T2 implementados en la rama `feat/bulk-selling` (sin merge). T1: marcar un producto como granel y regresarlo a unidades (conversión del stock), precio por kg / l, presentaciones («armar presentaciones») y campos de visualización en las lecturas de producto, POS e inventario. T2: venta en el POS y cotizaciones por kg o por monto, líneas de presentación, tickets y PDF, guardia de «lleva X paga Y» y reporte del vendedor (§9). **En desarrollo:** recepción y traspasos con decimales, catálogo público y chatbot (T3, §10). Migraciones: `20261227000000_bulk_selling_enums`, `20261227000100_bulk_selling_storage` y `20261228000000_bulk_selling_lines` (T2).
**Por qué:** IKAAN PETS vende croqueta a granel por kg fraccionado. En Pulpos se vende por peso.
**Criterio del dueño:** muy configurable: «quiero que se puedan "armar" presentaciones y dejar también la opción de poner cuántos gramos se va a llevar el cliente porque hay clientes que llegan por 20 pesos o 400 gramos». Las decisiones marcadas *(agente)* en la §12 las tomó el agente y el dueño las confirma.

## 1. Conceptos

| Concepto | Qué es |
|---|---|
| **Producto a granel** | Producto con unidad `KILOGRAMO` o `LITRO` marcado con `soldInBulk: true`. Se vende en fracciones (0.400 kg). |
| **Unidad base** | Gramos (kg) o mililitros (l). **Todas las cantidades** de un producto a granel se guardan y viajan como **enteros en unidad base**. |
| **`quantityScale`** | `1000` para un producto a granel (1 kg = 1000 g), `1` para todos los demás. |
| **`displayUnit`** | `"kg"` o `"l"` para granel; `null` para los demás. |
| **`*Display`** | Texto listo para mostrar: `"0.400"` (siempre 3 decimales) en granel, `"7"` (el entero de siempre) en los demás. |
| **Presentación** | Paquete armado de un producto a granel: «Bolsa 400 g», «Costal 1 kg». Tiene cantidad base, precio fijo opcional, SKU y código de barras opcionales. Al venderla descuenta su cantidad del stock del producto padre (§9.3). |

- **Los productos que no son a granel no cambian.** Siguen con `quantityScale: 1` y sus números son los mismos. Solo se agregan campos.
- Un producto `GRAMO` **no** es granel: sigue vendiéndose por unidad entera (escala 1).
- Las variantes heredan la escala del producto (no hay granel por variante).
- **Regla para mostrar:** usar siempre los campos `*Display` con `displayUnit`. Ejemplo: `quantityDisplay: "12.400"` + `displayUnit: "kg"` → «12.400 kg». Para un producto normal `displayUnit` es `null` y se muestra solo el número.
- **Regla para enviar:** los endpoints existentes que reciben cantidades enteras (ajustes de inventario, alta de variantes, stock inicial, mínimos) las reciben **en unidad base** para un producto a granel: 12.4 kg = `12400`. El POS y las cotizaciones aceptan además kg decimales o un monto (§9); T3 agrega decimales en recepción, traspasos, catálogo y chatbot (§10).

## 2. Precio por kg / l

- Para un producto a granel, **todos sus precios significan «por 1 kg» o «por 1 l»**: listas de precios, precios por variante y escalonados. No se convierten al marcar el producto como granel.
- Los umbrales de los escalonados (`minQuantity`) sí se convierten a unidad base: «desde 5 kg» se guarda como `5000`.
- **Total de una línea** = redondeo (precio por kg × gramos ÷ 1000), mitad hacia arriba. Ejemplo: $80.00/kg × 400 g = $32.00; $123.45/kg × 333 g = $41.11.
- **Por monto** («dame $20 de croqueta», T2): gramos = piso (centavos × 1000 ÷ precio por kg). Se redondea **hacia abajo** para nunca prometer stock de más; el total de la línea nunca pasa del monto pedido. Ejemplo: $20 a $70/kg = 285 g ($19.95).

## 3. Marcar como granel y regresar a unidades

| Método | Ruta | Permiso |
|---|---|---|
| POST | `/products/:id/bulk` | `update:Product` |

```json
POST /products/:id/bulk
{ "soldInBulk": true, "expectedVersion": 4 }
```

- `soldInBulk` (obligatorio): `true` = convertir a granel; `false` = regresar a unidades.
- `expectedVersion` (opcional): el `stockVersion` del producto que vio la pantalla (es `stock.product.untracked.version` en `GET /inventory/products/:id/stock`). Si cambió: `409 BULK_VERSION_CONFLICT` con `currentVersion`.
- **Respuesta `200`:** el detalle del producto (mismo formato que `GET /products/:id`) ya convertido.
- Pedir el estado que el producto ya tiene no hace nada y responde `200` (idempotente).

### 3.1 Qué convierte (todo en una transacción)

Al pasar a granel se multiplica por 1000; al regresar, se divide entre 1000:

- El stock: la parte sin lote del producto, cada **lote** y cada **variante**.
- El mínimo (`minQuantity`) del producto y de cada variante.
- La cantidad personalizada del catálogo en línea (`onlineStockPresentationCustomQty`) del producto y de las variantes.
- Los umbrales de los escalonados del producto y de las variantes.

Los precios **no** se tocan (§2).

### 3.2 Kardex

Cada cubeta con stock distinto de cero escribe un movimiento `UNIT_CONVERSION` (grupo `PRODUCT`, id = producto):

| Campo | Valor |
|---|---|
| `delta` | valor nuevo − valor anterior (ejemplo: 7 → 7000 = `6993`) |
| `balanceAfter` | el valor nuevo, en la escala nueva |
| `quantityScale` | la escala nueva |

- **Todos los movimientos** del kardex (`GET /inventory/movements`) traen ahora `quantityScale`: la escala del producto cuando se escribió. Un `delta: -2` con `quantityScale: 1` son 2 unidades; un `delta: -400` con `quantityScale: 1000` son 0.400 kg. Para mostrar: `delta ÷ quantityScale` con 3 decimales si la escala es 1000.
- Para un `UNIT_CONVERSION` conviene mostrar «Cambio de unidad» y el saldo nuevo (`balanceAfter`), no el `delta`.

### 3.3 Cuándo se rechaza

| Código | HTTP | Cuándo |
|---|---|---|
| `PRODUCT_NOT_FOUND` | 404 | No existe en la sucursal |
| `BULK_UNIT_NOT_ALLOWED` | 422 | La unidad no es `KILOGRAMO` ni `LITRO` (incluye `GRAMO`). Body: `unit` |
| `BULK_NOT_ALLOWED_FOR_SERVICE` | 422 | Es un servicio |
| `BULK_VERSION_CONFLICT` | 409 | `expectedVersion` distinto. Body: `currentVersion` |
| `BULK_CONVERSION_BLOCKED` | 409 | Hay documentos abiertos con cantidades en la unidad anterior (§3.4). Body: `blockers` |
| `BULK_CONVERSION_NOT_WHOLE` | 409 | Al regresar a unidades, alguna cantidad no es un número entero de kg / l. Body: `details` |
| `BULK_CONVERSION_OUT_OF_RANGE` | 422 | Al pasar a granel, alguna cantidad × 1000 no cabe en un entero. Body: `details` |

Formato de error (igual que los de código de barras):

```json
{
  "statusCode": 409,
  "code": "BULK_CONVERSION_NOT_WHOLE",
  "message": "Every quantity must be a whole number of kg / l to stop selling in bulk",
  "details": [
    { "kind": "LOT", "id": "uuid", "quantity": 6600, "quantityDisplay": "6.600" }
  ]
}
```

`details[].kind`: `PRODUCT_UNTRACKED`, `LOT`, `VARIANT`, `PRODUCT_MIN_QUANTITY`, `VARIANT_MIN_QUANTITY`, `PRODUCT_ONLINE_CUSTOM_QUANTITY`, `VARIANT_ONLINE_CUSTOM_QUANTITY`, `TIER_MIN_QUANTITY`, `VARIANT_TIER_MIN_QUANTITY`. La pantalla puede listar «Lote L-1: 6.600 kg» y pedir que se ajuste antes de regresar a unidades.

### 3.4 Bloqueos *(agente)*

Mientras existan documentos abiertos que guardan cantidades del producto en la unidad anterior, la conversión se rechaza con `409 BULK_CONVERSION_BLOCKED` y **no cambia nada**:

```json
{
  "statusCode": 409,
  "code": "BULK_CONVERSION_BLOCKED",
  "message": "Finish or cancel the documents that still hold this product before converting it",
  "blockers": [
    { "kind": "DRAFT_SALES", "count": 1 },
    { "kind": "ACTIVE_BACKORDERS", "count": 2 }
  ]
}
```

| `kind` | Qué es | Qué hacer |
|---|---|---|
| `DRAFT_SALES` | Ventas en borrador con una línea del producto | Cobrarlas o eliminarlas |
| `OPEN_QUOTATIONS` | Cotizaciones `DRAFT` o `SENT` con una línea del producto | Convertirlas o cancelarlas |
| `ACTIVE_BACKORDERS` | Pedidos por reposición `WAITING` o `RESERVED` | Confirmarlos o cancelarlos |
| `DEFERRED_SALE_HOLDS` | Ventas con stock apartado sin entregar (doc 70) | Entregarlas o cancelarlas |
| `SALE_STOCK_SHORTAGES` | Ventas con «falta stock» pendiente (doc 70) | Resolver el faltante |
| `TRANSFERS_IN_PROGRESS` | Traspasos en borrador / enviados con el producto, o con faltante sin resolver (doc 71); también traspasos enviados hacia esta sucursal ligados al producto | Enviar, recibir, cancelar o resolver |
| `PENDING_PURCHASE_ORDERS` | Órdenes de compra confirmadas o parcialmente recibidas con pendiente del producto | Recibir o cerrar las líneas |
| `ACTIVE_PRESENTATIONS` | (solo al regresar a unidades) Presentaciones activas del producto | Archivarlas |

**Ventas ya cobradas:** no bloquean. Si se cancela una venta cobrada antes de la conversión, el stock regresa en la escala actual (2 unidades vendidas regresan como 2000 g). Al revés (granel → unidades), una cantidad que no llega a unidad completa se redondea (400 g regresan como 0 unidades, 1500 g como 2) *(agente, §12)*.

### 3.5 Otros cambios del producto

- Un producto a granel no puede cambiar su unidad a otra que no sea `KILOGRAMO` / `LITRO` ni volverse servicio con `PATCH /products/:id`: `422` con `error: "BULK_PRODUCT_UNIT_LOCKED"`. Primero hay que regresarlo a unidades.
- `soldInBulk` y `quantityScale` **no** se mandan en `POST/PATCH /products`; solo cambian con `POST /products/:id/bulk`.

## 4. Presentaciones («armar presentaciones»)

| Método | Ruta | Permiso | Qué hace |
|---|---|---|---|
| GET | `/products/:id/presentations?archived=exclude\|include\|only` | `read:Product` | Lista (por defecto solo activas) |
| POST | `/products/:id/presentations` | `update:Product` | Crea (`201`) |
| PATCH | `/products/:id/presentations/:presentationId` | `update:Product` | Edita, archiva o restaura |
| DELETE | `/products/:id/presentations/:presentationId` | `update:Product` | Archiva (`200` con la presentación; idempotente) |

### 4.1 Crear / editar

```json
POST /products/:id/presentations
{
  "name": "Bolsa 400 g",
  "baseQuantityKg": "0.4",
  "fixedPriceCents": null,
  "sku": "CROQ-400",
  "barcode": "7501234567893",
  "variantId": null,
  "position": 0
}
```

| Campo | Regla |
|---|---|
| `name` | Obligatorio, 1 a 60 caracteres (se recortan espacios) |
| `baseQuantity` / `baseQuantityKg` | **Exactamente uno** al crear. `baseQuantity`: entero en unidad base (`400` = 400 g). `baseQuantityKg`: texto decimal en kg / l con hasta 3 decimales (`"0.4"`). Mayor que 0 |
| `fixedPriceCents` | Opcional, entero > 0. `null` = precio calculado |
| `sku` | Opcional. Se guarda en mayúsculas. Único entre productos, variantes y presentaciones (también archivadas) |
| `barcode` | Opcional. Mismas reglas de formato que doc 65. Único en la sucursal entre productos, variantes y presentaciones, incluido el gemelo UPC-A ↔ EAN-13 |
| `variantId` | Obligatorio si el producto tiene variantes (la variante de la que descuenta); prohibido si no tiene |
| `position` | Opcional, entero ≥ 0. Por defecto, al final |

- `PATCH` acepta los mismos campos (todos opcionales; `baseQuantity` o `baseQuantityKg`, no ambos) más `archived: true | false` (`false` restaura). No se puede cambiar `variantId`.
- Solo productos a granel pueden tener presentaciones (`422 PRODUCT_NOT_BULK`); para regresar el producto a unidades primero hay que archivarlas (§3.4).

### 4.2 Respuesta

```json
{
  "id": "uuid",
  "productId": "uuid",
  "variantId": null,
  "name": "Bolsa 400 g",
  "baseQuantity": 400,
  "baseQuantityDisplay": "0.400",
  "displayUnit": "kg",
  "fixedPriceCents": null,
  "priceCents": 3200,
  "priceSource": "COMPUTED",
  "sku": "CROQ-400",
  "barcode": "7501234567893",
  "position": 0,
  "archivedAt": null,
  "createdAt": "2026-12-08T18:00:00.000Z",
  "updatedAt": "2026-12-08T18:00:00.000Z"
}
```

- `priceCents` = `fixedPriceCents` si existe (`priceSource: "FIXED"`); si no, el precio PUBLICO por kg × cantidad base, redondeado (§2) (`priceSource: "COMPUTED"`). Para una presentación de variante se usa el precio PUBLICO de la variante (o el del producto si la variante no tiene uno propio).
- El detalle del producto (`GET /products/:id`) trae `presentations`: las activas, en orden de `position`.

### 4.3 Errores

| Código | HTTP | Cuándo |
|---|---|---|
| `PRODUCT_NOT_FOUND` / `PRESENTATION_NOT_FOUND` / `VARIANT_NOT_FOUND` | 404 | No existe (o es de otro producto / sucursal) |
| `PRODUCT_NOT_BULK` | 422 | El producto no es a granel |
| `PRESENTATION_VARIANT_REQUIRED` / `PRESENTATION_VARIANT_NOT_ALLOWED` | 422 | Falta o sobra `variantId` |
| `PRESENTATION_QUANTITY_REQUIRED` / `PRESENTATION_QUANTITY_AMBIGUOUS` / `PRESENTATION_QUANTITY_INVALID` | 400 | Sin cantidad, con las dos, o inválida |
| `BARCODE_INVALID` | 400 | Formato (body: `reason`) |
| `SKU_IN_USE` | 409 | El SKU ya lo tiene un producto, variante o presentación |
| `BARCODE_IN_USE` | 409 | Body: `owner` `{productId, variantId, name, variantName, presentationId?}` |
| (validación) | 400 | Nombre vacío o > 60, decimales de más, precio 0, campos desconocidos |

**Cambio en códigos de barras (doc 65):** `PATCH /products/:id/barcode`, `PATCH /products/:id/variants/:variantId/barcode` y el formulario de producto ahora también rechazan un código que ya tiene una presentación. En ese caso `owner` trae `presentationId` (el campo solo aparece cuando el dueño es una presentación). El alta / edición de producto rechaza también un SKU de una presentación (el mismo `409` de siempre).

## 5. Lecturas: campos nuevos (solo se agregan)

En el producto (una vez):

| Campo | Ejemplo granel | Ejemplo normal |
|---|---|---|
| `soldInBulk` | `true` | `false` |
| `quantityScale` | `1000` | `1` |
| `displayUnit` | `"kg"` | `null` |

Junto a cada cantidad que ya existía se agrega su texto:

| Campo existente | Texto nuevo | Granel | Normal |
|---|---|---|---|
| `quantity` | `quantityDisplay` | `"12.400"` | `"12"` |
| `minQuantity` | `minQuantityDisplay` | `"2.000"` | `"2"` |
| `stockOnHand` | `stockOnHandDisplay` | `"12.400"` | `"12"` |
| `availableToSell` | `availableToSellDisplay` | `"12.400"` | `"12"` |
| `reserved.total` | `reservedTotalDisplay` | `"0.000"` | `"0"` |
| `variantStockTotal` | `variantStockTotalDisplay` | `"3.000"` | `"3"` |
| `sellable` (inventario) | `sellableDisplay` | `"12.400"` | `"12"` |

Dónde aparecen:

- `GET /products` (cada fila) y `GET /products/:id` (producto, cada variante y cada lote: `lots[].quantityDisplay`; más `presentations`).
- `GET /products/:id/variants`: cada variante trae `quantityScale`, `displayUnit` y los textos.
- `GET /sales/pos-catalog` y `GET /sales/pos-catalog/:productId`: `soldInBulk`, `quantityScale`, `displayUnit` en el producto; los textos dentro de cada bloque `stock` (del producto y de cada variante).
- `GET /inventory/products/:id/stock`: `product` trae `soldInBulk`, `quantityScale`, `displayUnit` y los textos; también `untracked.quantityDisplay`, `lots[].quantityDisplay` y en cada variante `quantityDisplay`, `stockOnHandDisplay`, `reservedTotalDisplay`.
- `GET /inventory/movements`: cada movimiento trae `quantityScale` (§3.2).

## 6. Permisos

No hay permisos nuevos: convertir y editar presentaciones usa `update:Product`; leer, `read:Product`.

## 7. Lo que sigue igual

- Productos normales: mismas cantidades, mismos precios, mismas reglas. Solo campos nuevos en las respuestas.
- Lotes, pedidos por reposición, mínimos y alertas de stock bajo funcionan en unidad base para el granel (el mínimo se convierte junto con el stock, así que la alerta sigue funcionando igual).
- El ajuste de inventario (`POST /inventory/adjustments`) sigue recibiendo enteros: para granel, en gramos / mililitros.

## 8. Ejemplo completo

1. Producto «Croqueta Adulto granel», unidad `KILOGRAMO`, stock 12 (5 sin lote + lote L-1 con 7), mínimo 2, precio PUBLICO $80.00.
2. `POST /products/:id/bulk {"soldInBulk": true}` → `quantity: 12000`, `quantityDisplay: "12.000"`, `minQuantity: 2000`, lote L-1 `7000`. Kardex: dos `UNIT_CONVERSION`.
3. `POST /products/:id/presentations {"name":"Bolsa 400 g","baseQuantityKg":"0.4"}` → `priceCents: 3200`.
4. (T2) En el POS el cajero vende 0.4 kg, $20 o una «Bolsa 400 g»; cada una descuenta gramos del producto.

## 9. POS y cotizaciones por kg o por monto (T2)

### 9.1 Agregar línea y cambiar cantidad

| Método | Ruta | Cuerpo |
|---|---|---|
| POST | `/sales/drafts/:id/items` | `productId`, `variantId?`, `petId?` + cantidad (abajo) + `presentationId?` |
| PATCH | `/sales/drafts/:id/items/:itemId` | cantidad (abajo) + `reason?` / `approval?` de siempre |
| POST | `/quotations/drafts/:id/items` | `productId`, `variantId?` + cantidad + `presentationId?` |
| PATCH | `/quotations/drafts/:id/items/:itemId/quantity` | cantidad |

La cantidad va en **exactamente uno** de:

| Campo | Qué es | Para quién |
|---|---|---|
| `quantity` | Entero ≥ 1. Unidades (producto normal), **gramos / mililitros** (granel por peso) o **paquetes** (línea de presentación) | Todos |
| `quantityKg` | Texto decimal en kg / l, hasta 3 decimales: `"0.4"` = 400 g | Solo granel por peso |
| `amountCents` | Monto en centavos («$20» = `2000`): gramos = piso(monto × 1000 ÷ precio por kg) (§2) | Solo granel por peso |

```json
POST /sales/drafts/:id/items
{ "productId": "uuid", "quantityKg": "0.4" }

POST /sales/drafts/:id/items
{ "productId": "uuid", "amountCents": 2000 }

POST /sales/drafts/:id/items
{ "productId": "uuid", "presentationId": "uuid", "quantity": 2 }
```

- **Por monto:** los gramos se calculan con el precio por kg **vigente de la línea antes de descuentos** (lista / escalonado que le toque). Si el precio cambia al recalcular (escalonado), se recalculan los gramos (hasta 3 vueltas). El total de la línea nunca pasa del monto pedido. La línea guarda `requestedAmountCents`. Ejemplo: $20 a $100/kg = 200 g, total $20.00; $20 a $70/kg = 285 g, total $19.95. *(agente)* Un cambio posterior de lista de precios **no** recalcula los gramos (lo pesado ya está pesado): el total puede moverse.
- **Juntar líneas:** dos líneas por peso del mismo producto se juntan (los gramos se suman). Una línea por monto **nunca** se junta con otra ni recibe otra (cada «$20» queda como su propia línea). Las líneas de presentación se juntan solo con la misma presentación. *(agente)*
- Cambiar la cantidad con `quantityKg` o `quantity` convierte una línea por monto en línea por peso (`requestedAmountCents: null`); con `amountCents` vuelve a ser por monto.
- El aviso de stock y el `422` por falta de stock del alta comparan **en unidad base** la suma de todas las líneas del producto / variante (peso + paquetes × cantidad base).
- Productos normales: siguen con `quantity` entero. **Cambio forzado:** un `quantity` fraccionario (`1.5`) ahora responde `400` en el alta (antes pasaba la validación y fallaba después); `quantity` deja de ser obligatorio porque un granel puede mandar `quantityKg` / `amountCents` en su lugar (si no viene ninguno: `400 QUANTITY_REQUIRED`).

### 9.2 Respuesta de cada línea (borrador, detalle, cotización)

Se agregan a cada línea (en el detalle de venta `GET /sales/:id`, en los borradores y en cotizaciones):

| Campo | Línea por peso | Línea de presentación | Producto normal |
|---|---|---|---|
| `quantity` | `400` (gramos) | `2` (paquetes) | `3` |
| `quantityScale` | `1000` | `1` | `1` |
| `displayUnit` | `"kg"` / `"l"` | `null` | `null` |
| `quantityDisplay` | `"0.400"` | `"2"` | `"3"` |
| `requestedAmountCents` | `2000` (por monto) o `null` | `null` | `null` |
| `presentation` | `null` | `{ id, name, baseQuantity, baseQuantityDisplay, displayUnit }` | `null` |
| `stockQuantity` / `stockQuantityDisplay` | `400` / `"0.400"` | `800` / `"0.800"` (paquetes × base) | `3` / `"3"` |
| `unitPriceCents` | precio **por kg / l** | precio **por paquete** | precio por unidad |
| `subtotalCents` | redondeo(precio × g ÷ 1000) | precio × paquetes | precio × cantidad |

- Mostrar «0.400 kg × $100.00/kg = $40.00» o «2 × Bolsa 400 g $40.00».
- `quantityScale` es una **foto** guardada en la línea: si después el producto regresa a unidades, las ventas viejas se siguen leyendo en kg.
- En el detalle de una venta, `reservedQuantity` y `stockShortageQuantity` (doc 70) van **en unidad base** (gramos; paquetes × base en presentaciones), igual que `stockQuantity`.
- El total de la venta / cotización (`subtotalCents`, `discountCents`, `totalCents`) ya usa el redondeo por kg.

### 9.3 Líneas de presentación

- `presentationId` en el alta: la presentación debe ser del producto (y de la variante si se manda `variantId`; si no, se usa la variante de la presentación). `quantity` = número de paquetes. `quantityKg` / `amountCents` → `400 PRESENTATION_QUANTITY_INVALID`.
- Precio por paquete = `fixedPriceCents` o el precio PUBLICO por kg × cantidad base (doc §4.2). *(agente)* Las listas de precios y escalonados **no** aplican a las presentaciones; el precio se actualiza al recalcular si cambia la presentación o el PUBLICO. Se puede poner un precio personalizado por paquete (`PATCH …/price` con `customPriceCents`); con `priceListId` → `422 PRESENTATION_PRICE_LIST_NOT_SUPPORTED`. `GET /sales/drafts/:id/items/:itemId/available-prices` devuelve `prices: []` para estas líneas.
- Al cobrar descuenta `paquetes × cantidad base` gramos del producto padre (lotes FEFO, kardex `SALE` en gramos con `quantityScale: 1000`); cancelar regresa los mismos gramos. Apartados (doc 70) igual, en gramos.
- La línea guarda el nombre y la cantidad base como foto: editar o archivar la presentación después no cambia la venta.

### 9.4 Errores nuevos

Formato `{ statusCode, code, message }` (como §3.3):

| Código | HTTP | Cuándo |
|---|---|---|
| `QUANTITY_REQUIRED` | 400 | No vino `quantity`, `quantityKg` ni `amountCents` |
| `QUANTITY_AMBIGUOUS` | 400 | Vino más de uno |
| `QUANTITY_INVALID` | 400 | `quantity` no es entero ≥ 1 |
| `PRODUCT_NOT_BULK` | 400 | `quantityKg` / `amountCents` para un producto (o línea) que no es granel por peso |
| `BULK_QUANTITY_INVALID` | 400 | `quantityKg` mal escrito, con más de 3 decimales o `0` |
| `PRESENTATION_QUANTITY_INVALID` | 400 | `quantityKg` / `amountCents` en una línea de presentación |
| `BULK_AMOUNT_TOO_SMALL` | 422 | El monto no alcanza ni 1 g / ml al precio actual (body: `amountCents`, `pricePerKgCents`) |
| `BULK_AMOUNT_UNPRICED` | 422 | El producto no tiene precio por kg para vender por monto |
| `PRESENTATION_NOT_FOUND` | 404 | No existe o es de otro producto / variante |
| `PRESENTATION_ARCHIVED` | 422 | La presentación está archivada |
| `PRESENTATION_PRICE_LIST_NOT_SUPPORTED` | 422 | Lista de precios en una línea de presentación |

La validación del cuerpo (campos desconocidos, `amountCents` no entero, `quantityKg` con formato inválido) sigue respondiendo el `400` estándar del pipe.

### 9.5 Promociones

- **«Lleva X paga Y» (`BUY_X_GET_Y`)**: crearla o editarla con un objetivo `PRODUCTS` / `VARIANTS` de un producto a granel → `400` con `error: "PROMOTION_BULK_NOT_SUPPORTED"` (formato de errores de promociones). Si llega por categoría o marca, no se aplica a las líneas por peso. *(agente)* `ADVANCED` («compra X lleva Y») tampoco cuenta ni premia líneas por peso.
- **Porcentaje y monto** sí funcionan. Un descuento por **monto** es por unidad como siempre; en una línea por peso la unidad es el kg / l («$5 menos por kg»). Igual el descuento manual y el global por monto. *(agente)*
- Para el cupo de una promoción (`maxProductUnits`) una línea por peso cuenta como **1 unidad** y nunca se aplica parcial. *(agente)*
- El mínimo de compra y el descuento al total usan los importes ya redondeados por kg.

### 9.6 Cotizaciones

- Mismas reglas que el POS (§9.1–§9.3), sin revisar stock. Respuesta de cada línea con los campos de §9.2.
- **Convertir a venta** (`POST /quotations/:id/convert-to-sale`): las líneas pasan tal cual (gramos siguen en gramos, paquetes en paquetes, el monto pedido se conserva); la revisión de stock usa la unidad base. Convertir una venta en cotización (`POST /quotations/from-sale/:saleId`) también conserva las líneas.

### 9.7 Tickets y PDF

- Ticket y PDF A4 de la venta y PDF de la cotización imprimen «0.400 kg × $100.00/kg» y el importe redondeado por kg; las líneas de presentación imprimen el nombre de la presentación junto a la variante («Pollo · Bolsa 400 g»). Productos normales: sin cambios.
- El PDF del reporte del vendedor imprime los regalos por peso como «(0.400 kg)» con su valor redondeado.

### 9.8 Reporte del vendedor (`GET /analytics/sales/sellers/:sellerUserId/report`)

*(agente)* Los gramos nunca se suman a unidades:

- `topProducts` agrupa por producto, variante **y escala**: un producto que se vendió en unidades y luego a granel dentro del periodo sale en **dos filas**. En la fila de granel `quantity` va en gramos (líneas por peso + paquetes × cantidad base); el orden compara `quantity ÷ quantityScale` (1.25 kg cuenta como 1.25). `netSalesCents` ya usa el redondeo por kg.
- **Cambio forzado del contrato v1** (solo se agregan campos): cada fila de `topProducts` y de `zeroPriceLines` trae `quantityScale`, `displayUnit` y `quantityDisplay`.

## 10. Recepción, traspasos, catálogo y chatbot (T3, **en desarrollo**)

Contrato previsto:

- **Recepción de compras (doc 69) y traspasos (doc 71):** para productos a granel aceptan cantidades decimales en kg / l (hasta 3 decimales) y las convierten a gramos; los productos normales siguen solo con enteros. Mientras T3 no esté, **no reciban ni traspasen productos a granel**: la cantidad entera se tomaría como gramos.
- **Catálogo público y chatbot:** muestran el stock disponible en kg / l y aceptan cantidades decimales en kg para productos a granel. Mientras T3 no esté, **no vendan granel por el chatbot**: su cantidad entera se tomaría como gramos.

## 11. Notas para el frontend

- Mostrar siempre `quantityDisplay` + `displayUnit`; no dividir entre 1000 en el cliente (salvo el `delta` del kardex, §3.2).
- En el formulario de producto, ofrecer «Vender a granel» solo si la unidad es `KILOGRAMO` o `LITRO` y el producto no es servicio. Antes de convertir, mostrar qué va a pasar («12 kg pasan a 12.000 kg; el precio queda por kg»).
- Si la respuesta es `BULK_CONVERSION_BLOCKED`, listar los `blockers` con un texto por `kind` (§3.4).
- Para presentaciones, el campo de cantidad puede pedir kg con decimales y mandar `baseQuantityKg`.
- Etiquetas de precio de un producto a granel: «$80.00 / kg».

## 12. Decisiones por confirmar con el dueño *(agente)*

1. **Opción (b) del análisis:** sin cambiar tipos de columnas; las cantidades del granel son enteros en gramos / mililitros con `quantityScale` 1000.
2. **Conversión bloqueada** (en vez de reescribir documentos) mientras haya borradores, cotizaciones abiertas, pedidos por reposición, apartados, faltantes, traspasos sin cerrar u órdenes de compra con pendiente (§3.4).
3. **Regresar a unidades** solo si todo (stock, lotes, variantes, mínimos, escalonados y cantidad del catálogo) es un número entero de kg / l; si no, `409` con el detalle.
4. **Cancelar una venta cobrada antes de un cambio de unidad** devuelve el stock convertido a la escala actual; de granel a unidades se redondea a la unidad más cercana (mitad hacia arriba).
5. Los movimientos `UNIT_CONVERSION` guardan `delta` = valor nuevo − valor anterior (no es una entrada ni salida física).
6. Presentaciones: precio fijo > 0 opcional, si no, calculado con el precio PUBLICO; archivar en vez de borrar; las archivadas siguen ocupando su SKU y código de barras.
7. Solo `KILOGRAMO` y `LITRO`; `GRAMO` queda en escala 1.
8. (T2) Por monto: piso de gramos al precio vigente antes de descuentos; un cambio posterior de lista no recalcula los gramos; cada línea por monto queda separada (§9.1).
9. (T2) Presentaciones: precio fijo o PUBLICO × cantidad base, sin listas ni escalonados; precio personalizado por paquete permitido (§9.3).
10. (T2) Descuentos por monto en líneas por peso son por kg / l; una línea por peso cuenta como 1 unidad del cupo de una promoción; `ADVANCED` también ignora las líneas por peso (§9.5).
11. (T2) Reporte del vendedor: filas separadas por escala, cantidades de granel en gramos con `quantityDisplay` (§9.8).
