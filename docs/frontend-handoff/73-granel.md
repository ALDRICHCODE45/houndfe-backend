# 73 — Venta a granel: productos por kg / l y presentaciones

**Estado:** backend T1, T2, T3 y los arreglos de T4 implementados en la rama `feat/bulk-selling` (sin merge). T1: marcar un producto como granel y regresarlo a unidades (conversión del stock), precio por kg / l, presentaciones («armar presentaciones») y campos de visualización en las lecturas de producto, POS e inventario. T2: venta en el POS y cotizaciones por kg o por monto, líneas de presentación, tickets y PDF, guardia de «lleva X paga Y» y reporte del vendedor (§9). T3: recepción de compras y traspasos con kg decimales, ajuste de inventario con `deltaKg`, catálogo público y chatbot en kg, envíos y resumen de entrega con el redondeo por kg (§10). **Huecos de lectura (rama `fix/bulk-read-gaps`, sin migraciones, solo se agregan campos):** presentaciones en el catálogo POS y en `GET /search` (§5.1, §5.2), banderas de granel en los resultados de búsqueda, textos `*Display` de apartado / faltante en las líneas de venta (§9.2) y de saldos en el kardex (§3.2). **Decisión del dueño L4 (2026-12-09, rama `feat/owner-decisions-1209`):** (a) los paquetes sin precio fijo se calculan con el precio por kg de la lista de la venta / cotización (la del cliente o la elegida en el borrador), no solo PUBLICO (§4.2, §9.3); (b) «lleva X paga Y» y `ADVANCED` sobre paquetes, eligiendo el paquete con `presentationId` en el objetivo (§9.5.1). Migraciones: `20261227000000_bulk_selling_enums`, `20261227000100_bulk_selling_storage`, `20261228000000_bulk_selling_lines` (T2), `20261229000000_bulk_selling_receiving_transfers` (T3) y `20270103000000_promotion_presentation_targets` (L4).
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
- **Regla para enviar:** los endpoints existentes que reciben cantidades enteras (ajustes de inventario, alta de variantes, stock inicial, mínimos) las reciben **en unidad base** para un producto a granel: 12.4 kg = `12400`. El POS y las cotizaciones aceptan además kg decimales o un monto (§9); el ajuste de inventario acepta además `deltaKg` (§10.3). **Excepción (T3):** en la recepción de compras, los traspasos, el carrito del catálogo y el chatbot, la `quantity` de un producto a granel va **en kg / l** (decimal, hasta 3 decimales; `2` = 2 kg) y las respuestas la regresan en gramos con su texto (§10).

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
- **Textos de saldo (huecos de lectura):** cada movimiento trae además `balanceAfterDisplay` y `productBalanceAfterDisplay`, calculados con el `quantityScale` **del propio movimiento** (la foto, no la escala de hoy): `"4.600"` con escala 1000, `"9"` con escala 1 (siempre presentes, igual que los demás `*Display`). También en `movement` de la respuesta de `POST /inventory/adjustments`. El `delta` sigue sin texto (dividir entre `quantityScale`).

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
- **Lecturas sin lista (L4):** este `priceCents` es siempre el de **PUBLICO**, porque estas rutas no tienen venta ni cliente: `GET /products/:id/presentations`, `presentations` del detalle de producto, el catálogo POS (`GET /sales/pos-catalog…`, §5.1, no recibe lista) y `GET /search` (§5.2). Sirve como etiqueta de referencia. **El precio que se cobra** es el de la línea (`unitPriceCents`) después de agregarla: ahí ya se usa la lista de la venta (§9.3). Con precio fijo, las dos cifras son iguales.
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
- `GET /sales/pos-catalog` y `GET /sales/pos-catalog/:productId`: `soldInBulk`, `quantityScale`, `displayUnit` en el producto; los textos dentro de cada bloque `stock` (del producto y de cada variante); `presentations` y `matchedPresentation` (§5.1).
- `GET /search` (grupo `products`): `kind`, `soldInBulk`, `quantityScale`, `displayUnit`, `stockDisplay` en cada fila, y filas de presentación (§5.2).
- `GET /inventory/products/:id/stock`: `product` trae `soldInBulk`, `quantityScale`, `displayUnit` y los textos; también `untracked.quantityDisplay`, `lots[].quantityDisplay` y en cada variante `quantityDisplay`, `stockOnHandDisplay`, `reservedTotalDisplay`.
- `GET /inventory/movements`: cada movimiento trae `quantityScale` (§3.2).

### 5.1 Presentaciones en el catálogo POS (huecos de lectura)

`GET /sales/pos-catalog` y `GET /sales/pos-catalog/:productId` piden **`read:Sale`** (no `read:Product`), así que un cajero sin permiso de productos puede vender por presentación leyendo de aquí en vez de `GET /products/:id/presentations`.

Cada producto trae (todos los productos; `[]` / `null` si no aplica):

| Campo | Qué es |
|---|---|
| `presentations` | Las presentaciones **activas**, en orden de `position`, con **el mismo formato que §4.2** (`id`, `productId`, `variantId`, `name`, `baseQuantity`, `baseQuantityDisplay`, `displayUnit`, `fixedPriceCents`, `priceCents` = precio por paquete, `priceSource`, `sku`, `barcode`, `position`, `archivedAt: null`, `createdAt`, `updatedAt`). Las archivadas nunca aparecen. Con `inStock=true`, la presentación de una variante sale solo si su variante sale |
| `matchedPresentation` | Solo en la búsqueda (`q`): la presentación cuyo código de barras (incluido el gemelo UPC-A ↔ EAN-13) o SKU (sin espacios, sin distinguir mayúsculas) es **igual** a `q`. Mismo formato. `null` si `q` no es el código de una presentación, y siempre `null` en `GET /sales/pos-catalog/:productId` |

- **Búsqueda:** `q` encuentra además el producto por el SKU o el código de barras (contiene, o el gemelo UPC-A ↔ EAN-13 exacto) de una presentación **activa**. Escanear «Bolsa 400 g» devuelve su producto con `matchedPresentation` lleno: el POS agrega directo `POST /sales/drafts/:id/items { productId, presentationId: matchedPresentation.id, quantity: 1 }` (más `variantId` si `matchedPresentation.variantId` no es `null`).
- El precio por paquete usa el precio PUBLICO por kg del producto (o de la variante de la presentación, con el del producto si la variante no tiene uno propio), igual que §4.2. El catálogo POS no recibe lista de precios: si la venta tiene lista (o cliente con lista), el precio real del paquete calculado es el `unitPriceCents` de la línea al agregarla (§9.3, L4).

### 5.2 Presentaciones y banderas en `GET /search` (huecos de lectura)

El grupo `products` (pide `read:Product`, sin cambios) agrega a **cada** fila en `meta`:

| Campo | Producto / variante | Presentación |
|---|---|---|
| `kind` | `"PRODUCT"` (también la fila padre de variantes) / `"VARIANT"` | `"PRESENTATION"` |
| `presentationId` | `null` | id de la presentación |
| `soldInBulk`, `quantityScale`, `displayUnit` | Del producto (§5) | Del producto padre |
| `stockDisplay` | Texto de `stock` (`"5.000"` / `"7"`; `null` si `stock` es `null`) | Igual, del stock del padre |
| `presentation` | `null` | `{ id, name, baseQuantity, baseQuantityDisplay, displayUnit, priceCents, priceSource }` |

Fila de presentación (`kind: "PRESENTATION"`):

- `id` = id de la presentación; `title` = «Producto — Presentación» («Producto — Variante — Presentación» si descuenta de una variante); `subtitle` = marca · SKU de la presentación; `match` = `{ field: "barcode" | "sku", value }` cuando el acierto fue por código.
- `meta.productId` = producto padre; `meta.variantId` = variante de la que descuenta (o `null`); `meta.priceCents` = **precio por paquete**; `meta.sku` / `meta.barcode` = los de la presentación; `meta.stock` = stock del padre (o de la variante) **en unidad base**; `meta.addable` = `true` solo si cabe al menos un paquete completo (`stock ≥ baseQuantity`) o el producto no lleva stock; `meta.hasVariants: false`.
- Aparece cuando una presentación **activa** de un producto a granel del POS coincide por SKU o código de barras, o por «nombre del producto + nombre de la presentación» cuando el nombre del producto solo no coincide («croqueta» da el producto; «croqueta bolsa» da la presentación). Las archivadas nunca aparecen.
- **`exact`:** escanear el código de barras de una presentación (UPC-A ↔ EAN-13 incluido) o su SKU exacto responde `exact: { scope: "products", item: <fila de presentación> }`.

```json
{
  "id": "uuid-presentacion",
  "title": "Croqueta granel — Bolsa 400 g",
  "subtitle": "CROQ-400",
  "match": { "field": "barcode", "value": "0012345678912" },
  "meta": {
    "kind": "PRESENTATION",
    "productId": "uuid-producto",
    "variantId": null,
    "presentationId": "uuid-presentacion",
    "sellInPos": true,
    "stock": 5000,
    "stockDisplay": "5.000",
    "addable": true,
    "priceCents": 4000,
    "sku": "CROQ-400",
    "barcode": "0012345678912",
    "brand": null,
    "isService": false,
    "hasVariants": false,
    "soldInBulk": true,
    "quantityScale": 1000,
    "displayUnit": "kg",
    "presentation": {
      "id": "uuid-presentacion",
      "name": "Bolsa 400 g",
      "baseQuantity": 400,
      "baseQuantityDisplay": "0.400",
      "displayUnit": "kg",
      "priceCents": 4000,
      "priceSource": "COMPUTED"
    }
  }
}
```

Con `soldInBulk` en cada fila el POS ya no necesita `GET /products/:id` antes de agregar un escaneo: `soldInBulk: true` y `kind` distinto de `"PRESENTATION"` → abrir el diálogo Peso / Monto / Presentación; `kind: "PRESENTATION"` → agregar el paquete directo.

## 6. Permisos

No hay permisos nuevos: convertir y editar presentaciones usa `update:Product`; leer, `read:Product`. Para vender, el POS lee las presentaciones del catálogo POS con `read:Sale` (§5.1); `GET /products/:id/presentations` sigue pidiendo `read:Product`.

## 7. Lo que sigue igual

- Productos normales: mismas cantidades, mismos precios, mismas reglas. Solo campos nuevos en las respuestas.
- Lotes, pedidos por reposición, mínimos y alertas de stock bajo funcionan en unidad base para el granel (el mínimo se convierte junto con el stock, así que la alerta sigue funcionando igual).
- El ajuste de inventario (`POST /inventory/adjustments`) sigue recibiendo enteros (`delta`): para granel, en gramos / mililitros; o bien `deltaKg` en kg / l (§10.3).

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
- En el detalle de una venta, `reservedQuantity` y `stockShortageQuantity` (doc 70) van **en unidad base** (gramos; paquetes × base en presentaciones), igual que `stockQuantity`. **Huecos de lectura:** cada línea del detalle (`GET /sales/:id`) trae además `reservedQuantityDisplay` y `stockShortageQuantityDisplay`, con la misma regla que `stockQuantityDisplay`: 3 decimales en líneas por peso **y** de presentación (`"0.800"`), el entero en productos normales (`"2"`); siempre presentes (`"0.000"` / `"0"` sin apartado ni faltante). Mostrar con `displayUnit` del producto (en una línea de presentación, `presentation.displayUnit`).
- El total de la venta / cotización (`subtotalCents`, `discountCents`, `totalCents`) ya usa el redondeo por kg.

### 9.3 Líneas de presentación

- `presentationId` en el alta: la presentación debe ser del producto (y de la variante si se manda `variantId`; si no, se usa la variante de la presentación). `quantity` = número de paquetes. `quantityKg` / `amountCents` → `400 PRESENTATION_QUANTITY_INVALID`.
- **Precio por paquete (L4, decisión del dueño 2026-12-09):**
  - **Con precio fijo** (`fixedPriceCents`): ese precio, **para todas las listas** y todos los clientes.
  - **Sin precio fijo:** redondeo (precio por kg **de la lista de la venta** × cantidad base ÷ 1000), mitad hacia arriba. La lista de la venta es la misma que usan las líneas normales: la del cliente asignado o la que el cajero eligió en el borrador (`PUT /sales/drafts/:id/price-list`); sin ninguna, PUBLICO. Ejemplo: PUBLICO $100.00/kg, MAYOREO $80.00/kg → «Bolsa 400 g» = $40.00 en PUBLICO y $32.00 para un cliente MAYOREO.
  - Si la lista no tiene precio (o tiene $0) para el producto, se usa PUBLICO (igual que una línea normal). Presentación de variante: el precio de la variante en esa lista; si no lo tiene, su PUBLICO propio; si la variante no tiene precio propio, el del producto en la lista y luego el PUBLICO del producto.
  - *(agente)* **Sin escalonados:** se usa el **precio base** por kg de la lista; los escalonados («desde 5 kg») no aplican a los paquetes, así el precio por paquete no cambia con cuántos paquetes lleva.
  - **Se recalcula** al cambiar la lista de la venta o el cliente (asignar, cambiar o quitar), al cambiar la presentación o los precios de la lista, y al cobrar (si el precio cambió entre la vista y el cobro: el `409 PRICE_OUT_OF_DATE` de siempre). Una línea con precio personalizado o descuento manual no se recalcula.
  - Se puede poner un precio personalizado por paquete (`PATCH …/price` con `customPriceCents`); con `priceListId` (lista **por línea**) sigue siendo `422 PRESENTATION_PRICE_LIST_NOT_SUPPORTED`: el paquete sigue la lista **de la venta**. `GET /sales/drafts/:id/items/:itemId/available-prices` devuelve `prices: []` para estas líneas.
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

- **«Lleva X paga Y» (`BUY_X_GET_Y`)**: crearla o editarla con un objetivo `VARIANTS` de un producto a granel, o `PRODUCTS` de un producto a granel **sin `presentationId`**, → `400` con `error: "PROMOTION_BULK_NOT_SUPPORTED"` (formato de errores de promociones): son objetivos que solo se podrían cumplir por peso o por monto. **Sobre paquetes sí se permite (L4):** ver §9.5.1. **Exactamente dos endpoints** lo devuelven:
  - `POST /promotions` (`create:Promotion`; `src/promotions/promotions.controller.ts:48` → `PromotionsService.create`, revisión en `src/promotions/promotions.service.ts:142`);
  - `PATCH /promotions/:id` (`update:Promotion`; `promotions.controller.ts:73` → `PromotionsService.update`, `promotions.service.ts:235`), revisando los `targetItems` resultantes (los enviados o, si no se mandan, los que ya tenía), solo si la promoción es `BUY_X_GET_Y`.
  - La regla vive en `assertNoBulkBuyXGetYTargets` (`promotions.service.ts`). Cuerpo (`DomainExceptionFilter`): `{ "statusCode": 400, "error": "PROMOTION_BULK_NOT_SUPPORTED", "message": "BUY_X_GET_Y promotions cannot target products sold in bulk", "timestamp": "…" }` — el código va en `error`, no en `code`. Activar / terminar / borrar (`PATCH …/activate`, `…/end`, lotes) no lo revisan. Si llega por categoría o marca, no se aplica a las líneas por peso (los paquetes del producto sí cuentan como piezas). *(agente)* `ADVANCED` («compra X lleva Y») tampoco cuenta ni premia líneas por peso.
- **Porcentaje y monto** sí funcionan. Un descuento por **monto** es por unidad como siempre; en una línea por peso la unidad es el kg / l («$5 menos por kg»). Igual el descuento manual y el global por monto. *(agente)*
- Para el cupo de una promoción (`maxProductUnits`) una línea por peso cuenta como **1 unidad** y nunca se aplica parcial. *(agente)* Una línea de paquetes cuenta **paquetes** (como piezas; en «lleva X paga Y» se consumen los paquetes premiados).
- El ahorro de una promoción por monto en una línea por peso (el que se compara al cobrar para detectar un cupo que cambió, y el `discountCents` de `droppedAdjustments` al pasar una venta a cotización, §9.6) es la diferencia de los dos importes redondeados por kg, nunca descuento × gramos: $5.00/kg menos en 0.400 kg = $2.00 (T4).
- El mínimo de compra y el descuento al total usan los importes ya redondeados por kg.

### 9.5.1 Promos sobre paquetes (L4)

Decisión del dueño (2026-12-09): «BUY_X_GET_Y permitido para paquetes (contando paquetes como piezas); se sigue rechazando para líneas por peso o por monto».

**Cómo se elige un paquete en la promo:** con un objetivo de tipo `PRODUCTS` cuyo `targetId` es el **producto** a granel y con el campo nuevo **`presentationId`** = el id de la presentación (el `id` de §4.2 / `presentations[].id` del catálogo POS / `meta.presentationId` de `GET /search`). Es decir, `productId` + `presentationId`. No hay tipo de objetivo nuevo.

```json
POST /promotions
{
  "title": "2×1 Bolsa 400 g",
  "type": "BUY_X_GET_Y",
  "method": "AUTOMATIC",
  "buyQuantity": 1,
  "getQuantity": 1,
  "getDiscountPercent": 100,
  "appliesTo": "PRODUCTS",
  "targetItems": [
    { "targetType": "PRODUCTS", "targetId": "<productId>", "presentationId": "<presentationId Bolsa 400 g>" }
  ]
}
```

`ADVANCED`: el mismo campo en `buyTargetItems[]` / `getTargetItems[]`, con `buyTargetType` / `getTargetType` = `"PRODUCTS"`:

```json
{
  "type": "ADVANCED",
  "buyQuantity": 2, "getQuantity": 1, "getDiscountPercent": 100,
  "buyTargetType": "PRODUCTS",
  "buyTargetItems": [{ "targetId": "<productId>", "presentationId": "<presentationId>" }],
  "getTargetType": "PRODUCTS",
  "getTargetItems": [{ "targetId": "<collarId>" }]
}
```

Reglas:

| Caso | Resultado |
|---|---|
| `BUY_X_GET_Y` / `ADVANCED` con `presentationId` de una presentación activa del producto `targetId` | `201`. Se pueden poner varios paquetes (del mismo producto o de otros) en la misma promo |
| `BUY_X_GET_Y` con `targetType: "PRODUCTS"` de un producto a granel **sin** `presentationId`, o `"VARIANTS"` de un producto a granel | `400 PROMOTION_BULK_NOT_SUPPORTED` (aunque otro objetivo de la misma promo sí traiga paquete) |
| `presentationId` con otro tipo de objetivo (`VARIANTS`, `CATEGORIES`, `BRANDS`), en `PRODUCT_DISCOUNT` / `ORDER_DISCOUNT`, de otro producto, inexistente o archivada | `400 PROMOTION_PRESENTATION_TARGET_INVALID` (mismo formato: el código en `error`) |
| `presentationId` que no es UUID o campo desconocido | `400` estándar del pipe |

- **Venta (POS y cotizaciones):** un objetivo con `presentationId` cuenta y premia **solo** las líneas de esa presentación; `quantity` de la línea = paquetes = piezas. 2×1 en «Bolsa 400 g» con 2 bolsas de $40.00 → $40.00 de descuento en esa línea. Nunca toca las líneas por peso / monto del mismo producto ni las de otra presentación.
- Para presentaciones de variante también se usa `targetType: "PRODUCTS"` + el producto + `presentationId` (la variante ya va en la presentación).
- **Respuesta** (`POST`, `GET` lista y detalle, `PATCH`): los objetivos de paquete traen `presentationId` y, para mostrar, `presentationName`, `baseQuantity` (unidad base) y `productName`. Los demás objetivos **no** traen estos campos (sin cambios).
- **Editar:** `PATCH /promotions/:id` sin `targetItems` conserva los objetivos de paquete (también si la presentación se archivó después). Mandar `targetItems` los reemplaza: hay que volver a incluir `presentationId`.
- Una presentación archivada sigue contando en las promos que ya la tenían (las líneas que ya estaban en un borrador), pero no se puede agregar a una promo nueva.
- `ADVANCED` sin `presentationId` sobre un producto a granel sigue permitido: cuenta todos los paquetes del producto como piezas y nunca las líneas por peso. Categoría / marca: igual (paquetes sí, peso no).
- `ADVANCED`: dos paquetes **distintos** del mismo producto pueden ir uno en BUY y otro en GET; el producto completo en un lado y uno de sus paquetes en el otro es `400 advanced_overlapping_targets`.
- El chatbot y el catálogo público no venden paquetes, así que estas promos nunca aplican ahí.

### 9.6 Cotizaciones

- Mismas reglas que el POS (§9.1–§9.3), sin revisar stock. Respuesta de cada línea con los campos de §9.2.
- Los paquetes calculados usan la lista de la cotización (la del cliente o `PUT /quotations/drafts/:id/price-list`), igual que §9.3 (L4); los de precio fijo quedan fijos.
- **Convertir a venta** (`POST /quotations/:id/convert-to-sale`): las líneas pasan tal cual (gramos siguen en gramos, paquetes en paquetes, el monto pedido se conserva); la revisión de stock usa la unidad base. La venta hereda la lista de la cotización, así que un paquete calculado queda al mismo precio. Convertir una venta en cotización (`POST /quotations/from-sale/:saleId`) también conserva las líneas.

### 9.7 Tickets y PDF

- Ticket y PDF A4 de la venta y PDF de la cotización imprimen «0.400 kg × $100.00/kg» y el importe redondeado por kg; las líneas de presentación imprimen el nombre de la presentación junto a la variante («Pollo · Bolsa 400 g»). Productos normales: sin cambios.
- El PDF del reporte del vendedor imprime los regalos por peso como «(0.400 kg)» con su valor redondeado.

### 9.8 Reporte del vendedor (`GET /analytics/sales/sellers/:sellerUserId/report`)

*(agente)* Los gramos nunca se suman a unidades:

- `topProducts` agrupa por producto, variante **y escala**: un producto que se vendió en unidades y luego a granel dentro del periodo sale en **dos filas**. En la fila de granel `quantity` va en gramos (líneas por peso + paquetes × cantidad base); el orden compara `quantity ÷ quantityScale` (1.25 kg cuenta como 1.25). `netSalesCents` ya usa el redondeo por kg.
- **Cambio forzado del contrato v1** (solo se agregan campos): cada fila de `topProducts` y de `zeroPriceLines` trae `quantityScale`, `displayUnit` y `quantityDisplay`.

## 10. Recepción, traspasos, catálogo y chatbot (T3)

Regla común: para un producto a granel la cantidad **que se envía** en estas rutas va en **kg / l** (número JSON o texto decimal, hasta 3 decimales: `1.25`, `"1.250"`, `2` = 2 kg) y el backend la guarda en gramos / mililitros. Las respuestas traen la cantidad entera en unidad base con `quantityScale`, `displayUnit` y su texto `*Display` (regla de §1). Los productos normales siguen solo con enteros y sus respuestas no cambian (salvo campos nuevos donde se indica).

### 10.1 Recepción de compras (doc 69)

- `POST /procurement/goods-receipts`: en una línea de producto a granel, `quantity` y `lots[].quantity` van en kg / l. La suma de los lotes se compara en gramos (`LOTS_QUANTITY_MISMATCH`).
- **Líneas de la OC** (`GET /procurement/purchase-orders/:id` y toda respuesta que devuelve la OC): cada línea trae `soldInBulk`, `quantityScale` y `displayUnit`, leídos del producto en vivo como `useLotsAndExpirations` (doc 69 §2). Con eso el formulario de recepción sabe qué líneas van en kg / l sin `GET /products/:id`.
- **Contra una orden de compra:** las líneas de la OC ya guardan kg decimales; la recepción compara kg contra lo pendiente y la OC avanza en kg (`receivedQuantity: "1.25"`). El excedente (`overReceiptQuantity`) se guarda en gramos.
- **Costo por kg:** `unitCost.amount` de una línea a granel es **por kg / l**. `subtotalCents` = monto × kg exacto, redondeado una vez (ejemplo: $80.00/kg × 1.250 kg = $100.00). `unitCostNetCents`, `previousCostNetCents`, `newCostNetCents` y el costo del producto son **por kg / l**. `WEIGHTED_AVERAGE` pondera con gramos de los dos lados: 2 kg a $60.00/kg + 1.250 kg a $80.00/kg → $67.69/kg.
- **Respuesta** (cada línea; solo se agregan campos): `receivedQuantity` y `overReceiptQuantity` en unidad base, `quantityScale` (foto de la escala al recibir), `displayUnit`, `receivedQuantityDisplay` (`"1.250"` / `"3"`), `overReceiptQuantityDisplay`; cada lote trae `quantityDisplay`.
- **Productos normales:** una fracción sigue respondiendo `400 RECEIPT_DECIMAL_QUANTITY_UNSUPPORTED`, igual que una línea de OC con cantidad decimal; un 4º decimal responde ese código para cualquier producto. **Cambio forzado:** la fracción ya no se rechaza al leer el cuerpo sino al conocer el producto, así que una fracción de un producto inexistente ahora responde `404 NOT_FOUND`.
- **Cancelar una recepción** (`POST …/reverse`) quita exactamente lo que entró, en la escala guardada en la línea. Si el producto cambió de unidad después: de unidades a granel se convierte (2 piezas → 2000 g); si no da un número entero (1.250 kg → unidades) responde `409 RECEIPT_SCALE_MISMATCH` y **no cambia nada**. Los `shortages[]` de `RECEIPT_STOCK_CONSUMED` van en unidad base y traen `quantityScale`, `displayUnit`, `requiredDisplay` y `availableDisplay` (doc 69 §3.2).

### 10.2 Traspasos (doc 71)

- **Borrador** (`POST /inventory/transfers`, `PUT …/draft`): en una línea de producto a granel `quantity` y `lots[].quantity` van en kg / l; se guardan en gramos con la escala del producto como foto. Fracción en un producto normal: `400 TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED` (un 4º decimal, para cualquiera).
- **Respuesta** (cada línea, solo se agregan campos): `quantity` en unidad base, `quantityScale`, `displayUnit`, `quantityDisplay`, `untrackedQuantityDisplay`, `receivedQuantityDisplay`, `shortageQuantityDisplay`, `surplusQuantityDisplay`; `sentLots[].quantityDisplay`. `requestedLots[].quantity` va en unidad base, con `requestedLots[].quantityDisplay`.
- **Faltantes al enviar** (`409 TRANSFER_INSUFFICIENT_STOCK`): cada `shortages[]` trae `required` / `available` en unidad base más `quantityScale`, `displayUnit`, `requiredDisplay` y `availableDisplay` (doc 71 §3.2), también cuando la línea pidió lotes a mano (`lotId`).
- **Recibir** (`POST …/receive`): `receivedQuantity` de una línea a granel va en kg / l. La vista previa (`GET …/receive-preview`) agrega `quantityScale`, `displayUnit`, `quantityDisplay`, `untrackedQuantityDisplay` y `lots[].quantityDisplay`.
- **Escala distinta en el destino** *(agente)*: si el producto destino (MATCH, PICK o el que ya tiene el código al copiar) no tiene la misma escala que la línea (granel contra unidades), la recepción responde `409 TRANSFER_SCALE_MISMATCH` con `details.mismatches` (cada línea que choca: `lineId`, `productId`, `destinationProductId`, escalas; doc 71 §9) y **no cambia nada**; la vista previa lo avisa con el warning `DESTINATION_SCALE_MISMATCH` (solo en la vista previa). Hay que convertir el producto destino o elegir otro. No se convierte en automático para nunca meter gramos como piezas.
- **Copiar (COPY)** un producto a granel crea la copia **a granel** (`soldInBulk`, escala 1000, mínimo y escalonados en gramos) y copia sus **presentaciones activas** (nombre, cantidad base, precio fijo, orden; SKU y código de barras solo si no están ocupados en el destino, si no `COPY_CODE_DROPPED`; la presentación de una variante se liga a la variante copiada con la misma combinación). Las archivadas no se copian. La revisión de códigos ocupados al copiar ahora también mira las presentaciones del destino.
- **Costo en el destino:** el costo de origen es por kg; el promedio pondera con gramos.
- **Cancelar un enviado / regresar faltante:** regresan los mismos gramos (escala de cada movimiento).
- **Cambio forzado:** `totalQuantity` del traspaso y la cantidad de los avisos (enviado / con diferencias) cuentan **1 por línea a granel** (nunca suman gramos con piezas).
- Al enviar, si la escala del producto cambió desde el borrador (no debería: la conversión se bloquea con traspasos abiertos, §3.4): `409 TRANSFER_SCALE_MISMATCH` con `details.mismatches` de todas esas líneas (`destinationProductId: null`), antes de revisar el stock.

### 10.3 Ajuste de inventario

`POST /inventory/adjustments` acepta **exactamente uno** de:

| Campo | Qué es |
|---|---|
| `delta` | Entero ≠ 0 en unidad base (como siempre; gramos en granel) |
| `deltaKg` | Texto decimal con signo, en kg / l, hasta 3 decimales, ≠ 0: `"-0.4"` = −400 g. Solo productos a granel |

- `deltaKg` en un producto que no es a granel: `400` con `error: "PRODUCT_NOT_BULK"`. Ambos campos, ninguno, `"0"`, más de 3 decimales o formato inválido: `400 MALFORMED`.
- **Ya implementado** (T3, en `main` desde el merge de granel): ruta `POST /inventory/adjustments` en `src/inventory/http/inventory.controller.ts:67` (`read:InventoryJournal` + `create:InventoryAdjustment`); lectura de `deltaKg` en `src/inventory/http/inventory-contract.ts:247-264`; rechazo `PRODUCT_NOT_BULK` en `src/inventory/http/inventory-commands.ts:231`. Cubierto por `src/inventory/http/inventory-http.integration.spec.ts:479`. Si dev no lo acepta, es un tema de despliegue, no de código.
- El movimiento del kardex y el stock de la respuesta van en gramos (con `quantityScale`).

### 10.4 Catálogo público

- Tarjetas y detalle de un producto a granel traen `soldInBulk: true`, `quantityScale: 1000` y `displayUnit`. Su `stockPresentation` (y la de cada variante) agrega `quantityScale`, `displayUnit`, `customQuantityDisplay` y, cuando existe `exactQuantity`, `exactQuantityDisplay` (`"2.400"`). Los productos normales **no cambian** (estos campos no aparecen).
- **Cantidad personalizada heredada (T4)** *(agente)*: la cantidad por defecto de la sucursal (`catalogStockPresentationDefaultCustomQty`, modo `CUSTOM_QUANTITY`) es un solo número para todo el catálogo; un producto a granel que la **hereda** la lee en **kg / l**: un `5` de la sucursal se muestra como `customQuantity: 5000`, `customQuantityDisplay: "5.000"` (5 kg). La cantidad propia del producto o de la variante (`onlineStockPresentationCustomQty`) ya está en gramos (§3.1) y no se toca. Los productos normales siguen mostrando el número tal cual.
- `POST /public/catalog/:slug/cart/validate`: `items[].quantity` acepta hasta 3 decimales (mínimo `0.001`; más decimales o `0` → `400`). Para granel es kg / l y el total de la línea es redondeo (precio por kg × gramos ÷ 1000) (0.75 kg a $80.00/kg = $60.00); la línea agrega `soldInBulk`, `baseQuantity` (gramos), `quantityDisplay` y `displayUnit`. Una fracción en un producto normal deja la línea `BLOCKED` con el código nuevo **`QUANTITY_INVALID`** (también en `warnings`).
- Las presentaciones no se venden por el catálogo en esta versión.

### 10.5 Chatbot

- `GET /chatbot-api/catalog/:productId/stock` y `GET /chatbot-api/catalog/search`: un producto a granel trae `soldInBulk`, `quantityScale` y `displayUnit`; su `stock` (y el de cada variante) trae `quantity` en gramos más `quantityScale`, `displayUnit` y `quantityDisplay` (`"2.000"`). Los productos normales no cambian.
- `POST /chatbot-api/pricing/evaluate-cart`, `POST /chatbot-api/sales`, `POST /chatbot-api/checkouts` y `POST /chatbot-api/shipping/quotes`: `quantity` de un producto a granel va en kg / l (hasta 3 decimales); `unitPriceCents` es **por kg / l**. El precio de la línea usa el redondeo por kg (nunca cantidad × precio). En evaluate-cart cada línea a granel regresa `quantity` como se mandó más `soldInBulk`, `baseQuantity` (gramos), `quantityDisplay` y `displayUnit`.
- Errores: fracción en un producto normal → `400 QUANTITY_INVALID`; cantidad a granel inválida (por ejemplo `0.0001`) → `400` (pipe) o `400 BULK_QUANTITY_INVALID`.
- La venta guarda la línea igual que el POS: gramos con `quantityScale: 1000` (§9.2), descuenta gramos del stock y sus totales usan el redondeo por kg. El historial de pedidos (`GET …/customers/by-phone/:phone/orders`) agrega a las líneas a granel `quantityScale`, `displayUnit`, `quantityDisplay` y `presentation`.
- Una línea que confirma un pedido por reposición (`backorderId`) manda la cantidad del pedido tal como está guardada (unidad base, gramos en granel; §10.7).
- Las presentaciones no se venden por el chatbot en esta versión.
- La cotización de envío guarda las líneas como se mandaron (kg) y la venta debe traer las mismas.

### 10.6 Envíos y resumen de entrega

- **Paquete** *(agente)*: el empaque de un producto a granel describe **1 kg / l**; una línea a granel viaja como kg completos redondeados hacia arriba (0.750 kg = 1 paquete). Aplica al POS (cotizar / cobrar pedidos) y al bot.
- **Apoyo de envío por pieza** *(agente)*: una línea por peso cuenta como **1 pieza** (precedente §9.5) en el POS y en el bot; los paquetes de una presentación cuentan como piezas.
- **Resumen de entrega** (correo de agradecimiento): `lineTotalCents` de una línea por peso usa el redondeo por kg. Cada línea agrega `quantityScale` y `quantityDisplay` («0.750 kg»).

### 10.7 Pedidos por reposición del chatbot (T4)

**Cambio de contrato del bot:** `POST /chatbot-api/backorders` de un producto a granel recibe `quantity` en **kg / l** (número JSON, hasta 3 decimales, `3` = 3 kg, `5.5` = 5.500 kg), igual que la venta del bot (§10.5). El backend la guarda en **gramos / mililitros** y todo lo demás trabaja en unidad base:

- La revisión de stock compara gramos: `409 STOCK_AVAILABLE_NOW` trae `availableToSell` en **gramos** (`4000` = 4 kg).
- `referencePriceCents` (y luego `currentPriceCents` / `finalPriceCents`) es **por kg / l**, con el escalonado que toque a los gramos guardados (5.5 kg alcanza un escalonado «desde 5 kg»). `expectedReferencePriceCents` también es por kg / l.
- Al llegar stock, el pedido se aparta por sus gramos al precio por kg de ese día: `finalPriceCents` = piso(total de la línea × 1000 ÷ gramos), así el total nunca pasa de lo que pagaría en mostrador.
- Para cobrarlo, la línea del checkout con `backorderId` manda la `quantity` **tal como viene en el pedido (gramos)** y `unitPriceCents` = `finalPriceCents` (por kg); la venta guarda la línea por peso (`quantityScale: 1000`) y su total usa el redondeo por kg (3000 g a $80.00/kg = $240.00).
- **Lecturas** (`POST` / `GET /chatbot-api/backorders/:id` / lista / cancelar): en un pedido de producto a granel, `quantity` va en gramos y se agregan `quantityScale: 1000`, `displayUnit` (`"kg"` / `"l"`) y `quantityDisplay` (`"3.000"`). Los productos normales **no cambian** (estos campos no aparecen). La escala es la del producto hoy (la conversión se bloquea mientras haya pedidos activos, §3.4).
- **Errores nuevos** (formato de pedidos por reposición, `{ statusCode, error, message }`): `400 QUANTITY_INVALID` = fracción para un producto normal (**cambio forzado:** antes era `400 INVALID_BACKORDER_REQUEST`); `400 BULK_QUANTITY_INVALID` = cantidad a granel con más de 3 decimales, `0` o demasiado grande. Un `0`, negativo o texto sigue siendo `400 INVALID_BACKORDER_REQUEST`.
- El idempotency hash usa la cantidad tal como se mandó (kg): repetir el mismo cuerpo responde el mismo pedido.
- Pendiente: los avisos del feed del bot (`backorder.reserved`, etc.) y las notificaciones siguen mandando `quantity` en unidad base, sin campos de visualización. La vista del POS (doc 26) tampoco trae los textos todavía.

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
6. Presentaciones: precio fijo > 0 opcional, si no, calculado con el precio por kg (PUBLICO en las lecturas; la lista de la venta al vender, L4, §9.3); archivar en vez de borrar; las archivadas siguen ocupando su SKU y código de barras.
7. Solo `KILOGRAMO` y `LITRO`; `GRAMO` queda en escala 1.
8. (T2) Por monto: piso de gramos al precio vigente antes de descuentos; un cambio posterior de lista no recalcula los gramos; cada línea por monto queda separada (§9.1).
9. ~~(T2) Presentaciones: precio fijo o PUBLICO × cantidad base, sin listas ni escalonados.~~ **Reemplazada por el dueño (L4, 2026-12-09):** precio fijo para todas las listas; sin precio fijo, precio base por kg de la lista de la venta / cotización (cliente o borrador) × cantidad base, con PUBLICO si la lista no tiene precio. *(agente)* Sin escalonados en paquetes; la lista por línea (`priceListId`) sigue sin aplicar. Precio personalizado por paquete permitido (§9.3). Las lecturas sin venta (presentaciones, detalle, catálogo POS, búsqueda) siguen mostrando PUBLICO (§4.2).
10. (T2) Descuentos por monto en líneas por peso son por kg / l; una línea por peso cuenta como 1 unidad del cupo de una promoción; `ADVANCED` también ignora las líneas por peso (§9.5). **L4 (dueño):** «lleva X paga Y» se permite sobre paquetes eligiéndolos con `targetType: "PRODUCTS"` + `targetId` del producto + `presentationId`; los paquetes cuentan como piezas (también en el cupo); sin `presentationId` sobre un producto a granel sigue el `400 PROMOTION_BULK_NOT_SUPPORTED` (§9.5.1). *(agente)* `presentationId` solo en `BUY_X_GET_Y` / `ADVANCED`.
11. (T2) Reporte del vendedor: filas separadas por escala, cantidades de granel en gramos con `quantityDisplay` (§9.8).
12. (T3) Recepción, traspasos, carrito del catálogo y chatbot reciben la cantidad de un producto a granel en kg / l (`2` = 2 kg), no en gramos (§10).
13. (T3) Un traspaso hacia un producto destino con otra escala se rechaza con `409 TRANSFER_SCALE_MISMATCH` en vez de convertirse (§10.2); la copia de un producto a granel copia sus presentaciones activas.
14. (T3) Cancelar una recepción hecha antes de un cambio de unidad convierte si da exacto y si no responde `409 RECEIPT_SCALE_MISMATCH` (§10.1).
15. (T3) En totales de traspaso, avisos y apoyo de envío por pieza una línea a granel cuenta como 1; el paquete de envío de un granel es por kg completo redondeado hacia arriba (§10.2, §10.6).
16. (T3) Presentaciones fuera del catálogo público y del chatbot en esta versión.
17. (T4) El bot pide los pedidos por reposición de un producto a granel en kg / l y se guardan en gramos; precios por kg; lecturas con `quantityDisplay` (§10.7).
18. (T4) La cantidad personalizada por defecto de la sucursal se lee en kg / l para un producto a granel que la hereda (§10.4).
19. (huecos de lectura) Las presentaciones activas viajan en el catálogo POS (`read:Sale`) en vez de abrir `GET /products/:id/presentations` a `read:Sale`; el escaneo de una presentación regresa su producto con `matchedPresentation` (§5.1). En `GET /search` la presentación es una fila propia con `kind: "PRESENTATION"` y `meta.priceCents` = precio por paquete (§5.2).
20. (huecos de lectura) `GET /search` también encuentra presentaciones por «producto + nombre de presentación»; una fila de presentación es `addable` solo si cabe un paquete completo.
21. (huecos de lectura) Los textos `reservedQuantityDisplay` / `stockShortageQuantityDisplay` y los de saldo del kardex siempre se mandan (también `"9"` en escala 1), con la regla de §1; el kardex usa la escala guardada en cada movimiento.
22. (huecos de lectura de compras) Las líneas de la OC llevan `soldInBulk` / `quantityScale` / `displayUnit` del producto en vivo (una línea con variante, los de su producto; sin producto, `false` / 1 / `null`). Los faltantes de `RECEIPT_STOCK_CONSUMED` y `TRANSFER_INSUFFICIENT_STOCK` traen escala, unidad y textos `requiredDisplay` / `availableDisplay`; `TRANSFER_SCALE_MISMATCH` nombra todas las líneas que chocan (§10.1, §10.2).
