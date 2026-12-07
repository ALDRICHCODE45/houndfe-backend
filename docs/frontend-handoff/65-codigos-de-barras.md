# 65 — Asignar códigos de barras (S1–S4)

Fuente: `odd/tasks/barcode-assignment.md` T1 (S1, S2, S3, S4). Mensaje FE `f5d48ed1`.

**Estado:** hecho en la rama local `feat/barcode-assignment`. **Sin push, sin deploy.**
Hay una migración nueva (`20261219000000_product_barcode_assignment`): el código de barras pasa a ser **único por sucursal** a nivel base de datos (ver §5). El permiso nuevo lo crea el `PermissionSeeder` cuando arranca la API. Para dárselo a los roles de sucursales que ya existen está `scripts/ops/grant-barcode-permissions.cjs` (dry-run por defecto, escribe solo con `--apply`). Todavía no se corrió contra ninguna base. **Antes del deploy** ops corre `scripts/ops/check-barcode-duplicates.cjs` (solo lectura, ver §9).

**Cambios después de la primera versión de este documento** (misma rama):
- Las escrituras ahora también piden `read:Product` (§2). Gerente y Cajero de fábrica ya lo tienen. **Cambio para roles personalizados:** un rol creado a mano con `update:ProductBarcode` (o `update:Product`) pero **sin** `read:Product` ahora recibe 403 en los `PATCH` de código; hay que agregarle `read:Product` desde Admin → Roles. Es intencional (el 409 muestra datos del producto dueño).
- Se acepta **UPC-E** (8 dígitos), `format: "UPC_E"` (§4).
- La ruta de variante también rechaza asignar a un padre **servicio** con 422 `SERVICE_CANNOT_HAVE_BARCODE`; quitar (`null`) sí se permite en las dos rutas (§3.3).
- El formulario de producto (crear/editar producto y variantes) ahora detecta también el **gemelo UPC-A ↔ EAN-13** y es seguro ante concurrencia contra estos endpoints (§5). Su respuesta de error no cambia.

---

## 1. Resumen

| # | Qué | Detalle |
|---|---|---|
| 1 | Permiso nuevo **`update:ProductBarcode`**, «Asignar códigos de barras» | Abre **solo** los 3 endpoints de este documento. No abre `PATCH /products/:id` ni ningún otro campo del producto. |
| 2 | `update:Product` también alcanza | Todos los endpoints piden `read:Product` **y** (`update:ProductBarcode` **o** `update:Product`). |
| 3 | Roles de fábrica | **Gerente** y **Cajero** traen `update:ProductBarcode`. Vendedor y Repartidor no. Se puede quitar o dar desde Admin → Roles. |
| 4 | `PATCH /products/:id/barcode` | Asigna o quita (`null`) el código de un producto **sin variantes**. |
| 5 | `PATCH /products/:id/variants/:variantId/barcode` | Asigna o quita (`null`) el código de una **variante**. |
| 6 | `GET /products/barcode-queue` | Lista para el «modo carga rápida»: productos y variantes **sin código**, paginada, con búsqueda y filtro por categoría. |
| 7 | 409 `BARCODE_IN_USE` | Trae el dueño actual del código (`productId`, `variantId`, `name`, `variantName`). |
| 8 | `GET /search` exacto | Encuentra el código apenas responde el `PATCH` (no hay caché: lee la base directo). |

---

## 2. Permisos

| Endpoint | Requiere |
|---|---|
| `PATCH /products/:id/barcode` | `read:Product` **y** (`update:ProductBarcode` **o** `update:Product`) |
| `PATCH /products/:id/variants/:variantId/barcode` | `read:Product` **y** (`update:ProductBarcode` **o** `update:Product`) |
| `GET /products/barcode-queue` | `read:Product` **y** (`update:ProductBarcode` **o** `update:Product`) |

- Sin permiso: **403** (forma de siempre, `INSUFFICIENT_PERMISSIONS`). Por ejemplo, alguien con `update:ProductBarcode` pero **sin** `read:Product` recibe 403 también en los `PATCH`.
- Por qué las escrituras piden `read:Product`: el 409 devuelve el nombre y el id del producto que ya tiene el código, y eso es lectura de productos. Gerente y Cajero de fábrica ya tienen `read:Product`, así que para ellos no cambia nada.
- **Roles personalizados:** esto sí es un cambio respecto a la primera versión. Un rol armado a mano con `update:ProductBarcode` o `update:Product` y **sin** `read:Product` ya no puede asignar ni quitar códigos (403). Para que vuelva a poder, darle `read:Product`.
- `update:ProductBarcode` es un sujeto aparte: `manage:Product` no lo implica, pero esos endpoints igual aceptan `update:Product`, y `manage:Product` cubre `update:Product`. `manage:all` cubre todo.
- Sugerencia de UI: mostrar «Asignar código» / «Modo carga rápida» si el usuario tiene `read:Product` y además `update:ProductBarcode` o `update:Product`.

---

## 3. Endpoints de escritura

### 3.1 `PATCH /products/:id/barcode`

Producto simple (sin variantes, tipo `PRODUCT`).

```json
{ "barcode": "7501000000012" }
```

Quitar el código (S4, «deshacer»):

```json
{ "barcode": null }
```

- `barcode` es **obligatorio** (string o `null`). Cualquier otra clave en el body → **400** (validación de Nest; así un cajero no puede colar `name`, `sku`, etc.).
- No hace falta `Idempotency-Key`: la operación es idempotente por valor (repetir el mismo `PATCH` deja todo igual y responde 200). El módulo de productos no usa `Idempotency-Key`.

**200**

```json
{
  "productId": "8a3c…",
  "variantId": null,
  "name": "Croquetas Gato",
  "variantName": null,
  "sku": "CRQ-1",
  "barcode": "7501000000012",
  "format": "EAN_13"
}
```

Con `{ "barcode": null }`: `"barcode": null` y `"format": null`.

### 3.2 `PATCH /products/:id/variants/:variantId/barcode`

Mismo body y misma respuesta; `variantId` y `variantName` vienen llenos y `sku` es el de la variante.

```json
{
  "productId": "8a3c…",
  "variantId": "41f0…",
  "name": "Arena",
  "variantName": "Grande",
  "sku": "AR-10",
  "barcode": "ARENA-10KG",
  "format": "FREE"
}
```

### 3.3 Errores (cuerpos exactos)

Todos con la forma `{ statusCode, code, message, … }`.

**400 — formato inválido** (ver §4):

```json
{
  "statusCode": 400,
  "code": "BARCODE_INVALID",
  "reason": "CHECKSUM",
  "message": "Invalid barcode: wrong GS1 check digit"
}
```

| `reason` | `message` |
|---|---|
| `EMPTY` | `Invalid barcode: empty (send null to remove it)` |
| `TOO_LONG` | `Invalid barcode: at most 48 characters` |
| `CONTROL_CHARACTER` | `Invalid barcode: control characters are not allowed` |
| `NON_ASCII` | `Invalid barcode: only printable ASCII characters are allowed` |
| `CHECKSUM` | `Invalid barcode: wrong GS1 check digit` |

**404 — no existe o es de otra sucursal** (no se distingue):

```json
{ "statusCode": 404, "code": "PRODUCT_NOT_FOUND", "message": "Product not found" }
```

```json
{ "statusCode": 404, "code": "VARIANT_NOT_FOUND", "message": "Variant not found" }
```

**409 — el código ya lo tiene otro producto o variante de la sucursal:**

```json
{
  "statusCode": 409,
  "code": "BARCODE_IN_USE",
  "message": "This barcode is already assigned to another product or variant",
  "owner": {
    "productId": "1b2c…",
    "variantId": null,
    "name": "Croquetas Perro",
    "variantName": null
  }
}
```

Si el dueño es una variante: `variantId` y `variantName` vienen llenos y `name` es el nombre del producto padre. El dueño puede ser un producto **archivado** (los archivados conservan su código). Sugerencia de UI: «Ya lo tiene *Croquetas Perro* (*variante*)» con link al producto.

Caso límite: si la base rechaza el código por el índice único y para cuando se busca el dueño éste ya lo soltó, `owner` llega `null` (raro; reintentar).

**422 — destino incorrecto:**

```json
{
  "statusCode": 422,
  "code": "PRODUCT_HAS_VARIANTS",
  "message": "This product has variants: assign the barcode to each variant (PATCH /products/:id/variants/:variantId/barcode)"
}
```

```json
{
  "statusCode": 422,
  "code": "PRODUCT_HAS_NO_VARIANTS",
  "message": "This product has no variants: assign the barcode to the product (PATCH /products/:id/barcode)"
}
```

```json
{
  "statusCode": 422,
  "code": "SERVICE_CANNOT_HAVE_BARCODE",
  "message": "SERVICE products cannot have a barcode"
}
```

`SERVICE_CANNOT_HAVE_BARCODE` sale en **las dos rutas** al **asignar** un código: en la de producto y también en la de variante cuando el padre es un servicio (por ejemplo una variante vieja que quedó colgando de un producto que pasó a servicio).

**Quitar sí se puede:** `{ "barcode": null }` sobre un servicio (o una variante de un servicio) responde 200 en las dos rutas y borra el código que haya quedado de antes, sin importar si el servicio figura con o sin variantes. Solo quitar; asignar sigue en 422.

En el modelo, un producto **con variantes** no tiene código propio: cada variante tiene el suyo. Un producto **sin variantes** lleva el código en el producto. Los servicios no llevan código.

---

## 4. Formatos aceptados

1. Se quitan los espacios (y tabs/saltos de línea) **del principio y del final**.
2. **Solo dígitos con 8, 12, 13 o 14 dígitos** → EAN-8 / UPC-A / EAN-13 / GTIN-14. **Se valida el dígito verificador GS1**; si no cuadra → 400 `CHECKSUM`. `format`: `EAN_8`, `UPC_A`, `EAN_13`, `GTIN_14`.
   - **UPC-E** (el UPC corto de 8 dígitos de productos chicos): si 8 dígitos **no** son un EAN-8 válido, se prueban como UPC-E: primer dígito 0 o 1, se expande al UPC-A de 12 y se valida ese verificador. Si cuadra → `format: "UPC_E"`; si no → 400 `CHECKSUM`. Ejemplo: `04252614` (= UPC-A `042100005264`) → `UPC_E`.
   - Si 8 dígitos son válidos **como los dos**, queda `EAN_8` (por ejemplo `01234565`). Todo UPC-E que termina en 5–9 cae en este caso (las cuentas coinciden), así que esos se reportan como `EAN_8`; se aceptan igual.
   - El UPC-E se guarda y se busca **tal cual** (8 dígitos). No se considera el mismo código que su UPC-A expandido, porque `GET /search` exacto tampoco lo expande: escanear `04252614` encuentra `04252614`, no `042100005264`.
3. **Cualquier otro texto ASCII imprimible** (letras, dígitos de otras longitudes, espacios internos, guiones y signos; estilo Code128), de 1 a 48 caracteres → se acepta como «libre», `format: "FREE"`. Ejemplos: `ABC-123`, `CROQ 01/A`, `1234` (código interno).
4. Se rechaza: vacío (`EMPTY`), más de 48 (`TOO_LONG`), caracteres de control internos como tab o salto de línea (`CONTROL_CHARACTER`), acentos/ñ/emoji/cualquier no-ASCII (`NON_ASCII`).
5. Se compara **exacto** (mayúsculas y minúsculas cuentan, como la búsqueda exacta).

Sugerencia de UI: validar lo mismo antes de enviar para dar feedback inmediato (el back es la fuente de verdad).

**Ojo, el formulario de producto no valida formato.** `POST /products`, `PATCH /products/:id`, `POST /products/:id/variants` y `PATCH /products/:id/variants/:variantId` siguen solo recortando espacios: **no** validan el dígito verificador ni el juego de caracteres. Por eso pueden existir códigos que estos endpoints nuevos no aceptarían (por ejemplo un EAN-13 con verificador incorrecto). Si quieren el mismo criterio de formato en el formulario, lo hacemos aparte. Los **duplicados** sí los revisa con la misma regla que estos endpoints (§5).

---

## 5. Unicidad

- El código es **único por sucursal**, entre **todos** los productos y variantes de la sucursal (el mismo código en otra sucursal está permitido).
- Se trata como el mismo código un **UPC-A de 12 dígitos y su EAN-13 con un cero adelante** (`036000291452` ↔ `0036000291452`), igual que `GET /search` exacto. Si no, la búsqueda exacta encontraría dos productos y no devolvería ninguno.
- **El formulario de producto aplica ahora la misma regla.** Antes solo comparaba el texto exacto y sin lock, así que un gemelo UPC-A/EAN-13 pasaba, y un producto y una variante guardados al mismo tiempo podían quedarse con el mismo código. Ahora `POST /products`, `PATCH /products/:id`, `POST /products/:id/variants` y `PATCH /products/:id/variants/:variantId` detectan también el gemelo y el cruce producto↔variante, con el mismo lock que estos endpoints. **Su respuesta de error no cambia**: 409 `{ "statusCode": 409, "error": "ENTITY_ALREADY_EXISTS", "message": "Barcode \"…\" already exists", "timestamp": "…" }` (y 400 `INVALID_ARGUMENT` con `variants[i].barcode: Barcode "…" already exists` para variantes dentro de `POST /products`). No trae el dueño; si lo necesitan en el formulario, usen estos endpoints o lo agregamos aparte. Dos variantes de un mismo `POST /products` con códigos gemelos → el 400 de duplicado de siempre (`Duplicate barcode "…" within the same request`).
- Es seguro ante concurrencia: dos cajeros asignando el mismo código al mismo tiempo → uno recibe 200 y el otro 409 `BARCODE_IN_USE`. Lo mismo entre el formulario y estos endpoints: gana uno y el otro recibe su 409. Probado en PostgreSQL, también producto contra variante. La base tiene índices únicos por sucursal en `products` y en `variants`; el cruce producto↔variante y los gemelos se serializan con un lock.
- Reasignar a un producto/variante el código que ya tiene → 200 (sin cambios).
- Para mover un código de A a B: primero `PATCH A {barcode: null}`, después `PATCH B {barcode: "…"}`.

---

## 6. `GET /search` exacto

Después del 200, `GET /search?q=<código>` devuelve el producto (o la fila de la variante) en `exact`. No hay caché entre la escritura y la búsqueda. Recordatorio: la búsqueda exacta solo muestra productos con `sellInPos = true` y no archivados (sin cambios).

---

## 7. Lista para el modo carga rápida (S3)

`GET /products/barcode-queue?search=&categoryId=&page=&limit=`

Se eligió un **endpoint nuevo** en vez de `GET /products?barcode=missing`: `GET /products` devuelve productos completos con variantes anidadas, y acá cada fila es una **línea vendible** (producto simple o variante) con solo lo necesario para la fila. Meterlo como filtro mezclaba dos formas de respuesta en el mismo contrato.

| Query | Tipo | Detalle |
|---|---|---|
| `search` | string, opcional | Por palabras: cada palabra tiene que aparecer en el nombre del producto, el nombre de la variante o el SKU de la línea (sin distinguir mayúsculas). Mismo partido en palabras que `GET /products` (quita «de», «para»…, plurales simples). |
| `categoryId` | UUID, opcional | Categoría del producto. |
| `page` | entero ≥ 1, opcional | Por defecto 1. |
| `limit` | entero 1–100, opcional | Por defecto 50. |

Cualquier otra clave o valor inválido → 400.

Qué entra: productos tipo `PRODUCT` **sin variantes** y sin código, y **variantes** sin código de productos con variantes. Qué no entra: productos archivados, servicios, el producto padre de las variantes, y cualquier línea que ya tenga código. No hay un flag de «inactivo» en el modelo; `sellInPos = false` **sí** entra (el código sirve igual para inventario/compras).

Orden: nombre del producto, después nombre de la variante.

**200**

```json
{
  "items": [
    {
      "productId": "8a3c…",
      "variantId": "41f0…",
      "name": "Arena",
      "variantName": "Chico",
      "sku": null,
      "imageUrl": "https://cdn…/arena-chico.jpg",
      "categoryId": null,
      "categoryName": null
    },
    {
      "productId": "77de…",
      "variantId": null,
      "name": "Collar Gato",
      "variantName": null,
      "sku": "COL-1",
      "imageUrl": "https://cdn…/collar.jpg",
      "categoryId": "c1…",
      "categoryName": "Gatos"
    }
  ],
  "total": 2,
  "page": 1,
  "limit": 50
}
```

- `imageUrl`: la imagen de la variante si tiene; si no, la principal del producto (o la primera por orden). `null` si no hay. Es la URL guardada (la misma que usa el POS), no un thumbnail aparte.
- Al asignar un código, la línea sale de la lista en la siguiente consulta. Para el flujo «escanear → siguiente» pueden quitar la fila localmente con el 200 y volver a pedir la página cuando haga falta (ojo con `page` > 1: al salir filas, las siguientes se corren).

---

## 8. Sucursales que ya existen

Las sucursales nuevas reciben los roles de fábrica actualizados desde `TenantsService.create`. Para las que ya existen, ops tiene que correr (después de arrancar la API una vez con esta versión):

```
node scripts/ops/grant-barcode-permissions.cjs [--tenant <slug>]          # dry-run
node scripts/ops/grant-barcode-permissions.cjs [--tenant <slug>] --apply  # escribe
```

Solo agrega permisos: `Manager` y `Cashier` reciben `update:ProductBarcode`. Nunca quita nada ni crea roles. Encuentra cada rol por el rol de sistema (`isSystem`) con el nombre exacto; si no existe, por nombre sin distinguir mayúsculas solo si es único (varios → «ambiguo», no toca ninguno).

**Rango.** Como el Cajero recibe un permiso nuevo, todo rol de la sucursal que ya tenía **todos** los permisos previos del Cajero (por ejemplo un «Caja turno noche» copiado) también recibe `update:ProductBarcode`, para que la regla de rango estricta no lo deje por debajo (403 `INSUFFICIENT_RANK` al editar cajeros). El dry-run lo muestra con `WARNING rank preservation`. Los permisos del Manager no se propagan; solo se avisa.

**Hasta que se corra el script, en las sucursales que ya existen el Cajero no puede asignar códigos** (el Gerente sí, porque tiene `update:Product`).

---

## 9. Migración (para ops)

`20261219000000_product_barcode_assignment` reemplaza los índices de búsqueda `(tenantId, barcode)` de `products` y `variants` por índices **únicos** con las mismas columnas. Si la base tiene códigos duplicados dentro de una misma tabla en una sucursal, la migración se detiene con `BARCODE_DUPLICATES: …` y lista los pares sucursal/código a corregir (no queda nada a medias).

**Antes del deploy en producción**, correr (solo lectura):

```
node scripts/ops/check-barcode-duplicates.cjs [--tenant <slug>]
```

Lista por sucursal, con ids y nombres: los duplicados dentro de una tabla (los que frenan la migración; exit code 2), los cruzados producto↔variante y los gemelos UPC-A/EAN-13 (estos dos no frenan la migración, pero conviene corregirlos: ninguno de los dos dueños puede volver a guardarse con ese código y la búsqueda exacta devuelve solo uno). En dev: 0 / 0 / 0 (2026-12-07).

Durante la migración, las tablas `products` y `variants` quedan bloqueadas **también para lectura** hasta que termina (`DROP INDEX` toma un lock `ACCESS EXCLUSIVE` hasta el `COMMIT`). Con pocos datos son segundos; conviene desplegar en un momento tranquilo.
