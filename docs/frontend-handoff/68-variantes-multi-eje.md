# 68 · Variantes con varios ejes (Tamaño + Color + …) (backend, 2026-12-08)

Branch `feat/multi-axis-variants` (solo local: sin push, sin deploy). Specs de `odd/tasks/multi-axis-variants.md`: T1 (S1-S4, S6, S7), T2 (S5, edición de ejes) y T3 (S8 lecturas, S9 este documento). Es el requisito previo para importar productos de Pulpos, que tiene hasta 4 ejes (Tamaño, Color, Material, Estilo).

## Qué cambia en una frase

Un producto con variantes ya no tiene un solo eje: define una **lista ordenada de ejes con nombre libre**, y cada variante lleva **un valor por eje**. El nombre de la variante se arma solo con los valores en el orden de los ejes, separados por `" / "` (ej. «Chico / Azul»). Todo es **aditivo**: `option`/`value` siguen llegando (con el primer eje) y ningún consumidor actual se rompe.

## Reglas de negocio

- **S1 Ejes.** Nombre libre, máximo 50 caracteres. No se puede repetir dentro del producto, comparado sin distinguir mayúsculas ni acentos («Color» = «color» = «Cólor»). El FE **sugiere** Tamaño, Color, Material y Estilo, pero el usuario puede escribir cualquier otro. No hay límite de negocio («las que el usuario quiera»); el tope técnico es **20 ejes** y solo existe para frenar basura.
- **S2 Valores obligatorios.** Cada variante tiene **exactamente un valor por eje** (máximo 100 caracteres, no vacío). Si falta un eje o sobra uno: 400 con código.
- **S3 Sin combinaciones repetidas.** Una combinación aparece una sola vez por producto, comparada sin mayúsculas ni acentos («Chico / Azul» = «chico / azul»). Repetida: **409 `VARIANT_COMBINATION_DUPLICATE`**. Un mismo valor sí puede repetirse en un eje si la combinación cambia («Chico / Azul» y «Chico / Rojo»).
- **S4 Nombre compuesto.** `name` = valores en el orden de los ejes unidos por `" / "`. Se vuelve a armar cuando cambian los valores, el orden de los ejes o sus nombres. Con ejes, **el `name` que mande el cliente se ignora**. Las ventas, cotizaciones, órdenes de compra, movimientos de stock, tickets y reportes ya guardados conservan su texto original.
- **S6 Compatibilidad.** `option`/`value` siguen llenos con el **primer eje** (`option` = nombre del eje, `value` = valor). Las respuestas agregan `axes` al producto y `options: [{ axis, value }]` a cada variante.
- **S7 Datos existentes.** Una variante que ya tenía `option`/`value` se migró a un producto con ese único eje (sin cambiar su `name`). Los productos cuyas variantes solo tenían nombre siguen igual: **producto sin ejes**, variantes solo con nombre, `axes: []` y `options: []`.

## Respuestas: campos nuevos

El detalle del producto (`GET /products/:id`, y lo que devuelven `POST /products`, `PATCH /products/:id` y los 4 endpoints de ejes) agrega:

```json
{
  "id": "5d0c…",
  "name": "Collar",
  "hasVariants": true,
  "axes": [
    { "id": "a1…", "name": "Tamaño", "position": 0 },
    { "id": "a2…", "name": "Color", "position": 1 }
  ],
  "variants": [
    {
      "id": "v1…",
      "name": "Chico / Azul",
      "option": "Tamaño",
      "value": "Chico",
      "options": [
        { "axis": "Tamaño", "value": "Chico" },
        { "axis": "Color", "value": "Azul" }
      ]
    }
  ]
}
```

- `axes` viene ordenado por `position` (0, 1, 2…). `[]` en un producto sin ejes.
- `options` viene en el orden de los ejes. `[]` en una variante solo con nombre.
- `GET /products/:id/variants`, `POST /products/:id/variants` y `PATCH /products/:id/variants/:variantId` también traen `options`.
- **`GET /products` (lista) no trae `axes`** ni `options`. Para el editor hay que leer el detalle.

## Crear un producto con ejes

`POST /products` (permiso `create:Product`). `axes` es opcional y requiere `hasVariants: true`. Cada variante manda `options`, **un valor por eje**, en cualquier orden (se identifican por nombre de eje, sin mayúsculas ni acentos).

```http
POST /products

{
  "name": "Collar",
  "hasVariants": true,
  "axes": [{ "name": "Tamaño" }, { "name": "Color" }],
  "variants": [
    {
      "options": [
        { "axis": "Tamaño", "value": "Chico" },
        { "axis": "Color", "value": "Azul" }
      ]
    },
    {
      "options": [
        { "axis": "Color", "value": "Rojo" },
        { "axis": "Tamaño", "value": "Grande" }
      ]
    }
  ]
}
```

→ **201** con el detalle: variantes «Chico / Azul» y «Grande / Rojo», `option: "Tamaño"`.

- El orden de `axes` en el cuerpo es el orden de los ejes (`position` = índice).
- Sin `axes`, todo funciona como antes: variantes con `name` (o con `option`+`value`, que arman el nombre como hasta hoy).
- Si el producto tiene ejes y la variante no manda `options`, el par legado `option`/`value` se toma como **un** eje: `option` es el nombre del eje (por defecto, el primero). Solo alcanza para productos de un eje; con más ejes falta un valor y responde 400.
- `PATCH /products/:id` **no acepta `axes`** (400). Los ejes se editan con los endpoints de abajo.

## Variantes: `POST` y `PATCH`

`POST /products/:id/variants` (permiso `update:Product`):

```json
{
  "options": [
    { "axis": "Tamaño", "value": "Mediano" },
    { "axis": "Color", "value": "Verde" }
  ],
  "sku": "COL-M-VER"
}
```

- En un producto con ejes, `options` debe traer **todos** los ejes. El `name` se ignora y se compone.
- En un producto sin ejes, mandar `options` responde **400 `VARIANT_AXIS_UNKNOWN`**; se sigue usando `name`.

`PATCH /products/:id/variants/:variantId`:

```json
{ "options": [{ "axis": "Color", "value": "Negro" }] }
```

- Solo cambian los ejes que vienen en `options`; los demás conservan su valor. El nombre se vuelve a componer («Mediano / Negro») y, si cambió el primer eje, también `option`/`value`.
- Un valor vacío responde 400 `VARIANT_AXIS_VALUE_MISSING`; un eje que no existe, 400 `VARIANT_AXIS_UNKNOWN`.
- Moverse a una combinación que ya tiene otra variante: **409 `VARIANT_COMBINATION_DUPLICATE`**.

## Editar los ejes de un producto (T2 / S5)

Los 4 endpoints piden **`update:Product`** (igual que editar el producto o sus variantes) y **responden el detalle completo del producto** (mismo cuerpo que `GET /products/:id`). Cualquier error deja todo como estaba (una sola transacción).

### Agregar un eje — `POST /products/:id/axes` → 201

El eje nuevo queda **al final**. Hay que mandar un valor para **cada** variante existente.

```json
{
  "name": "Material",
  "values": [
    { "variantId": "v1…", "value": "Nylon" },
    { "variantId": "v2…", "value": "Piel" }
  ]
}
```

- Se recompone el nombre de todas las variantes («Chico / Azul / Nylon»).
- Un producto con variantes habilitadas pero **sin variantes todavía** acepta el eje sin `values`.
- Un producto con `hasVariants: false`: 400 `PRODUCT_AXES_REQUIRE_VARIANTS`.
- **Primer eje en un producto solo con nombres:** los valores que se mandan **reemplazan el nombre** de cada variante («1 kg» pasa a ser lo que se mande como valor) y llenan `option`/`value`. Por eso esos valores deben ser únicos (sin mayúsculas ni acentos), si no: 409. Conviene precargar en el formulario el nombre actual de cada variante como valor.

### Renombrar — `PATCH /products/:id/axes/:axisId` → 200

```json
{ "name": "Talla" }
```

- Mismas reglas que S1 (no repetir otro eje del producto; sí se permite cambiar solo mayúsculas del mismo eje).
- Los nombres de variante no cambian (no contienen nombres de eje); si es el primer eje, `option` cambia en todas las variantes.

### Reordenar — `PUT /products/:id/axes/order` → 200

```json
{ "axisIds": ["a2…", "a1…"] }
```

- Debe listar **todos** los ejes del producto exactamente una vez. Si falta, sobra, se repite o es de otro producto: 400 `PRODUCT_AXIS_ORDER_INVALID`.
- Se recomponen nombres («Azul / Chico») y `option`/`value` pasan al nuevo primer eje.

### Quitar — `DELETE /products/:id/axes/:axisId` → 200

- Se borra el eje y los valores de las variantes en ese eje. Las variantes se quedan.
- Solo se permite si las combinaciones siguen siendo únicas. Si no: **409 `VARIANT_COMBINATION_DUPLICATE`** y el `message` nombra la combinación y las variantes que chocarían, ej. `La combinación "Chico" quedaría repetida en las variantes "Chico / Azul", "chico / Rojo"`.
- **Quitar el último eje** regresa el producto a variantes solo con nombre: los nombres **conservan** su texto compuesto, y `option`, `value` (y la llave interna de combinación) quedan en `null`. Desde ahí ya no hay regla de combinación única.

### Otros efectos

- Borrar la última variante (el producto pasa a `hasVariants: false`) también borra los ejes. `PATCH /products/:id` con `hasVariants: false` en un producto con ejes y sin variantes también.
- Producto inexistente o eje de otro producto: **404**.
- Sin `update:Product`: **403**, sin cambios.

## Códigos de error

Todos con el cuerpo estándar `{ statusCode, error, message, timestamp }`; `error` trae el código.

| Código | HTTP | Cuándo |
| --- | --- | --- |
| `PRODUCT_AXES_TOO_MANY` | 400 | Más de 20 ejes (al crear o al agregar el 21.º). |
| `PRODUCT_AXIS_DUPLICATE` | 400 | Nombre de eje repetido en el producto (sin mayúsculas ni acentos). |
| `PRODUCT_AXIS_NAME_REQUIRED` | 400 | Nombre de eje vacío o solo espacios. |
| `PRODUCT_AXES_REQUIRE_VARIANTS` | 400 | Ejes en un producto con `hasVariants: false` (crear o agregar). |
| `PRODUCT_AXIS_VARIANT_UNKNOWN` | 400 | `POST …/axes`: un `variantId` que no es variante del producto. |
| `PRODUCT_AXIS_ORDER_INVALID` | 400 | `PUT …/axes/order`: no es una permutación exacta de los ejes. |
| `VARIANT_AXIS_VALUE_MISSING` | 400 | Falta el valor de un eje, o viene vacío (variante o `values` del eje nuevo). |
| `VARIANT_AXIS_UNKNOWN` | 400 | `options` nombra un eje que el producto no tiene (o el producto no tiene ejes). |
| `VARIANT_AXIS_REPEATED` | 400 | El mismo eje dos veces en `options`, o la misma variante dos veces en `values`. |
| `VARIANT_COMBINATION_DUPLICATE` | 409 | La combinación ya existe en el producto, o quedaría repetida tras quitar un eje o agregar el primero. |

Además, la validación de forma (nombre de eje > 50, valor > 100, `variantId`/`axisIds` que no son UUID) responde 400 del pipe de validación, con el mensaje de class-validator y sin código propio.

Texto sugerido: `VARIANT_COMBINATION_DUPLICATE` → «Ya existe una variante con esa combinación»; `PRODUCT_AXIS_DUPLICATE` → «Ese eje ya existe en el producto»; `VARIANT_AXIS_VALUE_MISSING` → «Falta el valor de {eje}».

## Catálogo público (T3 / S8)

`GET /public/catalog/:tenantSlug/products/:productId` (detalle, con o sin contexto de precio) agrega, de forma aditiva:

```json
{
  "hasVariants": true,
  "axes": [
    { "name": "Tamaño", "position": 0 },
    { "name": "Color", "position": 1 }
  ],
  "variants": [
    {
      "id": "v1…",
      "name": "Chico / Azul",
      "option": "Tamaño",
      "value": "Chico",
      "options": [
        { "axis": "Tamaño", "value": "Chico" },
        { "axis": "Color", "value": "Azul" }
      ]
    }
  ]
}
```

- En el catálogo público `axes` **no trae `id`**, solo `name` y `position`.
- Producto sin ejes: `axes: []` y `options: []` en cada variante; el resto del cuerpo no cambia.
- Las tarjetas de la lista (`GET /public/catalog/:tenantSlug/products`) no cambian.
- **Búsqueda (`q`)**: además del nombre de la variante, `option` y `value`, ahora encuentra el producto por **cualquier valor de cualquier eje** (ej. `q=rojo` encuentra «Collar» con la variante «Grande / Rojo»).

## API del chatbot (T3 / S8)

`GET /chatbot-api/catalog/search` y `GET /chatbot-api/catalog/:productId/stock`: cada variante agrega `options: [{ axis, value }]` en el orden de los ejes (`[]` sin ejes). `name`, `option` y `value` no cambian. La búsqueda del bot también encuentra por cualquier valor de eje.

El snapshot de las solicitudes de caducidad del bot (`variantOption`/`variantValue`) **no cambia**: sigue guardando `option`/`value`, es decir, el primer eje, y `variantName` guarda el nombre compuesto.

## Búsqueda del POS y búsqueda global

Sin cambio de contrato. `GET /search` (alcance `products`), `GET /products?search=` y el catálogo del POS ya buscan en el nombre de la variante, y ese nombre contiene todos los valores, así que encuentran la variante por cualquier eje: «rojo», «collar rojo» o «collar grande rojo» devuelven la fila «Collar Nylon — Grande / Rojo».

## Qué tiene que cambiar el FE

1. **`product.types.ts`**: agregar
   - `ProductAxis { id: string; name: string; position: number }` y `axes: ProductAxis[]` en el detalle del producto (no en la fila de la lista);
   - `VariantOption { axis: string; value: string }` y `options: VariantOption[]` en la variante;
   - en el cuerpo de creación: `axes?: { name: string }[]` y `options?: VariantOption[]` por variante;
   - los tipos de los 4 endpoints de ejes (`AddProductAxisBody { name; values?: { variantId; value }[] }`, `RenameProductAxisBody { name }`, `ReorderProductAxesBody { axisIds: string[] }`).
2. **Editor de variantes (`ProductDetailView.vue`)**: hoy tiene fijos `['Tamaño', 'Color', 'Material', 'Estilo']` y deja elegir **un** eje a la vez. Debe pasar a:
   - una lista de ejes con **nombre libre**, usando esos 4 solo como **sugerencias** (autocompletar / chips), sin límite visible (el backend corta en 20);
   - una columna por eje en la tabla de variantes, con un valor obligatorio por celda;
   - en un producto nuevo, mandar `axes` + `options` en `POST /products`;
   - en un producto existente, usar los endpoints de ejes: agregar (pidiendo un valor por variante; para el primer eje de un producto solo con nombres, precargar el nombre actual), renombrar, reordenar (arrastrar) y quitar (mostrar el `message` del 409 si chocan combinaciones);
   - mostrar el `name` compuesto como solo lectura cuando hay ejes (el backend ignora el `name` que se mande);
   - después de cada llamada, reemplazar el producto con el detalle que devuelve la respuesta.
3. **Detalle del catálogo público**: con `axes.length > 0`, mostrar un selector por eje (ej. Tamaño: Chico · Grande; Color: Azul · Rojo) y elegir la variante cuyo `options` coincide con la selección. Las combinaciones que no existen se pueden desactivar. Sin ejes, seguir mostrando la lista por `name` como hoy.
4. Donde se lea `option`/`value` (etiquetas, filtros), funciona igual, pero solo muestra el primer eje: preferir `options` o `name`.

## Notas

- Los textos ya guardados (ventas, cotizaciones, órdenes de compra, kardex, tickets, reportes) no se reescriben al renombrar o reordenar ejes.
- La etiqueta de la alerta de stock bajo (`variantDescription` del correo, `src/stock-alerts`) usa el nombre compuesto (`Chico / Azul`) para variantes de productos con ejes. Las variantes sin ejes conservan `option: value` (o `null` si solo tienen nombre).
