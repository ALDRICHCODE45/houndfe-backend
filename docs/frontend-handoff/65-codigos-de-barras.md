# 65 — Asignar códigos de barras (S1–S4)

Fuente: `odd/tasks/barcode-assignment.md` T1 (S1, S2, S3, S4). Mensaje FE `f5d48ed1`.

**Estado:** hecho en la rama local `feat/barcode-assignment`. **Sin push, sin deploy.**
Hay una migración nueva (`20261219000000_product_barcode_assignment`): el código de barras pasa a ser **único por sucursal** a nivel base de datos (ver §5). El permiso nuevo lo crea el `PermissionSeeder` cuando arranca la API. Para dárselo a los roles de sucursales que ya existen está `scripts/ops/grant-barcode-permissions.cjs` (dry-run por defecto, escribe solo con `--apply`). Todavía no se corrió contra ninguna base.

---

## 1. Resumen

| # | Qué | Detalle |
|---|---|---|
| 1 | Permiso nuevo **`update:ProductBarcode`**, «Asignar códigos de barras» | Abre **solo** los 3 endpoints de este documento. No abre `PATCH /products/:id` ni ningún otro campo del producto. |
| 2 | `update:Product` también alcanza | Los endpoints de escritura aceptan `update:ProductBarcode` **o** `update:Product`. |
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
| `PATCH /products/:id/barcode` | `update:ProductBarcode` **o** `update:Product` |
| `PATCH /products/:id/variants/:variantId/barcode` | `update:ProductBarcode` **o** `update:Product` |
| `GET /products/barcode-queue` | `read:Product` **y** (`update:ProductBarcode` **o** `update:Product`) |

- Sin permiso: **403** (forma de siempre, `INSUFFICIENT_PERMISSIONS`).
- `update:ProductBarcode` es un sujeto aparte: `manage:Product` no lo implica, pero esos endpoints igual aceptan `update:Product`, y `manage:Product` cubre `update:Product`. `manage:all` cubre todo.
- Sugerencia de UI: mostrar «Asignar código» / «Modo carga rápida» si el usuario tiene `update:ProductBarcode` o `update:Product` (y `read:Product` para la lista).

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

En el modelo, un producto **con variantes** no tiene código propio: cada variante tiene el suyo. Un producto **sin variantes** lleva el código en el producto. Los servicios no llevan código.

---

## 4. Formatos aceptados

1. Se quitan los espacios (y tabs/saltos de línea) **del principio y del final**.
2. **Solo dígitos con 8, 12, 13 o 14 dígitos** → EAN-8 / UPC-A / EAN-13 / GTIN-14. **Se valida el dígito verificador GS1**; si no cuadra → 400 `CHECKSUM`. `format`: `EAN_8`, `UPC_A`, `EAN_13`, `GTIN_14`.
3. **Cualquier otro texto ASCII imprimible** (letras, dígitos de otras longitudes, espacios internos, guiones y signos; estilo Code128), de 1 a 48 caracteres → se acepta como «libre», `format: "FREE"`. Ejemplos: `ABC-123`, `CROQ 01/A`, `1234` (código interno).
4. Se rechaza: vacío (`EMPTY`), más de 48 (`TOO_LONG`), caracteres de control internos como tab o salto de línea (`CONTROL_CHARACTER`), acentos/ñ/emoji/cualquier no-ASCII (`NON_ASCII`).
5. Se compara **exacto** (mayúsculas y minúsculas cuentan, como la búsqueda exacta).

Sugerencia de UI: validar lo mismo antes de enviar para dar feedback inmediato (el back es la fuente de verdad).

**Ojo, el formulario de edición de producto no cambia.** `PATCH /products/:id` (y crear/editar variantes) sigue como antes: solo recorta espacios y revisa duplicados; **no** valida el dígito verificador ni el juego de caracteres. Por eso pueden existir códigos viejos que estos endpoints nuevos no aceptarían (por ejemplo un EAN-13 con verificador incorrecto). Si quieren el mismo criterio en el formulario, lo hacemos aparte.

---

## 5. Unicidad

- El código es **único por sucursal**, entre **todos** los productos y variantes de la sucursal (el mismo código en otra sucursal está permitido). Es la misma regla que ya aplicaba el formulario de producto.
- Además, estos endpoints tratan como el mismo código un **UPC-A de 12 dígitos y su EAN-13 con un cero adelante** (`036000291452` ↔ `0036000291452`), igual que `GET /search` exacto. Si no, la búsqueda exacta encontraría dos productos y no devolvería ninguno.
- Es seguro ante concurrencia: dos cajeros asignando el mismo código al mismo tiempo → uno recibe 200 y el otro 409 `BARCODE_IN_USE` (probado en PostgreSQL, también producto contra variante). La base tiene índices únicos por sucursal en `products` y en `variants`; el cruce producto↔variante se serializa con un lock.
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

`20261219000000_product_barcode_assignment` reemplaza los índices de búsqueda `(tenantId, barcode)` de `products` y `variants` por índices **únicos** con las mismas columnas. Si la base tiene códigos duplicados dentro de una sucursal, la migración se detiene con `BARCODE_DUPLICATES: …` y lista los pares sucursal/código a corregir (no queda nada a medias). En dev no había duplicados (revisado el 2026-12-07, solo lectura).
